import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { Hub, hashToken, httpError, SCHEMA_VERSION, type OwnerGuard } from './core.js';
import {managementScopes,verifyOwnerStepUp,isDelegated,assertDelegation,assertManagementApproved,clearManagementApprovals,clearManagementRequests,delegatingClientId} from './management.js';
import {readAllowedAddresses,readSeenAddresses,validateAllowedAddresses,writeAllowedAddresses} from './addresses.js';
import {grantRequired,grantReason,grantRequiredSql,setGrantRequired,clearManagedChanges} from './grant-mark.js';
import {clientKinds,clientConfig} from './clients.js';
import {pendingApprovals} from './gateway/pending.js';
import {acceptClientToken,acceptedToken,chatQuestions,markClientToken,ownerToken,tokenOrigin,tokenVersion,undoClientToken} from './gateway/chat-confirm.js';

const idSchema=z.string().uuid();
const profileInput=z.object({name:z.string().trim().min(1).max(100),slug:z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/).optional()}).strict();
const params=(request:any)=>idSchema.parse(request.params.id);
const clientColumns='id,name,kind,profile_id,status,expires_at,created_at,last_used,management_scopes';
const publicClient=(row:any)=>({...row,management_scopes:JSON.parse(row.management_scopes)});
// Older management tokens keep their address list too, so both tables count.
const clientExists=(hub:Hub,id:string)=>!!hub.db.prepare('SELECT id FROM client WHERE id=? UNION ALL SELECT id FROM management_client WHERE id=?').get(id,id);
export async function registerAdmin(app:FastifyInstance,hub:Hub,guard:OwnerGuard):Promise<void>{
  const route={preHandler:guard};
  const parseDetail=(event:any)=>{try{const detail=JSON.parse(event.detail);if(detail&&typeof detail==='object'&&!Array.isArray(detail)){Object.assign(event,detail);event.detail=detail.code||'';delete event.code;}}catch{/* Older metadata-only events use a plain controlled code. */}return event;};
  app.get('/api/v1/profiles',route,async()=>({profiles:hub.db.prepare('SELECT * FROM profile ORDER BY created_at').all()}));
  app.post('/api/v1/profiles',route,async(request,reply)=>{
    const body=profileInput.parse(request.body),id=randomUUID(),slug=body.slug||`profile-${id.slice(0,8)}`;
    hub.db.prepare('INSERT INTO profile VALUES(?,?,?,?,?)').run(id,body.name,slug,0,Date.now());hub.audit({principal:'owner',action:'profile.create',resource:id});
    return reply.code(201).send({profile:hub.db.prepare('SELECT * FROM profile WHERE id=?').get(id)});
  });
  app.get('/api/v1/profiles/:id',route,async(request)=>{
    const id=params(request);const profile=hub.db.prepare('SELECT * FROM profile WHERE id=?').get(id);if(!profile)throw httpError(404,'Profile not found');
    // Servers whose grants the owner must save again after a change by management.
    const review=(hub.db.prepare(`SELECT id,name FROM upstream WHERE id IN (${grantRequiredSql}) ORDER BY name`).all() as {id:string;name:string}[]).map(row=>({...row,reason:grantReason(hub,row.id)}));
    return {...profile,profile,grants:hub.db.prepare('SELECT * FROM profile_grant WHERE profile_id=?').all(id),review_servers:review};
  });
  app.put('/api/v1/profiles/:id/grants',route,async(request)=>{
    const id=params(request);if(!hub.db.prepare('SELECT id FROM profile WHERE id=?').get(id))throw httpError(404,'Profile not found');
    const body=z.object({grants:z.array(z.object({tool_id:idSchema,connection_id:idSchema.nullable().optional(),action_class:z.enum(['read','write','delete'])}).strict()).max(5000),confirm_server_ids:z.array(idSchema).max(128).optional()}).strict().parse(request.body);
    hub.db.transaction(()=>{
      const existing=new Set(hub.db.prepare('SELECT tool_id FROM profile_grant WHERE profile_id=?').pluck().all(id) as string[]);
      hub.db.prepare('DELETE FROM profile_grant WHERE profile_id=?').run(id);const seen=new Set<string>(),servers=new Set<string>(),newTools:{upstream_id:string}[]=[];
      for(const grant of body.grants){
        if(seen.has(grant.tool_id))throw httpError(400,'Duplicate tool grant');seen.add(grant.tool_id);
        const tool=hub.db.prepare('SELECT t.risk,u.connection_id,u.id AS upstream_id FROM tool t JOIN upstream u ON u.id=t.upstream_id WHERE t.id=?').get(grant.tool_id) as any;
        if(!tool || tool.risk!==grant.action_class || (grant.connection_id??null)!==tool.connection_id)throw httpError(400,'Grant must match tool risk and upstream account');
        servers.add(tool.upstream_id);if(!existing.has(grant.tool_id))newTools.push({upstream_id:tool.upstream_id});
        hub.db.prepare('INSERT INTO profile_grant VALUES(?,?,?,?)').run(id,grant.tool_id,grant.connection_id??null,grant.action_class);
      }
      // A server whose endpoint or account a management client changed gets grants only from the owner.
      if(isDelegated(request)){if(newTools.some(tool=>grantRequired(hub,tool.upstream_id)))throw httpError(409,'The owner must grant this MCP server again before management can grant its tools.');}
      // Only an explicit confirmation of a server clears its mark. A save from a stale page does not.
      else {
        // A stale or unconfirmed save may not add a tool of a server that needs review, so the whole save is refused.
        // Tools already granted stay as they are, so a save that only keeps them goes through.
        if(newTools.some(tool=>grantRequired(hub,tool.upstream_id)&&!body.confirm_server_ids?.includes(tool.upstream_id)))throw httpError(409,'This MCP server needs your review after a change or an import. Confirm it under Profiles before granting its tools.');
        for(const server of servers)if(grantRequired(hub,server)&&body.confirm_server_ids?.includes(server)){setGrantRequired(hub,server,false);clearManagedChanges(hub,server);}
      }
      hub.db.prepare('DELETE FROM approval WHERE client_id IN (SELECT id FROM client WHERE profile_id=?)').run(id);
    })();hub.audit({principal:'owner',action:'profile.grants.update',resource:id});return {ok:true};
  });
  app.post('/api/v1/profiles/:id/clone',route,async(request,reply)=>{
    const source=params(request);if(!hub.db.prepare('SELECT id FROM profile WHERE id=?').get(source))throw httpError(404,'Profile not found');
    const body=profileInput.parse(request.body),id=randomUUID();hub.db.transaction(()=>{
      hub.db.prepare('INSERT INTO profile VALUES(?,?,?,?,?)').run(id,body.name,body.slug||`profile-${id.slice(0,8)}`,0,Date.now());
      // A delegated clone skips the servers whose grants the owner must give again.
      hub.db.prepare(`INSERT INTO profile_grant SELECT ?,pg.tool_id,pg.connection_id,pg.action_class FROM profile_grant pg JOIN tool t ON t.id=pg.tool_id WHERE pg.profile_id=?${isDelegated(request)?` AND t.upstream_id NOT IN (${grantRequiredSql})`:''}`).run(id,source);
    })();hub.audit({principal:'owner',action:'profile.clone',resource:id});return reply.code(201).send({profile:hub.db.prepare('SELECT * FROM profile WHERE id=?').get(id)});
  });
  app.delete('/api/v1/profiles/:id',route,async(request)=>{
    assertManagementApproved(request);
    const id=params(request),body=z.object({replacement_profile_id:idSchema.optional()}).strict().parse(request.body??{});
    hub.db.transaction(()=>{
      const profile=hub.db.prepare('SELECT is_default FROM profile WHERE id=?').get(id) as {is_default:number}|undefined;
      if(!profile)throw httpError(404,'Profile not found');if(profile.is_default)throw httpError(409,'Default profile cannot be deleted');
      const replacement=body.replacement_profile_id;
      if(replacement===id)throw httpError(400,'Choose a different replacement profile');
      if(replacement&&!hub.db.prepare('SELECT id FROM profile WHERE id=?').get(replacement))throw httpError(404,'Replacement profile not found');
      if(hub.db.prepare('SELECT id FROM client WHERE profile_id=?').get(id)){
        if(!replacement)throw httpError(409,'Choose a replacement profile for the clients using this profile');
        // Moving clients to another profile changes what they may call, which is Write authority.
        if(isDelegated(request))assertDelegation(hub,request,'write');
        hub.db.prepare('DELETE FROM approval WHERE client_id IN (SELECT id FROM client WHERE profile_id=?)').run(id);
        hub.db.prepare('UPDATE client SET profile_id=? WHERE profile_id=?').run(replacement,id);
      }
      const label=hub.db.prepare('SELECT name FROM profile WHERE id=?').pluck().get(id) as string|undefined;
      hub.db.prepare('DELETE FROM profile WHERE id=?').run(id);hub.audit({principal:'owner',action:'profile.delete',resource:id,label});
    })();return {ok:true};
  });
  app.get('/api/v1/clients',route,async()=>({clients:hub.db.prepare(`SELECT ${clientColumns} FROM client ORDER BY created_at`).all().map(publicClient)}));
  app.post('/api/v1/clients',{...route,config:{rateLimit:{max:8,timeWindow:'1 minute'}}},async(request,reply)=>{
    assertManagementApproved(request);
    const body=z.object({name:z.string().trim().min(1).max(100),kind:z.enum(clientKinds),profile_id:idSchema,ttl_days:z.number().int().min(1).max(3650).optional(),management_scopes:managementScopes.default([]),password:z.string().max(1024).optional(),totp:z.string().max(10).optional()}).strict().parse(request.body);
    if(body.management_scopes.length)await verifyOwnerStepUp(hub,request,body);
    if(!hub.db.prepare('SELECT id FROM profile WHERE id=?').get(body.profile_id))throw httpError(400,'Profile not found');
    const id=randomUUID(),token=`umcp_${randomBytes(32).toString('base64url')}`;hub.db.prepare('INSERT INTO client(id,name,kind,profile_id,token_hash,status,expires_at,created_at,management_scopes) VALUES(?,?,?,?,?,?,?,?,?)').run(id,body.name,body.kind,body.profile_id,hashToken(token),'active',body.ttl_days?Date.now()+body.ttl_days*86400_000:null,Date.now(),JSON.stringify(body.management_scopes));markClientToken(hub,id,hashToken(token),!isDelegated(request));
    // A delegated client gets its manager's address list, so a manager cannot mint a token that the manager itself could not use.
    const manager=delegatingClientId(request);if(manager)writeAllowedAddresses(hub,id,readAllowedAddresses(hub,manager));
    hub.audit({principal:'owner',action:'client.create',resource:id});return reply.code(201).send({client:publicClient(hub.db.prepare(`SELECT ${clientColumns} FROM client WHERE id=?`).get(id)),token});
  });
  app.post('/api/v1/clients/:id/revoke',route,async(request)=>{assertManagementApproved(request);const id=params(request);if(!hub.db.prepare("UPDATE client SET status='revoked' WHERE id=?").run(id).changes)throw httpError(404,'Client not found');clearManagementRequests(hub,id);hub.db.prepare('DELETE FROM approval WHERE client_id=?').run(id);hub.audit({principal:'owner',action:'client.revoke',resource:id});return {ok:true};});
  app.post('/api/v1/clients/:id/rotate',{...route,config:{rateLimit:{max:8,timeWindow:'1 minute'}}},async(request)=>{
    assertManagementApproved(request);
    const id=params(request),client=hub.db.prepare('SELECT expires_at,management_scopes,status FROM client WHERE id=?').get(id) as any;
    if(!client)throw httpError(404,'Client not found');if(client.expires_at!==null&&client.expires_at<=Date.now())throw httpError(409,'Expired client cannot be rotated. Create a new client with a new expiry period.');
    // A revoked client stays revoked for delegated managers; only the owner can reactivate it.
    if(isDelegated(request)&&client.status!=='active')throw httpError(409,'Revoked client cannot be rotated by a delegated manager');
    // Delegated rotation must never reveal a token that carries management authority.
    if(JSON.parse(client.management_scopes).length)await verifyOwnerStepUp(hub,request,z.object({password:z.string().max(1024).optional(),totp:z.string().max(10).optional()}).strict().parse(request.body??{}));
    // A delegated rotation keeps the target's own address list; a target without one takes the manager's.
    const manager=delegatingClientId(request);if(manager&&!readAllowedAddresses(hub,id).length)writeAllowedAddresses(hub,id,readAllowedAddresses(hub,manager));
    const token=`umcp_${randomBytes(32).toString('base64url')}`;hub.db.prepare("UPDATE client SET token_hash=?,status='active' WHERE id=?").run(hashToken(token),id);markClientToken(hub,id,hashToken(token),!isDelegated(request));hub.db.prepare('DELETE FROM approval WHERE client_id=?').run(id);clearManagementRequests(hub,id);hub.audit({principal:'owner',action:'client.rotate',resource:id});return {token};
  });
  // Address allowlist and history of one agent client. Owner only: a management client cannot read or change it.
  app.get('/api/v1/clients/:id/addresses',route,async(request)=>{
    const id=params(request);
    if(isDelegated(request))throw httpError(403,'Only the owner can see the addresses of a client');
    if(!clientExists(hub,id))throw httpError(404,'Client not found');
    return {allowed_ips:readAllowedAddresses(hub,id),seen:readSeenAddresses(hub,id)};
  });
  app.put('/api/v1/clients/:id/addresses',{...route,config:{rateLimit:{max:8,timeWindow:'1 minute'}}},async(request)=>{
    const id=params(request);
    if(isDelegated(request))throw httpError(403,'Only the owner can change the addresses of a client');
    const body=z.object({allowed_ips:z.array(z.string().trim().min(1).max(64)).max(32),password:z.string().max(1024).optional(),totp:z.string().max(10).optional()}).strict().parse(request.body);
    await verifyOwnerStepUp(hub,request,body);
    if(!clientExists(hub,id))throw httpError(404,'Client not found');
    const list=validateAllowedAddresses(body.allowed_ips,hub.config.trustedProxies);
    writeAllowedAddresses(hub,id,list);hub.audit({principal:'owner',action:'client.addresses_update',resource:id,detail:`count=${list.length}`});return {allowed_ips:list};
  });
  // Lets a token issued before the chat mark existed get the mark. Only the owner, only for an active client that is
  // not a management client, not for a token a management client issued, and only for the token version the owner saw.
  app.post('/api/v1/clients/:id/chat-confirm/accept',route,async(request)=>{
    const id=params(request);
    if(isDelegated(request))throw httpError(403,'Only the owner can accept a token for chat confirmation');
    const body=z.object({token_version:z.string().min(1).max(64)}).strict().parse(request.body);
    const client=hub.db.prepare('SELECT status,expires_at,management_scopes,token_hash FROM client WHERE id=?').get(id) as any;
    if(!client)throw httpError(404,'Client not found');
    if(client.status!=='active'||(client.expires_at!==null&&client.expires_at<=Date.now()))throw httpError(409,'Only an active client can accept chat confirmation');
    if(JSON.parse(client.management_scopes).length)throw httpError(409,'A management client always uses the Approvals page');
    hub.db.transaction(()=>{
      if(tokenVersion(client.token_hash)!==body.token_version)throw httpError(409,'The token changed. Reload and check it again.');
      if(ownerToken(hub,id,client.token_hash))throw httpError(409,'This token already asks in chat');
      if(tokenOrigin(hub,id,client.token_hash)==='management')throw httpError(409,'A management client issued this token. Rotate it yourself to use chat confirmation.');
      acceptClientToken(hub,id,client.token_hash);
    })();
    hub.audit({principal:'owner',action:'client.chat_accept',resource:id});return {ok:true};
  });
  app.post('/api/v1/clients/:id/chat-confirm/undo',route,async(request)=>{
    const id=params(request);
    if(isDelegated(request))throw httpError(403,'Only the owner can undo chat confirmation for a token');
    const client=hub.db.prepare('SELECT token_hash FROM client WHERE id=?').get(id) as any;
    if(!client)throw httpError(404,'Client not found');
    if(!acceptedToken(hub,id,client.token_hash))throw httpError(409,'Chat confirmation was not accepted for the current token');
    undoClientToken(hub,id);hub.audit({principal:'owner',action:'client.chat_undo',resource:id});return {ok:true};
  });
  app.get('/api/v1/clients/:id/config',route,async(request)=>{
    const id=params(request),client=hub.db.prepare('SELECT kind FROM client WHERE id=?').get(id) as any;if(!client)throw httpError(404,'Client not found');
    const kind=z.enum(clientKinds).parse((request.query as any).kind||client.kind);const url=`${hub.config.origin}/mcp`;
    return clientConfig(kind,url);
  });
  app.post('/api/v1/emergency-stop',route,async(request)=>{const body=z.object({enabled:z.boolean()}).strict().parse(request.body);hub.setSetting('emergency_stop',String(body.enabled));if(body.enabled){hub.db.prepare('DELETE FROM approval').run();pendingApprovals(hub).clearWaiting();chatQuestions(hub).clear();clearManagementApprovals(hub);}hub.audit({principal:'owner',action:'emergency_stop.update',detail:body.enabled?'enabled':'disabled'});return {enabled:body.enabled};});
  // The address of a refused token stays with the owner; a management reader sees that the refusal happened.
  const redactForDelegated=(request:any,events:any[])=>{if(isDelegated(request))for(const event of events)if(event.action==='client.ip_refused'||event.action==='client.ip_new')event.detail='';};
  app.get('/api/v1/audit',route,async(request)=>{
    const q=z.object({limit:z.coerce.number().int().min(1).max(500).default(100),cursor:z.string().max(256).optional(),before:z.coerce.number().int().optional(),from:z.coerce.number().int().optional(),to:z.coerce.number().int().optional(),action:z.string().max(160).optional(),outcome:z.string().max(160).optional(),principal:z.string().max(160).optional(),resource:z.string().max(160).optional(),profile_id:z.string().uuid().optional(),account_id:z.string().uuid().optional(),account_alias:z.string().max(80).optional()}).parse(request.query);
    const where:string[]=[],values:(string|number)[]=[];
    if(q.cursor){let cursor:{ts:number;id:string};try{cursor=z.object({ts:z.number().int(),id:z.string().uuid()}).strict().parse(JSON.parse(Buffer.from(q.cursor,'base64url').toString('utf8')));}catch{throw httpError(400,'Invalid audit cursor');}where.push('(ts<? OR (ts=? AND id<?))');values.push(cursor.ts,cursor.ts,cursor.id);}
    for(const [field,op,value] of [['ts','<',q.before],['ts','>=',q.from],['ts','<=',q.to],['action','=',q.action],['outcome','=',q.outcome],['principal','=',q.principal],['resource','=',q.resource]] as const){if(value!==undefined){where.push(`${field}${op}?`);values.push(value);}}
    for(const [field,value] of [['profile_id',q.profile_id],['account_id',q.account_id],['account_alias',q.account_alias]] as const){if(value!==undefined){where.push(`${field}=?`);values.push(value);}}
    const events=hub.db.prepare(`SELECT * FROM audit_event${where.length?' WHERE '+where.join(' AND '):''} ORDER BY ts DESC,id DESC LIMIT ?`).all(...values,q.limit) as any[];
    for(const event of events)parseDetail(event);
    redactForDelegated(request,events);
    const last=events.at(-1);return {events,next_before:events.length===q.limit?last.ts:null,next_cursor:events.length===q.limit?Buffer.from(JSON.stringify({ts:last.ts,id:last.id})).toString('base64url'):null};
  });
  const counts=()=>({...Object.fromEntries(['connection','upstream','tool','client','profile','skill'].map(table=>[`${table}s`,(hub.db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as {count:number}).count])),
    enabled_tools:hub.db.prepare("SELECT count(*) FROM tool t JOIN upstream u ON u.id=t.upstream_id WHERE t.enabled=1 AND t.approved_fingerprint=t.fingerprint AND u.status='active'").pluck().get(),
    grants:hub.db.prepare("SELECT count(*) FROM profile_grant g JOIN tool t ON t.id=g.tool_id JOIN upstream u ON u.id=t.upstream_id WHERE t.enabled=1 AND t.approved_fingerprint=t.fingerprint AND u.status='active' AND g.action_class=t.risk AND g.connection_id IS u.connection_id").pluck().get(),
    active_clients:hub.db.prepare("SELECT count(*) FROM client WHERE status='active' AND (expires_at IS NULL OR expires_at>?)").pluck().get(Date.now())});
  app.get('/api/v1/overview',route,async(request)=>{const recent=(hub.db.prepare('SELECT * FROM audit_event ORDER BY ts DESC LIMIT 12').all() as any[]).map(e=>parseDetail(e));redactForDelegated(request,recent);return {counts:counts(),emergency_stop:hub.setting('emergency_stop')==='true',recent_events:recent,alerts_failed_at:isDelegated(request)?null:(Number(hub.setting('alerts:failed_at'))||null)};});
  app.get('/api/v1/overview/activity',route,async(request)=>{
    const {days,tz_offset}=z.object({days:z.coerce.number().int().min(1).max(90).default(14),tz_offset:z.coerce.number().int().min(-840).max(840).default(0)}).strict().parse(request.query);
    // tz_offset follows Date.getTimezoneOffset(): minutes to add to local time to reach UTC.
    const dayMs=86400_000,shift=tz_offset*60_000,today=Math.floor((Date.now()-shift)/dayMs),first=today-days+1;
    const rows=hub.db.prepare("SELECT CAST((ts-?)/86400000 AS INTEGER) AS day,sum(outcome='success') AS succeeded,sum(outcome<>'success') AS failed FROM audit_event WHERE ts>=? AND action='tool.call' GROUP BY day").all(shift,first*dayMs+shift) as {day:number;succeeded:number;failed:number}[];
    const byDay=new Map(rows.map(row=>[row.day,row]));
    return {days:Array.from({length:days},(_,index)=>{const day=first+index,row=byDay.get(day);return {date:new Date(day*dayMs).toISOString().slice(0,10),succeeded:row?.succeeded??0,failed:row?.failed??0};})};
  });
  app.get('/api/v1/system/diagnostics',route,async()=>({version:'0.1.0',schema_version:SCHEMA_VERSION,supported_schema_version:SCHEMA_VERSION,migration_status:'current',public_mode:hub.config.publicMode,origin:hub.config.origin,tls_status:hub.config.publicMode?'https_required_at_trusted_proxy':'loopback_http_only',trusted_proxy_count:hub.config.trustedProxies.length,master_key_loaded:hub.key.length===32,sqlite_integrity:hub.db.pragma('quick_check',{simple:true}),counts:counts(),stdio_enabled:true,telemetry_enabled:false,license:'MIT',protocol:'Official MCP SDK v2; tested revisions recorded in compatibility docs'}));
  app.get('/api/v1/settings',route,async()=>({audit_retention_days:Number(hub.setting('audit_retention_days')||hub.config.auditRetentionDays),public_mode:hub.config.publicMode,origin:hub.config.origin,telemetry_enabled:false,stdio_enabled:true}));
  app.patch('/api/v1/settings',route,async(request)=>{const body=z.object({audit_retention_days:z.number().int().min(1).max(365)}).strict().parse(request.body);hub.setSetting('audit_retention_days',String(body.audit_retention_days));hub.audit({principal:'owner',action:'settings.update'});return {ok:true};});
}
