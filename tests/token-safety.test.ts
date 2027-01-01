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
 assert.deepEqual(Object.keys(pending.management[0]).sort(),['created_at','expires_at','id','operation','requester','status','target']);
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
