import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from 'node:http';
import {Client,StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {Hub} from '../src/core.js';
import {loadConfig} from '../src/config.js';
import {createApp} from '../src/app.js';

const password='Token-safety-local-test-123!';
async function fixture(t:any){
 const reservation=createServer();await new Promise<void>(resolve=>reservation.listen(0,'127.0.0.1',resolve));const reservedPort=(reservation.address() as any).port;await new Promise<void>(resolve=>reservation.close(()=>resolve()));
 const dir=await mkdtemp(join(tmpdir(),'wmcp-token-safety-')),key=randomBytes(32),config=loadConfig({HUB_DATA_DIR:dir,HUB_PORT:String(reservedPort)});
 await writeFile(config.masterKeyFile,key,{mode:0o600});await writeFile(config.bootstrapTokenFile,'setup-token',{mode:0o600});
 const hub=new Hub(':memory:',key,config),app=await createApp(hub);const host=`127.0.0.1:${reservedPort}`;
 await app.inject({method:'POST',url:'/setup/claim',headers:{host},payload:{setup_token:'setup-token',password}});
 const login=await app.inject({method:'POST',url:'/auth/session',headers:{host},payload:{password}}),cookie=String(login.headers['set-cookie']).split(';')[0]!,csrf=login.json().csrf_token;
 const owner=(method:string,url:string,payload?:any)=>app.inject({method:method as any,url,headers:{host,cookie,'x-csrf-token':csrf},payload});
 const issue=async(scopes=['read'])=>{const r=await owner('POST','/api/v1/management/clients',{name:'Manager',scopes,password});assert.equal(r.statusCode,201,r.body);return r.json();};
 const clients:Client[]=[];
 await app.listen({host:'127.0.0.1',port:reservedPort});const port=(app.server.address() as any).port;
 const connect=async(token:string,path='/mcp/manage')=>{const c=new Client({name:'token-safety-test',version:'1'},{versionNegotiation:{mode:'auto'}});clients.push(c);await c.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}${path}`),{requestInit:{headers:{authorization:'Bearer '+token,host}}}));return c;};
 t.after(async()=>{for(const c of clients)await c.close().catch(()=>{});await app.close();hub.close();await rm(dir,{recursive:true,force:true});});
 return {app,hub,owner,issue,connect,host};
}
const text=(result:any)=>result.content?.[0]?.text??'';
const defaultProfile=(hub:Hub)=>hub.db.prepare('SELECT id FROM profile WHERE is_default=1').pluck().get() as string;

test('emergency stop makes management read-only: changes are refused, reads still work',async t=>{
 const f=await fixture(t),issued=await f.issue(['read','write','delete']),manager=await f.connect(issued.token);
 await f.owner('POST','/api/v1/emergency-stop',{enabled:true});
 const refused=await manager.callTool({name:'server_create',arguments:{name:'During stop',url:'https://8.8.4.4/mcp'}});
 assert.equal(refused.isError,true);assert.match(text(refused),/Emergency stop is active\. Management changes are refused/);
 assert.equal(f.hub.db.prepare('SELECT count(*) FROM upstream').pluck().get(),0);
 const revoke=await manager.callTool({name:'client_revoke',arguments:{id:issued.client.id,confirm:true}});
 assert.equal(revoke.isError,true);assert.equal(f.hub.db.prepare("SELECT status FROM client WHERE id=?").pluck().get(issued.client.id),undefined);
 assert.equal((await manager.callTool({name:'servers_list',arguments:{}})).isError,undefined);
 assert.equal((await manager.callTool({name:'overview_get',arguments:{}})).isError,undefined);
 // A delegated REST write that bypasses the MCP tool layer is refused by the guard as well.
 const rest=await f.app.inject({method:'POST',url:'/api/v1/upstreams',headers:{host:f.host,authorization:'Bearer '+issued.token},payload:{name:'bypass',url:'https://8.8.4.4/mcp'}});
 assert.ok(rest.statusCode>=400&&rest.statusCode!==201,'a REST write with a management token is refused');
 await f.owner('POST','/api/v1/emergency-stop',{enabled:false});
 assert.equal((await manager.callTool({name:'server_create',arguments:{name:'After stop',url:'https://8.8.4.4/mcp'}})).isError,undefined);
});

test('a management delete of a profile waits for owner approval of the exact call, once, bound to the requester',async t=>{
 const f=await fixture(t),issued=await f.issue(['read','write','delete']),manager=await f.connect(issued.token);
 const other=await f.issue(['read','delete']),otherClient=await f.connect(other.token);
 const created=(await f.owner('POST','/api/v1/profiles',{name:'Disposable'})).json().profile;
 const args={id:created.id,confirm:true};
 const first=await manager.callTool({name:'profile_delete',arguments:args});
 assert.equal(first.isError,true);assert.match(text(first),/must approve this exact operation/);
 assert.ok(f.hub.db.prepare('SELECT id FROM profile WHERE id=?').get(created.id),'nothing changes before approval');
 const pending=(await f.owner('GET','/api/v1/approvals/pending')).json();
 assert.equal(pending.management.length,1);
 assert.equal(JSON.stringify(pending.management[0]).includes('token'),false);assert.equal(pending.management[0].target_id,created.id);assert.equal(pending.management[0].changed,false);
 assert.equal(pending.management[0].target,'Disposable');assert.equal(pending.management[0].requester,'Manager');
 assert.equal(pending.management[0].operation,'profile_delete');
 // Another client asking for the same call does not use the owner's approval.
 const approvalId=pending.management[0].id;
 assert.equal((await f.owner('POST',`/api/v1/management/approvals/${approvalId}/approve`)).statusCode,200);
 const bypass=await otherClient.callTool({name:'profile_delete',arguments:args});
 assert.equal(bypass.isError,true);
 // Different arguments are a different call.
 const changed=await manager.callTool({name:'profile_delete',arguments:{id:created.id,replacement_profile_id:defaultProfile(f.hub),confirm:true}});
 assert.equal(changed.isError,true);
 // The approved call runs once.
 assert.equal((await manager.callTool({name:'profile_delete',arguments:args})).isError,undefined);
 assert.equal(f.hub.db.prepare('SELECT id FROM profile WHERE id=?').get(created.id),undefined);
 const again=await f.owner('POST','/api/v1/profiles',{name:'Disposable'});const secondId=again.json().profile.id;
 const replay=await manager.callTool({name:'profile_delete',arguments:{id:secondId,confirm:true}});
 assert.equal(replay.isError,true);
});

test('an approval cannot be given or used by a management token, and the approval route refuses it',async t=>{
 const f=await fixture(t),issued=await f.issue(['read','write','delete']),manager=await f.connect(issued.token);
 const created=(await f.owner('POST','/api/v1/profiles',{name:'Kept'})).json().profile;
 await manager.callTool({name:'profile_delete',arguments:{id:created.id,confirm:true}});
 const id=(await f.owner('GET','/api/v1/approvals/pending')).json().management[0].id;
 const self=await f.app.inject({method:'POST',url:`/api/v1/management/approvals/${id}/approve`,headers:{host:f.host,authorization:'Bearer '+issued.token}});
 assert.notEqual(self.statusCode,200);
 const list=await f.app.inject({method:'GET',url:'/api/v1/approvals/pending',headers:{host:f.host,authorization:'Bearer '+issued.token}});
 assert.notEqual(list.statusCode,200);
 assert.equal((await manager.callTool({name:'profile_delete',arguments:{id:created.id,confirm:true}})).isError,true);
 assert.ok(f.hub.db.prepare('SELECT id FROM profile WHERE id=?').get(created.id));
});

test('a management client create or rotate waits for approval and returns its secret only to the consuming call',async t=>{
 const f=await fixture(t),issued=await f.issue(['read','write']),manager=await f.connect(issued.token);
 const args={name:'Agent via manager',kind:'codex',profile_id:defaultProfile(f.hub)};
 const first=await manager.callTool({name:'client_create',arguments:args});
 assert.equal(first.isError,true);assert.equal(text(first).includes('umcp_'),false);
 const pending=(await f.owner('GET','/api/v1/approvals/pending')).json();
 assert.equal(JSON.stringify(pending).includes('umcp_'),false,'no secret on the Approvals page');
 assert.equal(pending.management[0].operation,'client_create');assert.equal(pending.management[0].target,'Agent via manager');
 await f.owner('POST',`/api/v1/management/approvals/${pending.management[0].id}/approve`);
 const made=await manager.callTool({name:'client_create',arguments:args});
 assert.equal(made.isError,undefined,text(made));assert.match(text(made),/umcp_/);
 assert.equal(f.hub.db.prepare("SELECT count(*) FROM client WHERE name='Agent via manager'").pluck().get(),1);
 // Rotate: waits, then the new token is returned once to the consuming call, and the old one stops working.
 const clientId=f.hub.db.prepare("SELECT id FROM client WHERE name='Agent via manager'").pluck().get() as string;
 const rotateArgs={id:clientId};
 assert.equal((await manager.callTool({name:'client_rotate',arguments:rotateArgs})).isError,true);
 const rotateId=(await f.owner('GET','/api/v1/approvals/pending')).json().management.find((entry:any)=>entry.operation==='client_rotate').id;
 await f.owner('POST',`/api/v1/management/approvals/${rotateId}/reject`);
 assert.equal((await manager.callTool({name:'client_rotate',arguments:rotateArgs})).isError,true,'a rejected call waits again, it does not run');
 const rotateNow=(await f.owner('GET','/api/v1/approvals/pending')).json().management.find((entry:any)=>entry.operation==='client_rotate').id;
 await f.owner('POST',`/api/v1/management/approvals/${rotateNow}/approve`);
 const rotated=await manager.callTool({name:'client_rotate',arguments:rotateArgs});
 assert.equal(rotated.isError,undefined,text(rotated));assert.match(text(rotated),/umcp_/);
});

test('a management client revoke waits for approval; a rejected or unknown request does nothing',async t=>{
 const f=await fixture(t),issued=await f.issue(['read','delete']),manager=await f.connect(issued.token);
 const target=await f.issue(['read']);
 assert.equal((await manager.callTool({name:'client_revoke',arguments:{id:target.client.id,confirm:true}})).isError,true);
 assert.equal(f.hub.db.prepare('SELECT status FROM management_client WHERE id=?').pluck().get(target.client.id),'active');
 const id=(await f.owner('GET','/api/v1/approvals/pending')).json().management[0].id;
 assert.equal((await f.owner('POST',`/api/v1/management/approvals/${id}/approve`)).statusCode,200);
 assert.equal((await f.owner('POST',`/api/v1/management/approvals/${id}/approve`)).statusCode,404,'a decided request cannot be decided again');
 assert.equal((await f.owner('POST','/api/v1/management/approvals/00000000-0000-4000-8000-000000000000/approve')).statusCode,404);
});

test('a management server edit that changes the URL drops its profile grants; an owner edit keeps them',async t=>{
 const f=await fixture(t),issued=await f.issue(['read','write']),manager=await f.connect(issued.token);
 const server=(await f.owner('POST','/api/v1/upstreams',{name:'Grant MCP',url:'https://8.8.8.8/mcp'})).json().upstream;
 const toolId=randomUUID();f.hub.db.prepare("INSERT INTO tool(id,upstream_id,name,gateway_name,input_schema,fingerprint,approved_fingerprint,risk,enabled) VALUES(?,?,'read_docs',?,'{}','fp','fp','read',1)").run(toolId,server.id,'grant-test-'+toolId);
 f.hub.db.prepare('INSERT INTO profile_grant(profile_id,tool_id,connection_id,action_class) VALUES(?,?,NULL,?)').run(defaultProfile(f.hub),toolId,'read');
 const before=f.hub.db.prepare('SELECT count(*) FROM profile_grant').pluck().get() as number;
 await f.owner('PATCH',`/api/v1/upstreams/${server.id}`,{url:'https://8.8.4.4/mcp'});
 assert.equal(f.hub.db.prepare('SELECT count(*) FROM profile_grant').pluck().get(),before,'owner edits keep grants');
 const moved=await manager.callTool({name:'server_update',arguments:{id:server.id,url:'https://8.8.8.8/mcp'}});
 assert.equal(moved.isError,undefined,text(moved));
 assert.equal(f.hub.db.prepare('SELECT count(*) FROM profile_grant').pluck().get(),0,'a management URL change drops the grants');
 const renamed=await manager.callTool({name:'server_update',arguments:{id:server.id,name:'Renamed only'}});
 assert.equal(renamed.isError,undefined);
});

test('revoke management-issued needs owner step-up and revokes only clients a management client issued',async t=>{
 const f=await fixture(t),issued=await f.issue(['read','write']),manager=await f.connect(issued.token);
 const args={name:'Delegated agent',kind:'codex',profile_id:defaultProfile(f.hub)};
 await manager.callTool({name:'client_create',arguments:args});
 await f.owner('POST',`/api/v1/management/approvals/${(await f.owner('GET','/api/v1/approvals/pending')).json().management[0].id}/approve`);
 assert.equal((await manager.callTool({name:'client_create',arguments:args})).isError,undefined);
 const ownerMade=await f.owner('POST','/api/v1/clients',{name:'Owner agent',kind:'codex',profile_id:defaultProfile(f.hub)});
 assert.equal(ownerMade.statusCode,201);
 // Without the password, nothing changes.
 assert.notEqual((await f.owner('POST','/api/v1/clients/revoke-management-issued',{confirm:true})).statusCode,200,'step-up is required');
 // A management token cannot call it.
 const bypass=await f.app.inject({method:'POST',url:'/api/v1/clients/revoke-management-issued',headers:{host:f.host,authorization:'Bearer '+issued.token},payload:{password,confirm:true}});
 assert.notEqual(bypass.statusCode,200);
 assert.equal(f.hub.db.prepare("SELECT count(*) FROM client WHERE status='active'").pluck().get(),2);
 const done=await f.owner('POST','/api/v1/clients/revoke-management-issued',{password,confirm:true});
 assert.equal(done.statusCode,200,done.body);
 assert.equal(done.json().revoked,1);
 assert.equal(f.hub.db.prepare("SELECT status FROM client WHERE name='Delegated agent'").pluck().get(),'revoked');
 assert.equal(f.hub.db.prepare("SELECT status FROM client WHERE name='Owner agent'").pluck().get(),'active');
 assert.equal(f.hub.db.prepare("SELECT count(*) FROM audit_event WHERE action='client.revoke_management_issued'").pluck().get(),1);
});

test('a server a management client repointed gets no grants from management until the owner grants it again',async t=>{
 const f=await fixture(t),issued=await f.issue(['read','write']),manager=await f.connect(issued.token);
 const server=(await f.owner('POST','/api/v1/upstreams',{name:'Repointed',url:'https://8.8.8.8/mcp'})).json().upstream;
 const toolId=randomUUID();f.hub.db.prepare("INSERT INTO tool(id,upstream_id,name,gateway_name,input_schema,fingerprint,approved_fingerprint,risk,enabled) VALUES(?,?,'read_docs',?,'{}','fp','fp','read',1)").run(toolId,server.id,'grant-mark-'+toolId);
 f.hub.db.prepare("UPDATE upstream SET status='active' WHERE id=?").run(server.id);
 const profile=defaultProfile(f.hub);
 f.hub.db.prepare('INSERT INTO profile_grant(profile_id,tool_id,connection_id,action_class) VALUES(?,?,NULL,?)').run(profile,toolId,'read');
 const mark=()=>f.hub.setting('grant_required:'+server.id)!==undefined;
 // First repoint by management: grants dropped, mark set.
 assert.equal((await manager.callTool({name:'server_update',arguments:{id:server.id,url:'https://8.8.8.8/mcp?x'}})).isError,true,'query strings are refused');
 assert.equal((await manager.callTool({name:'server_update',arguments:{id:server.id,url:'https://8.8.4.4/mcp'}})).isError,undefined);
 assert.equal(mark(),true);
 assert.equal(f.hub.db.prepare('SELECT count(*) FROM profile_grant').pluck().get(),0);
 // Second repoint keeps the mark.
 assert.equal((await manager.callTool({name:'server_update',arguments:{id:server.id,url:'https://8.8.8.8/mcp'}})).isError,undefined);
 assert.equal(mark(),true,'a second repoint keeps the mark');
 // The server is active again, but management cannot grant it: set access and clone both refuse or skip.
 f.hub.db.prepare("UPDATE upstream SET status='active' WHERE id=?").run(server.id);f.hub.db.prepare("DELETE FROM settings WHERE key=?").run('import_requires_refresh:'+server.id);
 const refused=await manager.callTool({name:'profile_set_access',arguments:{id:profile,server_ids:[server.id],confirm_replace:true}});
 assert.equal(refused.isError,true);assert.match(text(refused),/owner must grant this MCP server again/);
 assert.equal(f.hub.db.prepare('SELECT count(*) FROM profile_grant').pluck().get(),0);
 const cloned=await manager.callTool({name:'profile_clone',arguments:{id:profile,name:'Cloned by management'}});
 assert.equal(cloned.isError,undefined,text(cloned));
 assert.equal(f.hub.db.prepare("SELECT count(*) FROM profile_grant pg JOIN profile p ON p.id=pg.profile_id WHERE p.name='Cloned by management'").pluck().get(),0,'a delegated clone skips the server');
 // The owner's own grant clears the mark, and management may grant again after that.
 // The owner's page is shown in the review list, and a stale save without the confirmation keeps the mark.
 assert.equal((await f.owner('GET',`/api/v1/profiles/${profile}`)).json().review_servers.map((row:any)=>row.id).includes(server.id),true);
 assert.equal((await f.owner('GET','/api/v1/upstreams')).json().upstreams.find((row:any)=>row.id===server.id).grant_required,true);
 const stale=await f.owner('PUT',`/api/v1/profiles/${profile}/grants`,{grants:[{tool_id:toolId,action_class:'read'}]});
 assert.equal(stale.statusCode,409,'a save without the confirmation grants nothing for a changed server');
 assert.match(stale.json().message,/Confirm it under Profiles/);
 assert.equal(f.hub.db.prepare('SELECT count(*) FROM profile_grant').pluck().get(),0,'the refused save writes no grant');
 assert.equal(mark(),true,'a save without the confirmation does not clear the mark');
 // The owner's confirmation of that server clears the mark and the change record.
 const ownerGrant=await f.owner('PUT',`/api/v1/profiles/${profile}/grants`,{grants:[{tool_id:toolId,action_class:'read'}],confirm_server_ids:[server.id]});
 assert.equal(ownerGrant.statusCode,200,ownerGrant.body);
 assert.equal(mark(),false,'the owner confirmation clears the mark');
 // A repoint after that sets the mark again, so the owner's older grant does not carry over.
 assert.equal((await manager.callTool({name:'server_update',arguments:{id:server.id,url:'https://8.8.4.4/mcp'}})).isError,undefined);
 assert.equal(mark(),true);
});

test('a config import marks each imported server, so its grants wait for the owner to save them',async t=>{
 const f=await fixture(t);
 const server=(await f.owner('POST','/api/v1/upstreams',{name:'Imported',url:'https://8.8.8.8/mcp'})).json().upstream;
 const {exportConfig,importConfig}=await import('../src/backup.js');
 const config=await exportConfig(f.hub);
 assert.ok(config.upstreams.some((u:any)=>u.id===server.id));
 f.hub.db.prepare("DELETE FROM settings WHERE key=?").run('grant_required:'+server.id);
 f.hub.db.prepare('DELETE FROM upstream WHERE id=?').run(server.id);
 await importConfig(f.hub,{...config,profiles:[],connections:[],tools:[],grants:[],skills:[]});
 assert.equal(f.hub.setting('grant_required:'+server.id),'import','an imported server is marked as an import, not a change by management');
});

test('a request whose target was renamed is flagged, cannot be approved, and a repeat call makes a new request with the new values',async t=>{
 const f=await fixture(t),issued=await f.issue(['read','delete']),manager=await f.connect(issued.token);
 const server=(await f.owner('POST','/api/v1/upstreams',{name:'Old name',url:'https://8.8.8.8/mcp'})).json().upstream;
 assert.equal((await manager.callTool({name:'server_delete',arguments:{id:server.id,confirm:true}})).isError,true);
 assert.equal((await f.owner('PATCH',`/api/v1/upstreams/${server.id}`,{name:'New name'})).statusCode,200);
 const flagged=(await f.owner('GET','/api/v1/approvals/pending')).json().management[0];
 assert.equal(flagged.changed,true);assert.equal(flagged.current_details.find((row:any)=>row.label==='Server').value,'New name');
 const id=flagged.id;
 assert.equal((await f.owner('POST',`/api/v1/management/approvals/${id}/approve`)).statusCode,409,'a changed request cannot be approved');
 assert.equal((await manager.callTool({name:'server_delete',arguments:{id:server.id,confirm:true}})).isError,true,'the repeat waits again');
 const fresh=(await f.owner('GET','/api/v1/approvals/pending')).json().management;
 assert.equal(fresh.length,1);assert.equal(fresh[0].changed,false);assert.equal(fresh[0].details[0].value,'New name');
 assert.equal((await f.owner('POST',`/api/v1/management/approvals/${fresh[0].id}/approve`)).statusCode,200);
 assert.equal((await manager.callTool({name:'server_delete',arguments:{id:server.id,confirm:true}})).isError,undefined);
 assert.equal(f.hub.db.prepare('SELECT count(*) FROM upstream').pluck().get(),0);
});

test('a stopped gateway refuses changes from management, even when they are repeated or approved earlier',async t=>{
 const f=await fixture(t),issued=await f.issue(['read','write','delete']),manager=await f.connect(issued.token);
 const server=(await f.owner('POST','/api/v1/upstreams',{name:'Stopped MCP',url:'https://8.8.8.8/mcp'})).json().upstream;
 assert.equal((await manager.callTool({name:'server_delete',arguments:{id:server.id,confirm:true}})).isError,true);
 const waiting=(await f.owner('GET','/api/v1/approvals/pending')).json().management[0];
 assert.equal((await f.owner('POST',`/api/v1/management/approvals/${waiting.id}/approve`)).statusCode,200);
 await f.owner('POST','/api/v1/emergency-stop',{enabled:true});
 const blocked=await manager.callTool({name:'server_delete',arguments:{id:server.id,confirm:true}});
 assert.equal(blocked.isError,true);assert.match(text(blocked),/Emergency stop is active/);
 assert.equal((await manager.callTool({name:'server_update',arguments:{id:server.id,name:'During stop'}})).isError,true);
 assert.equal((await manager.callTool({name:'server_auto_approve',arguments:{id:server.id,trust_server:true}})).isError,true);
 assert.equal(f.hub.db.prepare('SELECT count(*) FROM upstream').pluck().get(),1,'nothing was deleted');
 assert.equal(f.hub.db.prepare("SELECT name FROM upstream").pluck().get(),'Stopped MCP','nothing was renamed');
 await f.owner('POST','/api/v1/emergency-stop',{enabled:false});
});

test('requests and approvals of a management client end with its revoke or rotate, and an approved one can be withdrawn',async t=>{
 const f=await fixture(t),issued=await f.issue(['read','write']),manager=await f.connect(issued.token);
 const args={name:'Waiting agent',kind:'codex',profile_id:defaultProfile(f.hub)};
 assert.equal((await manager.callTool({name:'client_create',arguments:args})).isError,true);
 assert.equal((await f.owner('GET','/api/v1/approvals/pending')).json().management.length,1);
 assert.equal((await f.owner('POST',`/api/v1/management/clients/${issued.client.id}/rotate`,{password})).statusCode,200);
 assert.equal((await f.owner('GET','/api/v1/approvals/pending')).json().management.length,0,'a rotated requester loses its requests');
 const again=await f.connect((await f.issue(['read','write'])).token);
 assert.equal((await again.callTool({name:'client_create',arguments:args})).isError,true);
 const second=(await f.owner('GET','/api/v1/approvals/pending')).json().management[0];
 assert.equal((await f.owner('POST',`/api/v1/management/approvals/${second.id}/approve`)).statusCode,200);
 const withdrawn=await f.owner('POST',`/api/v1/management/approvals/${second.id}/reject`);
 assert.equal(withdrawn.json().withdrawn,true);
 assert.equal((await again.callTool({name:'client_create',arguments:args})).isError,true,'a withdrawn approval cannot be used');
 const pending=(await f.owner('GET','/api/v1/approvals/pending')).json().management[0];
 await f.owner('POST',`/api/v1/management/approvals/${pending.id}/approve`);
 assert.equal((await f.owner('POST','/api/v1/management/clients/'+(await f.owner('GET','/api/v1/management/clients')).json().clients.find((c:any)=>c.name==='Manager'&&c.id!==issued.client.id)?.id+'/revoke')).statusCode,200);
 assert.equal(f.hub.db.prepare("SELECT count(*) FROM audit_event WHERE action='management.approval.withdraw'").pluck().get(),1);
});

test('a sticky changed flag stays after the target is restored, and a card shows what management changed before the request',async t=>{
 const f=await fixture(t),issued=await f.issue(['read','write','delete']),manager=await f.connect(issued.token);
 const server=(await f.owner('POST','/api/v1/upstreams',{name:'Original name',url:'https://8.8.8.8/mcp'})).json().upstream;
 // Management renames the server before the request: the card shows the old name.
 assert.equal((await manager.callTool({name:'server_update',arguments:{id:server.id,name:'Renamed by manager'}})).isError,undefined);
 assert.equal((await manager.callTool({name:'server_delete',arguments:{id:server.id,confirm:true}})).isError,true);
 const card=(await f.owner('GET','/api/v1/approvals/pending')).json().management[0];
 assert.equal(card.changed,false);
 const changed=card.details.find((row:any)=>row.label==='Changed by management');
 assert.ok(changed,'the card names the management change');assert.match(changed.value,/name was Original name/);
 // A rename after the request flags it; restoring the name does not unflag it.
 assert.equal((await f.owner('PATCH',`/api/v1/upstreams/${server.id}`,{name:'Someone else'})).statusCode,200);
 assert.equal((await f.owner('GET','/api/v1/approvals/pending')).json().management[0].changed,true);
 assert.equal((await f.owner('PATCH',`/api/v1/upstreams/${server.id}`,{name:'Renamed by manager'})).statusCode,200);
 const sticky=(await f.owner('GET','/api/v1/approvals/pending')).json().management[0];
 assert.equal(sticky.changed,true,'the flag stays once set');
 assert.equal((await f.owner('POST',`/api/v1/management/approvals/${sticky.id}/approve`)).statusCode,409);
});

test('the first value of each field is kept when management changes it again, so the owner sees the original',async t=>{
 const f=await fixture(t),issued=await f.issue(['read','write','delete']),manager=await f.connect(issued.token);
 const server=(await f.owner('POST','/api/v1/upstreams',{name:'Alpha',url:'https://8.8.8.8/mcp'})).json().upstream;
 assert.equal((await manager.callTool({name:'server_update',arguments:{id:server.id,name:'Beta'}})).isError,undefined);
 assert.equal((await manager.callTool({name:'server_update',arguments:{id:server.id,name:'Gamma'}})).isError,undefined);
 assert.equal((await manager.callTool({name:'server_delete',arguments:{id:server.id,confirm:true}})).isError,true);
 const card=(await f.owner('GET','/api/v1/approvals/pending')).json().management[0];
 assert.match(card.details.find((row:any)=>row.label==='Changed by management').value,/^name was Alpha$/);
});

test('a marked server keeps its existing grants; only a new tool of it is refused until the owner confirms',async t=>{
 const f=await fixture(t);
 const {setGrantRequired}=await import('../src/grant-mark.js');
 const server=(await f.owner('POST','/api/v1/upstreams',{name:'Kept grants',url:'https://8.8.8.8/mcp'})).json().upstream;
 const tool=(id:string)=>{f.hub.db.prepare("INSERT INTO tool(id,upstream_id,name,gateway_name,input_schema,fingerprint,approved_fingerprint,risk,enabled) VALUES(?,?,?,?,'{}','fp','fp','read',1)").run(id,server.id,'read_'+id.slice(0,6),'gw-'+id);return id;};
 const first=tool(randomUUID()),second=tool(randomUUID());
 assert.equal((await f.owner('PUT',`/api/v1/profiles/${defaultProfile(f.hub)}/grants`,{grants:[{tool_id:first,action_class:'read'}]})).statusCode,200);
 setGrantRequired(f.hub,server.id,true,'import');
 // Keeping the existing grant goes through; adding a tool of the marked server does not.
 assert.equal((await f.owner('PUT',`/api/v1/profiles/${defaultProfile(f.hub)}/grants`,{grants:[{tool_id:first,action_class:'read'}]})).statusCode,200);
 assert.equal(f.hub.setting('grant_required:'+server.id),'import');
 const added=await f.owner('PUT',`/api/v1/profiles/${defaultProfile(f.hub)}/grants`,{grants:[{tool_id:first,action_class:'read'},{tool_id:second,action_class:'read'}]});
 assert.equal(added.statusCode,409);
 assert.equal(f.hub.db.prepare('SELECT count(*) FROM profile_grant').pluck().get(),1,'the refused save leaves the grant as it was');
 assert.equal((await f.owner('PUT',`/api/v1/profiles/${defaultProfile(f.hub)}/grants`,{grants:[{tool_id:first,action_class:'read'},{tool_id:second,action_class:'read'}],confirm_server_ids:[server.id]})).statusCode,200);
 assert.equal(f.hub.setting('grant_required:'+server.id),undefined,'the confirmation clears the mark');
});

test('an owner rename keeps the prior value that management recorded, for the owner to read',async t=>{
 const f=await fixture(t),issued=await f.issue(['read','write','delete']),manager=await f.connect(issued.token);
 const server=(await f.owner('POST','/api/v1/upstreams',{name:'Alpha',url:'https://8.8.8.8/mcp'})).json().upstream;
 assert.equal((await manager.callTool({name:'server_update',arguments:{id:server.id,name:'Beta'}})).isError,undefined);
 assert.equal((await f.owner('PATCH',`/api/v1/upstreams/${server.id}`,{name:'Owner name'})).statusCode,200);
 const listed=(await f.owner('GET','/api/v1/upstreams')).json().upstreams.find((row:any)=>row.id===server.id);
 assert.deepEqual(listed.managed_changes.map((change:any)=>[change.field,change.from]),[['name','Alpha']]);
});
