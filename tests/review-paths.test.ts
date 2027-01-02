import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {randomBytes} from 'node:crypto';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import Database from 'better-sqlite3';
import {Server,createMcpHandler} from '@modelcontextprotocol/server';
import {toNodeHandler} from '@modelcontextprotocol/node';
import {Client,StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {createApp} from '../src/app.js';
import {loadConfig} from '../src/config.js';
import {Hub} from '../src/core.js';
import {createEncryptedBackup,exportConfig,importConfig,restoreBackup} from '../src/backup.js';

// Review paths of "Ask for deletes only": the owner's switch and tool approvals, management calls, chat, and the
// restore and import paths. The claimed owner is needed for management clients, which are issued with the password.
const password='Review-paths-local-test-123!';
const schema={type:'object' as const,properties:{applicationId:{type:'string'}},required:['applicationId'],additionalProperties:false};
const upstreamTools=[
 {name:'application-one',inputSchema:schema,annotations:{readOnlyHint:true}},
 {name:'application-update',inputSchema:schema},
 {name:'application-delete',inputSchema:schema},
];

async function fixture(t:any){
 const handler=createMcpHandler(()=>{
  const server=new Server({name:'fake',version:'1'},{capabilities:{tools:{}}});
  server.setRequestHandler('tools/list',()=>({tools:upstreamTools}));
  server.setRequestHandler('tools/call',()=>({content:[{type:'text',text:'done'}]}));return server;
 });
 const node=toNodeHandler(handler),upstream=createServer((req,res)=>void node(req,res));
 await new Promise<void>(resolve=>upstream.listen(0,'127.0.0.1',resolve));
 const reservation=createServer();await new Promise<void>(resolve=>reservation.listen(0,'127.0.0.1',resolve));const port=(reservation.address() as any).port;await new Promise<void>(resolve=>reservation.close(()=>resolve()));
 const dir=await mkdtemp(join(tmpdir(),'wmcp-review-paths-')),key=randomBytes(32),config=loadConfig({HUB_DATA_DIR:dir,HUB_PORT:String(port)});
 await writeFile(config.masterKeyFile,key,{mode:0o600});await writeFile(config.bootstrapTokenFile,'setup-token',{mode:0o600});
 let hub=new Hub(join(dir,'hub.sqlite'),key,config),app=await createApp(hub);const host=`127.0.0.1:${port}`;
 await app.inject({method:'POST',url:'/setup/claim',headers:{host},payload:{setup_token:'setup-token',password}});
 const login=await app.inject({method:'POST',url:'/auth/session',headers:{host},payload:{password}}),cookie=String(login.headers['set-cookie']).split(';')[0]!,csrf=login.json().csrf_token;
 const owner=(method:string,url:string,payload?:any)=>app.inject({method:method as any,url,headers:{host,cookie,'x-csrf-token':csrf},payload});
 const ok=async(method:'GET'|'POST'|'PATCH'|'DELETE',url:string,payload?:any)=>{const res=await owner(method,url,payload);assert.ok(res.statusCode<300,res.body);return res.json();};
 await app.listen({host:'127.0.0.1',port});const base=`http://127.0.0.1:${port}`;
 const clients:Client[]=[];
 t.after(async()=>{await Promise.all(clients.map(c=>c.close().catch(()=>{})));await app.close();hub.close();await handler.close();upstream.closeAllConnections();await new Promise<void>(resolve=>upstream.close(()=>resolve()));await rm(dir,{recursive:true,force:true});});
 const {upstream:server}=await ok('POST','/api/v1/upstreams',{name:'dokploy',url:`http://127.0.0.1:${(upstream.address() as any).port}/mcp`,allowed_private_ips:['127.0.0.1']});
 await ok('POST',`/api/v1/upstreams/${server.id}/auto-approve-tools`,{trust_server:true});
 const list=(await ok('GET','/api/v1/tools?include_metadata=true')).tools as any[];
 const profile=hub.db.prepare('SELECT id FROM profile WHERE is_default=1').pluck().get() as string;
 for(const tool of list)hub.db.prepare('INSERT INTO profile_grant VALUES(?,?,NULL,?)').run(profile,tool.id,tool.risk);
 const toolNamed=(name:string)=>{const tool=hub.db.prepare('SELECT * FROM tool WHERE name=?').get(name) as any;assert.ok(tool,name);return tool;};
 const policy=()=>ok('GET','/api/v1/upstreams').then(body=>body.upstreams.find((u:any)=>u.id===server.id));
 const marks=()=>hub.db.prepare("SELECT key FROM settings WHERE substr(key,1,14)='reviewed_tool:'").pluck().all() as string[];
 const clearMarks=()=>hub.db.prepare("DELETE FROM settings WHERE substr(key,1,14)='reviewed_tool:'").run();
 // The agent's call, through the SDK: 'success' or the gateway error code.
 const agent=async(name:string)=>{
  const {token}=await ok('POST','/api/v1/clients',{name,kind:'claude',profile_id:profile});
  const sdk=new Client({name,version:'1'},{versionNegotiation:{mode:'auto'}});clients.push(sdk);
  await sdk.connect(new StreamableHTTPClientTransport(new URL(base+'/mcp'),{requestInit:{headers:{authorization:'Bearer '+token}}}));
  const call=(toolName:string,args:Record<string,unknown>)=>sdk.callTool({name:toolNamed(toolName).gateway_name,arguments:args}).then(()=>'success',(error:any)=>String(error.data?.code??error.message));
  return {token,call};
 };
 // A management client with the given scopes, connected to the management endpoint.
 const manager=async(scopes:string[])=>{
  const issued=await ok('POST','/api/v1/management/clients',{name:'Manager',scopes,password});
  const sdk=new Client({name:'manager',version:'1'},{versionNegotiation:{mode:'auto'}});clients.push(sdk);
  await sdk.connect(new StreamableHTTPClientTransport(new URL(base+'/mcp/manage'),{requestInit:{headers:{authorization:'Bearer '+issued.token,host}}}));
  return async(name:string,args:Record<string,unknown>)=>{const result:any=await sdk.callTool({name,arguments:args});return {isError:!!result.isError,text:result.content?.[0]?.text??''};};
 };
 return {get hub(){return hub;},base,server,ok,owner,policy,marks,clearMarks,toolNamed,agent,manager,
  restart:async()=>{await app.close();hub.close();hub=new Hub(join(dir,'hub.sqlite'),key,config);app=await createApp(hub);await app.listen({host:'127.0.0.1',port});},
  dir,key,config};
}

const setPolicy=(f:any,body:Record<string,unknown>)=>f.ok('PATCH',`/api/v1/upstreams/${f.server.id}`,body);

test('the owner switch marks only the tools listed in that save, at the fingerprint shown',async t=>{
 const f=await fixture(t),{call}=await f.agent('switch');
 const update=f.toolNamed('application-update');
 f.clearMarks();
 await setPolicy(f,{write_policy:'deletes_only'});
 assert.equal(await call('application-update',{applicationId:'a'}),'approval_required','a switch without a list marks nothing');
 await setPolicy(f,{write_policy:'approve'});
 await setPolicy(f,{write_policy:'deletes_only',reviewed_tools:[{id:update.id,fingerprint:'changed-after-loading'}]});
 assert.equal(await call('application-update',{applicationId:'b'}),'approval_required','a tool that changed after loading is not marked');
 await setPolicy(f,{write_policy:'approve'});
 await setPolicy(f,{write_policy:'deletes_only',reviewed_tools:[{id:update.id,fingerprint:update.fingerprint}]});
 assert.equal(await call('application-update',{applicationId:'c'}),'success','the listed tool at its shown fingerprint is marked');
 assert.equal(await call('application-delete',{applicationId:'c'}),'approval_required');
 // A later save that keeps the mode and lists tools marks nothing: the review came from the switch only.
 f.clearMarks();
 await f.ok('PATCH',`/api/v1/upstreams/${f.server.id}`,{name:'renamed',reviewed_tools:[{id:update.id,fingerprint:update.fingerprint}]});
 assert.equal(await call('application-update',{applicationId:'d'}),'approval_required','a later save does not mark');
 assert.equal((await f.owner('PATCH',`/api/v1/upstreams/${f.server.id}`,{write_policy:'deletes_only',reviewed_tools:'all'})).statusCode,400,'a malformed list is refused');
});

test('a disabled tool loses its review, and management enabling does not restore it',async t=>{
 const f=await fixture(t),{call}=await f.agent('review');
 const update=f.toolNamed('application-update');
 const manage=await f.manager(['read','write']);
 await setPolicy(f,{write_policy:'deletes_only'});
 // The owner's approval marks the tool; disabling it removes the mark.
 await f.ok('POST',`/api/v1/tools/${update.id}/approve`,{risk:'write',enabled:true});
 assert.ok(f.marks().includes('reviewed_tool:'+update.id),'an owner approval with enabled true marks');
 assert.equal(await call('application-update',{applicationId:'a'}),'success');
 await f.ok('POST',`/api/v1/tools/${update.id}/approve`,{risk:'write',enabled:false});
 assert.equal(f.marks().includes('reviewed_tool:'+update.id),false,'a disable removes the mark');
 // Management enables the tool again: that is not review.
 assert.equal((await manage('tool_approve',{id:update.id,risk:'write',enabled:true})).isError,false);
 assert.equal(await call('application-update',{applicationId:'b'}),'approval_required','management enabling is not review');
 // The owner marks it again, then management auto-approves the server: its enabling also removes the review.
 await f.ok('POST',`/api/v1/tools/${update.id}/approve`,{risk:'write',enabled:true});
 assert.equal(await call('application-update',{applicationId:'c'}),'success');
 assert.equal((await manage('server_auto_approve',{id:f.server.id,trust_server:true})).isError,false);
 assert.equal(await call('application-update',{applicationId:'d'}),'approval_required','management auto-approve is not review');
});

test('a disabled tool has no review even when it is enabled again by SQL',async t=>{
 const f=await fixture(t),{call}=await f.agent('sql');
 const update=f.toolNamed('application-update');
 await setPolicy(f,{write_policy:'deletes_only',reviewed_tools:[{id:update.id,fingerprint:update.fingerprint}]});
 assert.equal(await call('application-update',{applicationId:'a'}),'success');
 f.hub.db.prepare('UPDATE tool SET enabled=0 WHERE id=?').run(update.id);
 f.hub.db.prepare('UPDATE tool SET enabled=1 WHERE id=?').run(update.id);
 assert.equal(await call('application-update',{applicationId:'b'}),'approval_required');
});

test('management cannot set deletes only or allow, and Enable tools from management carries no policy',async t=>{
 const f=await fixture(t);
 const manage=await f.manager(['read','write']);
 assert.equal((await manage('server_update',{id:f.server.id,write_policy:'deletes_only'})).isError,true,'deletes only by management');
 assert.equal((await manage('server_update',{id:f.server.id,write_policy:'allow'})).isError,true,'allow by management');
 assert.equal((await manage('server_auto_approve',{id:f.server.id,trust_server:true,write_policy:'deletes_only'})).isError,true,'a policy in auto-approve');
 assert.equal((await f.policy()).write_policy,'approve');
});

test('Enable tools with deletes only by the owner turns the stored chat switch off',async t=>{
 const f=await fixture(t);
 await f.ok('PATCH',`/api/v1/upstreams/${f.server.id}`,{chat_confirm:true});
 assert.equal((await f.policy()).chat_confirm,true);
 await f.ok('POST',`/api/v1/upstreams/${f.server.id}/auto-approve-tools`,{trust_server:true,write_policy:'deletes_only'});
 const after=await f.policy();
 assert.equal(after.write_policy,'deletes_only');
 assert.equal(after.chat_confirm,false);
});

test('a chat answer never decides a delete under deletes only, even with the stored switch left on',async t=>{
 const f=await fixture(t);
 const {token}=await f.ok('POST','/api/v1/clients',{name:'chatty',kind:'claude',profile_id:f.hub.db.prepare('SELECT id FROM profile WHERE is_default=1').pluck().get()});
 const raw=async(name:string,args:Record<string,unknown>,extra:{state?:string;answer?:unknown}={})=>{
  const version='2026-07-28',tool=f.toolNamed(name).gateway_name;
  const res=await fetch(f.base+'/mcp',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json',accept:'application/json, text/event-stream','mcp-protocol-version':version,'mcp-method':'tools/call','mcp-name':tool},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:tool,arguments:args,_meta:{'io.modelcontextprotocol/protocolVersion':version,'io.modelcontextprotocol/clientInfo':{name:'t',version:'1'},'io.modelcontextprotocol/clientCapabilities':{elicitation:{form:{}}}},...(extra.state===undefined?{}:{requestState:extra.state}),...(extra.answer===undefined?{}:{inputResponses:{confirm:extra.answer}})}})});
  const text=await res.text(),body=JSON.parse(text.startsWith('{')?text:text.split('\n').find(line=>line.startsWith('data:'))!.slice(5));
  if(body.error)return {code:String(body.error.data?.code??body.error.message)};
  return body.result.resultType==='input_required'?{code:'ask',state:body.result.requestState as string}:{code:'success'};
 };
 // Control: under approve with the switch on, the delete asks in the client's dialog.
 await f.ok('PATCH',`/api/v1/upstreams/${f.server.id}`,{chat_confirm:true});
 const asked=await raw('application-delete',{applicationId:'a'});
 assert.equal(asked.code,'ask','control: the dialog is offered under approve');
 // Under deletes only the switch is off; an old release's leftover switch must not offer or accept a dialog.
 await setPolicy(f,{write_policy:'deletes_only'});
 f.hub.setSetting('chat_confirm:'+f.server.id,'true');
 const blocked=await raw('application-delete',{applicationId:'b'});
 assert.equal(blocked.code,'approval_required','no dialog is offered under deletes only');
 const accepted=await raw('application-delete',{applicationId:'b'},{state:'forged',answer:{action:'accept',content:{}}});
 assert.notEqual(accepted.code,'success','an accept does not run the delete');
 assert.equal(f.hub.db.prepare("SELECT count(*) FROM audit_event WHERE action='tool.call' AND outcome='success'").pluck().get(),0,'no delete ran');
});

test('an endpoint change, a same-value policy write and a restore leave no mode; restore and import clear reviews',async t=>{
 const f=await fixture(t);
 const update=f.toolNamed('application-update');
 await setPolicy(f,{write_policy:'deletes_only',reviewed_tools:[{id:update.id,fingerprint:update.fingerprint}]});
 assert.equal(f.hub.setting('writes_direct:'+f.server.id),'true');
 // An older release writes the same value: the mode and the reviews of that server are cleared.
 f.hub.db.prepare("UPDATE upstream SET write_policy='approve' WHERE id=?").run(f.server.id);
 assert.notEqual(f.hub.setting('writes_direct:'+f.server.id),'true','same-value policy write');
 // Restore: a backup taken with the mode and a review restores without them.
 await setPolicy(f,{write_policy:'deletes_only',reviewed_tools:[{id:update.id,fingerprint:update.fingerprint}]});
 const backup=await createEncryptedBackup(f.hub);
 const target=join(f.dir,'restored');
 await restoreBackup(join(f.dir,'backups',backup.name),f.key,target,{invalidateClients:true});
 const restored=new Database(join(target,'hub.sqlite'));
 try{
  assert.equal(restored.prepare("SELECT count(*) FROM settings WHERE substr(key,1,14) IN ('writes_direct:','reviewed_tool:') AND value='true'").pluck().get(),0,'restore');
 }finally{restored.close();}
 // Import: a stale mode and review for the same IDs are cleared by the import.
 const exported=exportConfig(f.hub) as any;
 f.hub.db.prepare('DELETE FROM upstream WHERE id=?').run(f.server.id);
 f.hub.setSetting('writes_direct:'+f.server.id,'true');f.hub.setSetting('reviewed_tool:'+update.id,update.fingerprint);
 importConfig(f.hub,{...exported,profiles:[],connections:[],grants:[],skills:[]});
 assert.equal(f.hub.db.prepare("SELECT count(*) FROM settings WHERE substr(key,1,14) IN ('writes_direct:','reviewed_tool:')").pluck().get(),0,'import');
});

test('an owner raise keeps the grant and the call waits; lowering and a delegated raise never widen access',async t=>{
 const f=await fixture(t),{call}=await f.agent('grants');
 const update=f.toolNamed('application-update'),remove=f.toolNamed('application-delete');
 const grant=(tool:any)=>f.hub.db.prepare('SELECT action_class FROM profile_grant WHERE tool_id=?').pluck().get(tool.id);
 assert.equal(grant(update),'write');
 // The owner marks the write as delete: the grant follows the class, so the call waits for approval instead of being refused.
 await f.ok('POST',`/api/v1/tools/${update.id}/approve`,{risk:'delete',enabled:true});
 assert.equal(grant(update),'delete');
 assert.equal(await call('application-update',{applicationId:'a'}),'approval_required','a raised tool waits, it is not refused');
 // The owner lowers it again: nothing moves, so the higher grant no longer matches and the call is refused.
 await f.ok('POST',`/api/v1/tools/${update.id}/approve`,{risk:'write',enabled:true});
 assert.equal(grant(update),'delete','a lowering moves no grant');
 assert.equal(await call('application-update',{applicationId:'b'}),'tool_unavailable');
 // A grant of write, and a delegated raise to delete: the grant stays write, so the call is refused, not widened.
 f.hub.db.prepare("UPDATE profile_grant SET action_class='write' WHERE tool_id=?").run(update.id);
 const manage=await f.manager(['read','write']);
 assert.equal((await manage('tool_approve',{id:update.id,risk:'delete',enabled:true})).isError,false);
 assert.equal(grant(update),'write','a delegated raise moves no grant');
 assert.equal(await call('application-update',{applicationId:'c'}),'tool_unavailable');
 // Owner auto-approve raises a write that the name classes as delete: the grant moves with the class.
 await f.ok('POST',`/api/v1/tools/${remove.id}/approve`,{risk:'write',enabled:true});
 f.hub.db.prepare("UPDATE profile_grant SET action_class='write' WHERE tool_id=?").run(remove.id);
 await f.ok('POST',`/api/v1/upstreams/${f.server.id}/auto-approve-tools`,{trust_server:true});
 assert.equal(f.toolNamed('application-delete').risk,'delete');
 assert.equal(grant(remove),'delete','auto-approve raise moves the grant');
});

test('only a write raised to delete moves its grant; a raise from read moves none',async t=>{
 const f=await fixture(t),{call}=await f.agent('raise-read');
 const one=f.toolNamed('application-one');
 const grant=(tool:any)=>f.hub.db.prepare('SELECT action_class FROM profile_grant WHERE tool_id=?').pluck().get(tool.id);
 assert.equal(grant(one),'read');
 await f.ok('POST',`/api/v1/tools/${one.id}/approve`,{risk:'write',enabled:true});
 assert.equal(grant(one),'read','a read raised to write keeps its grant');
 assert.equal(await call('application-one',{applicationId:'a'}),'tool_unavailable','the raised read no longer matches its grant');
});

test('owner bulk enable marks nothing: under deletes only the enabled writes ask until listed or marked',async t=>{
 const f=await fixture(t),{call}=await f.agent('bulk');
 const update=f.toolNamed('application-update');
 // The fixture enabled the server as the owner: no tool is marked reviewed.
 assert.deepEqual(f.marks(),[]);
 await setPolicy(f,{write_policy:'deletes_only'});
 assert.equal(await call('application-update',{applicationId:'a'}),'approval_required','the enabled write asks');
 // A later bulk enable under deletes only does not mark it either.
 await f.ok('POST',`/api/v1/upstreams/${f.server.id}/auto-approve-tools`,{trust_server:true});
 assert.deepEqual(f.marks(),[]);
 assert.equal(await call('application-update',{applicationId:'b'}),'approval_required');
 await f.ok('POST',`/api/v1/tools/${update.id}/approve`,{risk:'write',enabled:true});
 assert.equal(await call('application-update',{applicationId:'c'}),'success','the owner marks it');
});
