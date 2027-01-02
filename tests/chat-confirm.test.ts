import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {randomBytes,randomUUID} from 'node:crypto';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Server,createMcpHandler} from '@modelcontextprotocol/server';
import {toNodeHandler} from '@modelcontextprotocol/node';
import {Client,StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {createApp} from '../src/app.js';
import {loadConfig} from '../src/config.js';
import {Hub,hashToken} from '../src/core.js';
import {ChatQuestions,managementBucketFull,questionLifetime,questionsPerClient,questionsTotal,questionText,tokenOrigin,type Question} from '../src/gateway/chat-confirm.js';
import {forgetConnectionApprovals} from '../src/gateway/pending.js';
import Database from 'better-sqlite3';
import {createEncryptedBackup,restoreBackup,exportConfig,importConfig} from '../src/backup.js';

const sessionToken='owner-session-token',csrf='owner-csrf-token';

async function fixture(t:any){
 let calls=0;
 const handler=createMcpHandler(()=>{
  const server=new Server({name:'fake',version:'1'},{capabilities:{tools:{}}});
  const schema={type:'object' as const,properties:{id:{type:'string'},password:{type:'string'}},required:['id'],additionalProperties:false};
  server.setRequestHandler('tools/list',()=>({tools:[{name:'thing-delete',inputSchema:schema},{name:'other-delete',inputSchema:schema},{name:'thing-update',inputSchema:schema}]}));
  server.setRequestHandler('tools/call',()=>{calls++;return {content:[{type:'text',text:'done'}]};});return server;
 });
 // Holds the next upstream request until release(), to stop a call between its accept and its dispatch.
 let gate:{reached:()=>void;released:Promise<void>}|undefined;
 const hold=()=>{let release!:()=>void,reached!:()=>void;const released=new Promise<void>(r=>release=r),arrived=new Promise<void>(r=>reached=r);gate={reached,released};return {arrived,release};};
 const node=toNodeHandler(handler),upstream=createServer(async(req,res)=>{const held=gate;gate=undefined;if(held){held.reached();await held.released;}await node(req,res);});
 await new Promise<void>(resolve=>upstream.listen(0,'127.0.0.1',resolve));
 const probe=createServer();await new Promise<void>(resolve=>probe.listen(0,'127.0.0.1',resolve));const port=(probe.address() as any).port;await new Promise<void>(resolve=>probe.close(()=>resolve()));
 const dir=await mkdtemp(join(tmpdir(),'wheremymcp-chat-')),config=loadConfig({HUB_DATA_DIR:dir,HUB_PORT:String(port)}),key=randomBytes(32);
 await writeFile(config.masterKeyFile,key,{mode:0o600});
 let hub=new Hub(join(dir,'hub.sqlite'),key,config),app=await createApp(hub);await app.listen({host:'127.0.0.1',port});
 const sdks:Client[]=[];
 t.after(async()=>{await Promise.all(sdks.map(c=>c.close().catch(()=>{})));await app.close();hub.close();await handler.close();upstream.closeAllConnections();await new Promise<void>(resolve=>upstream.close(()=>resolve()));await rm(dir,{recursive:true,force:true});});
 hub.db.prepare('INSERT INTO session VALUES(?,?,?,?,?,?,?)').run(randomUUID(),hashToken(sessionToken),hashToken(csrf),csrf,Date.now(),Date.now(),Date.now()+3600_000);
 const send=(method:'GET'|'POST'|'PATCH',url:string,payload?:unknown,headers:Record<string,string>={cookie:'hub_session='+sessionToken,'x-csrf-token':csrf})=>app.inject({method,url,headers:{host:new URL(config.origin).host,...headers},...(payload===undefined?{}:{payload:payload as object})});
 const ok=async(method:'GET'|'POST'|'PATCH',url:string,payload?:unknown)=>{const res=await send(method,url,payload);assert.ok(res.statusCode<300,res.body);return res.json();};
 const url=`http://127.0.0.1:${(upstream.address() as any).port}/mcp`;
 const {upstream:server}=await ok('POST','/api/v1/upstreams',{name:'demo',url,allowed_private_ips:['127.0.0.1']});
 await ok('POST',`/api/v1/upstreams/${server.id}/auto-approve-tools`,{trust_server:true});
 const tools=(await ok('GET','/api/v1/tools')).tools as any[],[remove,other,update]=['thing-delete','other-delete','thing-update'].map(name=>tools.find(tool=>tool.name===name));
 const profile=(hub.db.prepare('SELECT id FROM profile WHERE is_default=1').get() as any).id;
 for(const tool of [remove,other,update])hub.db.prepare('INSERT INTO profile_grant VALUES(?,?,NULL,?)').run(profile,tool.id,tool.risk);
 const chat=(on:boolean)=>ok('PATCH',`/api/v1/upstreams/${server.id}`,{chat_confirm:on});
 const isOn=async()=>(await ok('GET','/api/v1/upstreams')).upstreams.find((u:any)=>u.id===server.id).chat_confirm as boolean;
 const as=(token:string)=>{
  // One raw request of protocol 2026-07-28, so that a test controls every field a client could forge.
  const call=async(args:Record<string,unknown>,extra:{tool?:any;state?:string;answer?:unknown;capabilities?:unknown}={})=>{
   const name=(extra.tool??remove).gateway_name,version='2026-07-28';
   const res=await fetch(config.origin+'/mcp',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json',accept:'application/json, text/event-stream','mcp-protocol-version':version,'mcp-method':'tools/call','mcp-name':name},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args,_meta:{'io.modelcontextprotocol/protocolVersion':version,'io.modelcontextprotocol/clientInfo':{name:'t',version:'1'},'io.modelcontextprotocol/clientCapabilities':extra.capabilities??{elicitation:{form:{}}}},...(extra.state===undefined?{}:{requestState:extra.state}),...(extra.answer===undefined?{}:{inputResponses:{confirm:extra.answer}})}})});
   const text=await res.text(),body=JSON.parse(text.startsWith('{')?text:text.split('\n').find(line=>line.startsWith('data:'))!.slice(5));
   if(body.error)return {code:String(body.error.data?.code??body.error.message)};
   return body.result.resultType==='input_required'?{code:'ask',state:body.result.requestState as string,message:body.result.inputRequests.confirm.params.message as string}:{code:'success'};
  };
  return call;
 };
 const agent=async(name:string)=>{
  const {client,token}=await ok('POST','/api/v1/clients',{name,kind:'claude',profile_id:profile});
  return {id:client.id as string,token:token as string,call:as(token)};
 };
 const waiting=async()=>(await ok('GET','/api/v1/approvals/pending')).requests as any[];
 const restart=async()=>{await app.close();hub.close();hub=new Hub(join(dir,'hub.sqlite'),key,config);app=await createApp(hub);await app.listen({host:'127.0.0.1',port});};
 const audits=(action:string)=>(hub.db.prepare('SELECT detail FROM audit_event WHERE action=? ORDER BY ts').all(action) as {detail:string}[]).map(row=>JSON.parse(row.detail).code as string);
 return {get hub(){return hub;},config,sdks,server,url,remove,other,update,chat,isOn,agent,as,send,ok,waiting,restart,audits,hold,calls:()=>calls};
}
const accept={action:'accept',content:{}},decline={action:'decline'},cancel={action:'cancel'};
const args={id:'x'};

// Gated management operations wait for the owner: approve the newest waiting request, then repeat the same call.
async function approveWaiting(f:any,call:()=>Promise<any>){const first=await call();if(!first.isError||!/must approve this exact operation/.test(first.content?.[0]?.text??''))return first;const waiting=(await f.send('GET','/api/v1/approvals/pending')).json().management.filter((entry:any)=>entry.status==='waiting').at(-1);assert.equal((await f.send('POST',`/api/v1/management/approvals/${waiting.id}/approve`)).statusCode,200);return call();}

test('off by default: delete calls behave as before, whatever the client sends',async t=>{
 const f=await fixture(t),a=await f.agent('one');
 assert.equal(await f.isOn(),false);
 assert.equal((await a.call(args)).code,'approval_required');
 assert.equal((await a.call(args,{state:'x.y',answer:accept})).code,'approval_required');
 const [request]=await f.waiting();await f.ok('POST',`/api/v1/approvals/pending/${request.id}/approve`,{});
 assert.equal((await a.call(args)).code,'success');assert.equal(f.calls(),1);
 assert.deepEqual(f.audits('approval.use'),['approved_in_dashboard']);assert.deepEqual(f.audits('approval.ask'),[]);
});

test('an accept runs the exact call once; wrong, forged or repeated answers never run',async t=>{
 const f=await fixture(t),a=await f.agent('one'),b=await f.agent('two');await f.chat(true);
 const asked=await a.call(args);assert.equal(asked.code,'ask');assert.equal(asked.message,'Delete: thing-delete\non "demo" {"id":"x"}');
 assert.equal((await f.waiting()).length,1,'it also waits on the Approvals page');
 // A repeat without an answer asks again and runs nothing.
 const again=await a.call(args);assert.equal(again.code,'ask');
 assert.equal((await a.call(args,{state:asked.state,answer:accept})).code,'approval_required','a newer question replaced the older one');
 assert.equal((await a.call(args,{answer:accept})).code,'approval_required','no requestState');
 assert.equal((await a.call(args,{state:'forged.state',answer:accept})).code,'approval_required');
 const [nonce,mac]=again.state!.split('.');
 assert.equal((await a.call(args,{state:`${nonce}.${mac!.startsWith('A')?'B':'A'}${mac!.slice(1)}`,answer:accept})).code,'approval_required','changed signature');
 assert.equal((await b.call(args,{state:again.state,answer:accept})).code,'approval_required','another client');
 for(const [given,extra] of [[{id:'y'},{}],[args,{tool:f.other}]] as const){
  const q=await a.call(args);assert.equal((await a.call(given,{...extra,state:q.state,answer:accept})).code,'approval_required');
  assert.equal((await a.call(args,{state:q.state,answer:accept})).code,'approval_required','a wrong use spends the question');
 }
 assert.equal(f.calls(),0);
 const q=await a.call(args);
 const results=await Promise.all(Array.from({length:6},()=>a.call(args,{state:q.state,answer:accept})));
 assert.equal(results.filter(r=>r.code==='success').length,1,JSON.stringify(results));assert.equal(f.calls(),1);
 assert.equal((await a.call(args,{state:q.state,answer:accept})).code,'approval_required','second use');assert.equal(f.calls(),1);
 assert.deepEqual(f.audits('approval.use'),['approved_in_chat']);
});

test('decline counts as reject; cancel leaves the call on the Approvals page and does not ask again',async t=>{
 const f=await fixture(t),a=await f.agent('one');await f.chat(true);
 const q=await a.call(args);assert.equal((await a.call(args,{state:q.state,answer:decline})).code,'approval_rejected');
 assert.equal((await a.call(args)).code,'approval_rejected');assert.equal((await f.waiting()).length,0);
 assert.deepEqual(f.audits('approval.reject'),['declined_in_chat']);
 const next={id:'y'},c=await a.call(next);assert.equal((await a.call(next,{state:c.state,answer:cancel})).code,'approval_required');
 assert.equal((await a.call(next)).code,'approval_required','not asked again');
 const [request,...rest]=await f.waiting();assert.equal(rest.length,0);assert.equal(f.calls(),0);
 await f.ok('POST',`/api/v1/approvals/pending/${request.id}/approve`,{});
 assert.equal((await a.call(next)).code,'success');assert.equal(f.calls(),1);
});

test('a dashboard decision while the dialog is open: one run at most, and a reject wins',async t=>{
 const f=await fixture(t),a=await f.agent('one');await f.chat(true);
 const q=await a.call(args),[request]=await f.waiting();await f.ok('POST',`/api/v1/approvals/pending/${request.id}/approve`,{});
 assert.equal((await a.call(args,{state:q.state,answer:accept})).code,'success');assert.equal(f.calls(),1);
 assert.equal((await a.call(args)).code,'ask','the dashboard approval was used up with it');assert.equal(f.calls(),1);
 const next={id:'y'},r=await a.call(next),waiting=(await f.waiting()).find(w=>w.arguments.includes('"y"'));
 await f.ok('POST',`/api/v1/approvals/pending/${waiting.id}/reject`,{});
 assert.equal((await a.call(next,{state:r.state,answer:accept})).code,'approval_rejected');assert.equal(f.calls(),1);
});

test('a dashboard approval used by a parallel identical call cancels the accepted one',async t=>{
 const f=await fixture(t),a=await f.agent('one');await f.chat(true);
 const q=await a.call(args),[request]=await f.waiting();await f.ok('POST',`/api/v1/approvals/pending/${request.id}/approve`,{});
 const held=f.hold(),first=a.call(args,{state:q.state,answer:accept});await held.arrived;
 assert.equal((await a.call(args)).code,'success');held.release();
 assert.equal((await first).code,'approval_required');assert.equal(f.calls(),1);
 assert.deepEqual(f.audits('approval.use'),['approved_in_dashboard']);
});

test('a token issued or rotated by a management client is never asked until the owner rotates it',async t=>{
 const f=await fixture(t);await f.chat(true);
 const profile=(f.hub.db.prepare('SELECT id FROM profile WHERE is_default=1').get() as any).id;
 const {client,token}=await f.ok('POST','/api/v1/clients',{name:'manager',kind:'claude',profile_id:profile});
 f.hub.db.prepare('UPDATE client SET management_scopes=? WHERE id=?').run('["read","write"]',client.id);
 const manager=new Client({name:'m',version:'1'},{versionNegotiation:{mode:'auto'}});f.sdks.push(manager);
 await manager.connect(new StreamableHTTPClientTransport(new URL(f.config.origin+'/mcp'),{requestInit:{headers:{authorization:'Bearer '+token}}}));
 const names=(await manager.listTools()).tools.map(tool=>tool.name);
 const manage=async(operation:string,input:Record<string,unknown>)=>{const result=await approveWaiting(f,()=>manager.callTool({name:names.find(name=>name.endsWith(operation))!,arguments:input})) as any;assert.ok(!result.isError,JSON.stringify(result));return JSON.parse(result.content[0].text);};
 const issued=await manage('client_create',{name:'made',kind:'claude',profile_id:profile});
 const owned=await f.agent('owned'),rotated=await manage('client_rotate',{id:owned.id});
 const made=f.as(issued.token),taken=f.as(rotated.token);
 for(const call of [made,taken]){
  assert.equal((await call(args)).code,'approval_required');
  assert.equal((await call(args,{state:'x.y',answer:accept})).code,'approval_required');
 }
 assert.deepEqual(f.audits('approval.ask'),[]);assert.equal(f.calls(),0);
 // A token without a mark, as issued before the mark existed, is not asked about either, until the owner rotates it.
 const older=await f.agent('older');f.hub.db.prepare('DELETE FROM settings WHERE key=?').run('owner_token:'+older.id);
 assert.equal((await older.call(args)).code,'approval_required');
 for(const id of [issued.client.id,older.id]){const fresh=await f.ok('POST',`/api/v1/clients/${id}/rotate`,{});assert.equal((await f.as(fresh.token)({id:'y'})).code,'ask');}
});

test('a management client renaming a server turns its switch off',async t=>{
 const f=await fixture(t);await f.chat(true);
 const profile=(f.hub.db.prepare('SELECT id FROM profile WHERE is_default=1').get() as any).id;
 const {client,token}=await f.ok('POST','/api/v1/clients',{name:'manager',kind:'claude',profile_id:profile});
 f.hub.db.prepare('UPDATE client SET management_scopes=? WHERE id=?').run('["read","write"]',client.id);
 const manager=new Client({name:'m',version:'1'},{versionNegotiation:{mode:'auto'}});f.sdks.push(manager);
 await manager.connect(new StreamableHTTPClientTransport(new URL(f.config.origin+'/mcp'),{requestInit:{headers:{authorization:'Bearer '+token}}}));
 const update=(await manager.listTools()).tools.find(tool=>tool.name.endsWith('server_update'))!.name;
 const rename=async(name:string)=>assert.ok(!(await manager.callTool({name:update,arguments:{id:f.server.id,name}})).isError);
 await rename('demo');assert.equal(await f.isOn(),true,'the same name');
 await rename('sandbox');assert.equal(await f.isOn(),false);
});

test('expiry, restart, emergency stop and a changed tool end a question',async t=>{
 const f=await fixture(t),a=await f.agent('one');await f.chat(true);
 const answer=(q:{state?:string})=>a.call(args,{state:q.state,answer:accept});
 let q=await a.call(args);await f.restart();assert.equal((await answer(q)).code,'approval_required');
 assert.equal(await f.isOn(),true,'the switch survives a restart, the question does not');
 q=await a.call(args);await f.ok('POST','/api/v1/emergency-stop',{enabled:true});await f.ok('POST','/api/v1/emergency-stop',{enabled:false});
 assert.equal((await answer(q)).code,'approval_required');
 q=await a.call(args);await f.ok('POST',`/api/v1/tools/${f.remove.id}/approve`,{risk:'delete',enabled:false});
 assert.equal((await answer(q)).code,'tool_unavailable');await f.ok('POST',`/api/v1/tools/${f.remove.id}/approve`,{risk:'delete',enabled:true});
 q=await a.call(args);const now=Date.now.bind(Date);t.mock.method(Date,'now',()=>now()+questionLifetime+1000);
 assert.equal((await answer(q)).code,'approval_required');assert.equal(f.calls(),0);
});

test('a server that runs its tools directly never asks in chat, even with the switch on',async t=>{
 const f=await fixture(t),a=await f.agent('one');await f.chat(true);
 await f.ok('PATCH',`/api/v1/upstreams/${f.server.id}`,{write_policy:'allow'});
 assert.equal((await a.call(args,{state:'x.y',answer:accept})).code,'success');assert.equal(f.calls(),1);
 assert.deepEqual(f.audits('approval.ask'),[]);assert.equal((await f.waiting()).length,0);
});

test('clients without form elicitation, writes, management clients and unreadable calls use the Approvals page',async t=>{
 const f=await fixture(t),a=await f.agent('one');await f.chat(true);
 assert.equal((await a.call(args,{capabilities:{}})).code,'approval_required');
 assert.equal((await a.call(args,{capabilities:{elicitation:{url:{}}}})).code,'approval_required');
 assert.equal((await a.call(args,{tool:f.update})).code,'approval_required','only delete tools');
 assert.equal((await a.call({id:'x',password:'hunter2hunter2'})).code,'approval_required','hidden value');
 assert.equal((await a.call({id:'x'.repeat(120)})).code,'approval_required','too long for a dialog');
 assert.equal((await f.waiting()).length,4);
 const managed=await f.agent('manager');f.hub.db.prepare('UPDATE client SET management_scopes=? WHERE id=?').run('["read"]',managed.id);
 assert.equal((await managed.call(args)).code,'approval_required');
 // A client of an older protocol cannot be asked by a stateless gateway.
 const old=new Client({name:'old',version:'1'},{capabilities:{elicitation:{}}});f.sdks.push(old);
 await old.connect(new StreamableHTTPClientTransport(new URL(f.config.origin+'/mcp'),{requestInit:{headers:{authorization:'Bearer '+a.token}}}));
 await assert.rejects(old.callTool({name:f.remove.gateway_name,arguments:{id:'old'}}),/approve this exact call/);
 assert.equal(f.calls(),0);assert.deepEqual(f.audits('approval.ask'),[]);
});

test('the SDK client completes the round trip',async t=>{
 const f=await fixture(t),a=await f.agent('one');await f.chat(true);
 const sdk=new Client({name:'new',version:'1'},{capabilities:{elicitation:{form:{}}},versionNegotiation:{mode:'auto'}});f.sdks.push(sdk);
 sdk.setRequestHandler('elicitation/create',()=>({action:'accept' as const,content:{}}));
 await sdk.connect(new StreamableHTTPClientTransport(new URL(f.config.origin+'/mcp'),{requestInit:{headers:{authorization:'Bearer '+a.token}}}));
 await sdk.callTool({name:f.remove.gateway_name,arguments:args});assert.equal(f.calls(),1);
});

test('only the owner sets the switch, and a rebind, a new secret or a sign-in turns it off',async t=>{
 const f=await fixture(t),path=`/api/v1/upstreams/${f.server.id}`;
 assert.equal((await f.send('PATCH',path,{chat_confirm:true},{cookie:'hub_session='+sessionToken})).statusCode,403,'no CSRF token');
 assert.equal((await f.send('PATCH',path,{chat_confirm:'yes'})).statusCode,400);
 const {client,token}=await f.ok('POST','/api/v1/clients',{name:'manager',kind:'claude',profile_id:(f.hub.db.prepare('SELECT id FROM profile WHERE is_default=1').get() as any).id});
 f.hub.db.prepare('UPDATE client SET management_scopes=? WHERE id=?').run('["read","write","delete"]',client.id);
 const manager=new Client({name:'m',version:'1'},{versionNegotiation:{mode:'auto'}});f.sdks.push(manager);
 await manager.connect(new StreamableHTTPClientTransport(new URL(f.config.origin+'/mcp'),{requestInit:{headers:{authorization:'Bearer '+token}}}));
 const refused=await manager.callTool({name:'server_update',arguments:{id:f.server.id,chat_confirm:true}}).then(r=>!!r.isError,()=>true);
 assert.equal(refused,true);assert.equal(await f.isOn(),false);
 await f.chat(true);assert.equal(await f.isOn(),true);
 await f.ok('PATCH',path,{name:'renamed'});assert.equal(await f.isOn(),true);
 await f.ok('PATCH',path,{url:f.url+'2',chat_confirm:true});assert.equal(await f.isOn(),false,'a new URL');
 await f.chat(true);await f.ok('PATCH',path,{allowed_private_ips:['127.0.0.1','10.0.0.5']});assert.equal(await f.isOn(),false,'private addresses');
 const connection=randomUUID();f.hub.db.prepare("INSERT INTO connection(id,provider,alias,status,created_at) VALUES(?,'api_key','acct','connected',0)").run(connection);
 await f.chat(true);await f.ok('PATCH',path,{connection_id:connection});assert.equal(await f.isOn(),false,'another account');
 // Replacing a secret and signing in again both go through this.
 await f.chat(true);forgetConnectionApprovals(f.hub,connection);assert.equal(await f.isOn(),false);
 assert.deepEqual(f.audits('upstream.chat_confirm').filter(v=>v==='on').length,4);
});

test('open questions are single use, signed and capped',t=>{
 const store=new ChatQuestions(),q=(clientId:string,key:string):Question=>({key,clientId,toolId:'t',argumentsHash:'h',stamp:'s',expiresAt:Date.now()+1000});
 const state=store.issue(q('a','1'))!;assert.equal(new ChatQuestions().take(state),undefined);
 assert.equal(store.take(state)?.key,'1');assert.equal(store.take(state),undefined);
 for(let i=0;i<questionsPerClient;i++)assert.ok(store.issue(q('a','a'+i)));
 assert.equal(store.issue(q('a','more')),undefined);assert.ok(store.issue(q('a','a0')),'the same call replaces its question');
 for(let c=1;c<questionsTotal/questionsPerClient;c++)for(let i=0;i<questionsPerClient;i++)assert.ok(store.issue(q('c'+c,c+'-'+i)));
 assert.equal(store.issue(q('z','z')),undefined,'total cap');
 assert.match(questionText('a\u202Eb','t','{}')!,/a\\u\{202E\}b/);assert.ok(!questionText('a\nb','t','{}')!.includes('a\nb'));
 // `on "s" {"id":"` is 14 columns, the closing quote and brace 2.
 const long=questionText('s','t',JSON.stringify({id:'x'.repeat(48)}))!.split('\n');assert.equal(long[0],'Delete: t');assert.equal(long.length,3);assert.ok(long.every(row=>row.length<=32));
 for(const id of ['x'.repeat(49),'\u754C'.repeat(32),'a\n'.repeat(24)])assert.equal(questionText('s','t',JSON.stringify({id})),undefined);
 assert.equal(questionText('s','t'.repeat(30),JSON.stringify({id:'x'.repeat(20)})),undefined,'a long tool name leaves less room');
});

test('restore drops the owner acceptances of a token, and the owner marks they set',async t=>{
 const f=await fixture(t),older=await withoutMark(f,'older'),owned=await f.agent('owned');await f.chat(true);
 await f.ok('POST',acceptPath(older.id),{token_version:(await offered(f)).find(c=>c.id===older.id)!.token_version});
 assert.equal(marked(f,older.id),true);
 const backup=await createEncryptedBackup(f.hub),target=join(f.config.dataDir,'restored-accept');
 await restoreBackup(join(f.config.dataDir,'backups',backup.name),f.hub.key,target);
 const restored=new Database(join(target,'hub.sqlite'),{readonly:true});
 assert.equal(restored.prepare("SELECT count(*) FROM settings WHERE key LIKE 'owner_token_accepted:%' OR key=?").pluck().get('owner_token:'+older.id),0);
 assert.equal(restored.prepare('SELECT count(*) FROM settings WHERE key=?').pluck().get('owner_token:'+owned.id),1,'owner-issued marks stay');
 restored.close();
 assert.equal(marked(f,older.id),true,'the running gateway is not touched');
});

test('restore and import come back with the switch off',async t=>{
 const f=await fixture(t);await f.chat(true);
 const exported=exportConfig(f.hub);
 const backup=await createEncryptedBackup(f.hub),target=join(f.config.dataDir,'restored');
 await restoreBackup(join(f.config.dataDir,'backups',backup.name),f.hub.key,target);
 const restored=new Database(join(target,'hub.sqlite'),{readonly:true});
 assert.equal(restored.prepare("SELECT count(*) FROM settings WHERE key LIKE 'chat_confirm:%'").pluck().get(),0);restored.close();
 assert.equal(await f.isOn(),true,'the running gateway is not touched');
 const dir=await mkdtemp(join(tmpdir(),'wheremymcp-import-')),other=new Hub(join(dir,'hub.sqlite'),randomBytes(32),loadConfig({HUB_DATA_DIR:dir}));
 t.after(async()=>{other.close();await rm(dir,{recursive:true,force:true});});
 other.setSetting('chat_confirm:'+f.server.id,'true');importConfig(other,exported);
 assert.equal(other.setting('chat_confirm:'+f.server.id),undefined);
});

const acceptPath=(id:string)=>`/api/v1/clients/${id}/chat-confirm/accept`,undoPath=(id:string)=>`/api/v1/clients/${id}/chat-confirm/undo`;
const offered=async(f:any)=>(await f.ok('GET',`/api/v1/upstreams/${f.server.id}/chat-confirm-clients`)).clients as {id:string;name:string;token_version:string;accepted:boolean}[];
const profileId=(f:any)=>(f.hub.db.prepare('SELECT id FROM profile WHERE is_default=1').get() as any).id as string;
// A management client with read and write scopes, and a function that runs its management tools.
async function manager(f:any){
 const {client,token}=await f.ok('POST','/api/v1/clients',{name:'manager',kind:'claude',profile_id:profileId(f)});
 f.hub.db.prepare('UPDATE client SET management_scopes=? WHERE id=?').run('["read","write"]',client.id);
 const sdk=new Client({name:'m',version:'1'},{versionNegotiation:{mode:'auto'}});f.sdks.push(sdk);
 await sdk.connect(new StreamableHTTPClientTransport(new URL(f.config.origin+'/mcp'),{requestInit:{headers:{authorization:'Bearer '+token}}}));
 const names=(await sdk.listTools()).tools.map(tool=>tool.name);
 const manage=async(operation:string,input:Record<string,unknown>)=>{const result=await approveWaiting(f,()=>sdk.callTool({name:names.find(name=>name.endsWith(operation))!,arguments:input})) as any;assert.ok(!result.isError,JSON.stringify(result));return JSON.parse(result.content[0].text);};
 return {id:client.id as string,token:token as string,manage};
}
const marked=(f:any,id:string)=>f.hub.setting('owner_token:'+id)!==undefined;
const withoutMark=async(f:any,name:string)=>{const agent=await f.agent(name);f.hub.db.prepare('DELETE FROM settings WHERE key=?').run('owner_token:'+agent.id);return agent;};

test('accept and undo refuse a management token, and the list does not open to it',async t=>{
 const f=await fixture(t),boss=await manager(f),older=await withoutMark(f,'older');await f.chat(true);
 const version=(await offered(f)).find(c=>c.id===older.id)!.token_version;
 const bearer={authorization:'Bearer '+boss.token};
 for(const [method,url,payload] of [['POST',acceptPath(older.id),{token_version:version}],['POST',undoPath(older.id),undefined],['GET',`/api/v1/upstreams/${f.server.id}/chat-confirm-clients`,undefined]] as const){
  const res=await f.send(method,url,payload,bearer);assert.ok([401,403].includes(res.statusCode),`${method} ${url} ${res.statusCode}`);
 }
 assert.equal(marked(f,older.id),false,'no mark from a management token');
 await f.ok('POST',acceptPath(older.id),{token_version:version});assert.equal(marked(f,older.id),true);
 assert.equal((await f.send('POST',undoPath(older.id),undefined,bearer)).statusCode>=400,true);
 assert.equal(marked(f,older.id),true,'no undo from a management token');
 assert.equal((await older.call(args)).code,'ask');
});

test('accept refuses management, revoked and expired clients',async t=>{
 const f=await fixture(t),boss=await manager(f),revoked=await withoutMark(f,'revoked'),expired=await withoutMark(f,'expired');
 const refusedWith=async(id:string,version:string,code:number)=>assert.equal((await f.send('POST',acceptPath(id),{token_version:version})).statusCode,code);
 const versionOf=async(id:string)=>(await offered(f)).find(c=>c.id===id)?.token_version??'';
 assert.equal(await versionOf(boss.id),'','a management client is not offered');
 f.hub.db.prepare('DELETE FROM settings WHERE key=?').run('owner_token:'+boss.id);
 await refusedWith(boss.id,'anything',409);assert.equal(marked(f,boss.id),false);
 const revokedVersion=await versionOf(revoked.id);await f.ok('POST',`/api/v1/clients/${revoked.id}/revoke`,{});
 await refusedWith(revoked.id,revokedVersion,409);assert.equal(marked(f,revoked.id),false);
 assert.equal((await fetch(f.config.origin+'/mcp',{method:'POST',headers:{authorization:'Bearer '+revoked.token,'content-type':'application/json',accept:'application/json, text/event-stream'},body:'{}'})).status,401,'a revoked token is refused');
 f.hub.db.prepare('UPDATE client SET expires_at=? WHERE id=?').run(Date.now()-1000,expired.id);
 await refusedWith(expired.id,'anything',409);assert.equal(marked(f,expired.id),false);
 assert.equal((await f.send('POST',acceptPath(revoked.id),{})).statusCode,400,'the version is required');
 assert.equal((await f.send('POST',acceptPath('00000000-0000-4000-8000-000000000000'),{token_version:'x'})).statusCode,404);
});

test('a rotated token: a stale version is refused; a management rotation keeps the owner out until the owner rotates',async t=>{
 const f=await fixture(t),boss=await manager(f),older=await withoutMark(f,'older');await f.chat(true);
 const seen=(await offered(f)).find(c=>c.id===older.id)!.token_version;
 const rotated=await boss.manage('client_rotate',{id:older.id});
 assert.equal((await f.send('POST',acceptPath(older.id),{token_version:seen})).statusCode,409);assert.equal(marked(f,older.id),false,'nothing stored');
 const fresh=(await offered(f)).find(c=>c.id===older.id)!;assert.notEqual(fresh.token_version,seen);assert.equal(fresh.origin,'management');
 const refused=await f.send('POST',acceptPath(older.id),{token_version:fresh.token_version});
 assert.equal(refused.statusCode,409,refused.body);assert.match(refused.json().message,/management client issued/);assert.equal(marked(f,older.id),false);
 // The owner rotates it: the new token is the owner's, so it is marked and no longer listed.
 await f.ok('POST',`/api/v1/clients/${older.id}/rotate`,{});
 assert.equal(marked(f,older.id),true);assert.equal(f.hub.setting('delegated_token:'+older.id),undefined);
 assert.equal((await offered(f)).some(c=>c.id===older.id),false);
 assert.notEqual(rotated.token,older.token);
});

test('a token a management client rotated after the owner accepted it: the mark drops, and the owner cannot accept it again',async t=>{
 const f=await fixture(t),boss=await manager(f),older=await withoutMark(f,'older');await f.chat(true);
 await f.ok('POST',acceptPath(older.id),{token_version:(await offered(f)).find(c=>c.id===older.id)!.token_version});
 const again=await boss.manage('client_rotate',{id:older.id});
 assert.equal(marked(f,older.id),false);
 assert.equal((await f.send('POST',undoPath(older.id),undefined)).statusCode,409,'nothing left to undo');
 assert.equal((await f.as(again.token)(args)).code,'approval_required','no dialog for the new token');
 assert.equal((await offered(f)).find(c=>c.id===older.id)!.origin,'management');
});

test('a token a management client created is refused and shown without an accept',async t=>{
 const f=await fixture(t),boss=await manager(f);await f.chat(true);
 const made=await boss.manage('client_create',{name:'made by boss',kind:'claude',profile_id:profileId(f)});
 const row=(await offered(f)).find(c=>c.id===made.client.id)!;
 assert.equal(row.origin,'management');assert.equal(row.accepted,false);
 assert.equal((await f.send('POST',acceptPath(made.client.id),{token_version:row.token_version})).statusCode,409);
 assert.equal(marked(f,made.client.id),false);
 assert.equal((await f.as(made.token)(args)).code,'approval_required','no dialog for a management-issued token');
});

test('origin of a token from before the marker comes from the latest audit row, or is unknown when none survives',async t=>{
 const f=await fixture(t),boss=await manager(f),viaBoss=await withoutMark(f,'via boss'),noRow=await withoutMark(f,'no row'),mine=await withoutMark(f,'mine');await f.chat(true);
 // Tokens from before the marker: no delegated marker, so only the audit rows decide.
 await boss.manage('client_rotate',{id:viaBoss.id});
 f.hub.db.prepare("DELETE FROM settings WHERE key LIKE 'delegated_token:%'").run();
 f.hub.db.prepare("DELETE FROM audit_event WHERE resource=? AND action LIKE 'client.%'").run(noRow.id);
 const byId=async()=>new Map((await offered(f)).map(c=>[c.id,c]));
 let rows=await byId();
 assert.equal(rows.get(viaBoss.id)!.origin,'management');assert.equal(rows.get(noRow.id)!.origin,'unknown');assert.equal(rows.get(mine.id)!.origin,'owner');
 await f.send('POST',acceptPath(viaBoss.id),{token_version:rows.get(viaBoss.id)!.token_version});assert.equal(marked(f,viaBoss.id),false);
 // An unknown origin is not refused: the owner accepts it on the confirm step, having been told the origin is unknown.
 assert.equal((await f.send('POST',acceptPath(noRow.id),{token_version:rows.get(noRow.id)!.token_version})).statusCode,200);
 assert.equal(marked(f,noRow.id),true);
});

test('an owner row behind a full management audit bucket is unknown, not owner',async t=>{
 const f=await fixture(t),boss=await manager(f),older=await withoutMark(f,'older'),hash=hashToken(older.token);
 // The latest create or rotate row of this client is the owner's: owner while the management bucket has room.
 assert.equal(tokenOrigin(f.hub,older.id,hash,false),'owner');
 assert.equal(tokenOrigin(f.hub,older.id,hash,true),'unknown','a management rotate may have been evicted');
 // A management row that survives still decides, whatever the bucket holds.
 const rotated=await boss.manage('client_rotate',{id:older.id});
 assert.equal(tokenOrigin(f.hub,older.id,hashToken(rotated.token),true),'management');
 // The cap check counts management rows up to the cap, so a small cap stands in for the real one.
 const insert=f.hub.db.prepare('INSERT INTO audit_event(id,ts,principal,action,resource,outcome,detail) VALUES(?,?,?,?,?,?,?)');
 const flood=(count:number)=>{for(let i=0;i<count;i++)insert.run(randomUUID(),Date.now(),'management:flood','tool.call','x','success','');};
 const used=f.hub.db.prepare("SELECT count(*) FROM audit_event WHERE substr(principal,1,11)='management:'").pluck().get() as number,cap=used+3;
 flood(2);assert.equal(managementBucketFull(f.hub,cap),false);
 flood(1);assert.equal(managementBucketFull(f.hub,cap),true);
 // The real cap is far above these rows, so the default check says the bucket has room.
 assert.equal(managementBucketFull(f.hub),false);
 assert.equal(tokenOrigin(f.hub,older.id,hashToken(rotated.token)),'management');
});

test('delegated_token is cleared by an owner rotation; a management token never gets the owner mark',async t=>{
 const f=await fixture(t),boss=await manager(f);
 const made=await boss.manage('client_create',{name:'made',kind:'claude',profile_id:profileId(f)});
 assert.equal(f.hub.setting('delegated_token:'+made.client.id)!==undefined,true);
 assert.equal(marked(f,made.client.id),false);
 await f.ok('POST',`/api/v1/clients/${made.client.id}/rotate`,{});
 assert.equal(f.hub.setting('delegated_token:'+made.client.id),undefined);assert.equal(marked(f,made.client.id),true);
});

test('undo removes the mark, drops the open question, and works only on an accepted token',async t=>{
 const f=await fixture(t),older=await withoutMark(f,'older'),owned=await f.agent('owned');await f.chat(true);
 const version=(await offered(f)).find(c=>c.id===older.id)!.token_version;
 await f.ok('POST',acceptPath(older.id),{token_version:version});
 const question=await older.call(args);assert.equal(question.code,'ask');
 await f.ok('POST',undoPath(older.id),undefined);
 assert.equal(marked(f,older.id),false);
 assert.equal((await older.call(args,{state:question.state,answer:accept})).code,'approval_required','question dropped');
 assert.equal(f.calls(),0);
 assert.equal((await f.send('POST',undoPath(older.id),undefined)).statusCode,409,'undo once');
 assert.equal((await f.send('POST',undoPath(owned.id),undefined)).statusCode,409,'an owner-issued token was not accepted');
 assert.equal(marked(f,owned.id),true,'the owner mark stays');
 assert.equal((await f.send('POST',acceptPath(owned.id),{token_version:(await offered(f)).find(c=>c.id===owned.id)?.token_version??'x'})).statusCode,409,'already marked');
});

test('full flow: an old token gets no dialog, the owner accepts, and the same token gets the dialog',async t=>{
 const f=await fixture(t),older=await withoutMark(f,'older');await f.chat(true);
 const first=await older.call(args);assert.equal(first.code,'approval_required','no dialog without the mark');
 assert.deepEqual(f.audits('approval.ask'),[]);
 const row=(await offered(f)).find(c=>c.id===older.id)!;assert.equal(row.accepted,false);
 assert.equal(JSON.stringify(await offered(f)).includes(older.token),false,'no token in the list');
 await f.ok('POST',acceptPath(older.id),{token_version:row.token_version});
 assert.equal((await offered(f)).find(c=>c.id===older.id)!.accepted,true);
 const asked=await older.call(args);assert.equal(asked.code,'ask');
 assert.equal((await older.call(args,{state:asked.state,answer:accept})).code,'success');assert.equal(f.calls(),1);
 const audit=f.hub.db.prepare("SELECT action,resource,detail FROM audit_event WHERE action LIKE 'client.chat_%'").all() as any[];
 assert.deepEqual(audit.map(e=>e.action),['client.chat_accept']);
 const hash=hashToken(older.token);
 assert.equal(JSON.stringify(f.hub.db.prepare('SELECT * FROM audit_event').all()).includes(hash)||JSON.stringify(f.hub.db.prepare('SELECT * FROM audit_event').all()).includes(older.token),false,'no token or hash in the audit');
 await f.ok('POST',undoPath(older.id),undefined);
 assert.deepEqual((f.hub.db.prepare("SELECT action FROM audit_event WHERE action LIKE 'client.chat_%' ORDER BY ts").all() as any[]).map(e=>e.action),['client.chat_accept','client.chat_undo']);
 assert.equal((await older.call(args)).code,'approval_required','back to the Approvals page');
});

test('a write policy change ends open questions, waiting requests and approvals: cancel or an old approval never runs the delete',async t=>{
 const f=await fixture(t),a=await f.agent('one');await f.chat(true);
 const open=await a.call(args);assert.equal(open.code,'ask');
 await f.ok('PATCH',`/api/v1/upstreams/${f.server.id}`,{write_policy:'allow'});
 assert.equal((await f.waiting()).length,0,'the waiting request goes with the switch');
 await f.ok('PATCH',`/api/v1/upstreams/${f.server.id}`,{write_policy:'approve'});
 assert.notEqual((await a.call(args,{state:open.state,answer:cancel})).code,'success','an open question from before the switch cannot run the call');
 assert.equal(f.calls(),0);
 // An approval given on the page is dropped by a switch, so it cannot run the call after the switch back.
 const again=await a.call(args);assert.equal(again.code,'ask');
 const [request]=await f.waiting();await f.ok('POST',`/api/v1/approvals/pending/${request.id}/approve`,{});
 assert.equal(f.hub.db.prepare('SELECT count(*) FROM approval WHERE used_at IS NULL').pluck().get(),1);
 await f.ok('PATCH',`/api/v1/upstreams/${f.server.id}`,{write_policy:'allow'});
 await f.ok('PATCH',`/api/v1/upstreams/${f.server.id}`,{write_policy:'approve'});
 assert.equal(f.hub.db.prepare('SELECT count(*) FROM approval WHERE used_at IS NULL').pluck().get(),0,'the unused approval is gone');
 assert.notEqual((await a.call(args,{state:again.state,answer:accept})).code,'success');
 assert.equal(f.calls(),0);
});

test('the covers list leaves out a server set to allow, where deletes need no confirmation',async t=>{
 const f=await fixture(t),older=await withoutMark(f,'older');await f.chat(true);
 await f.ok('POST',acceptPath(older.id),{token_version:(await offered(f)).find(c=>c.id===older.id)!.token_version});
 const covers=async()=>((await f.ok('GET',`/api/v1/upstreams/${f.server.id}/chat-confirm-clients`)).clients as any[]).find(c=>c.id===older.id).servers;
 assert.deepEqual(await covers(),[f.server.name]);
 await f.ok('PATCH',`/api/v1/upstreams/${f.server.id}`,{write_policy:'allow'});
 assert.deepEqual(await covers(),[]);
});

test('restore sets every server back to approval, says so, and leaves the running gateway alone',async t=>{
 const f=await fixture(t);await f.ok('PATCH',`/api/v1/upstreams/${f.server.id}`,{write_policy:'allow'});
 const backup=await createEncryptedBackup(f.hub),target=join(f.config.dataDir,'restored-policy');
 const result=await restoreBackup(join(f.config.dataDir,'backups',backup.name),f.hub.key,target);
 const restored=new Database(join(target,'hub.sqlite'),{readonly:true});
 assert.equal(restored.prepare('SELECT write_policy FROM upstream').pluck().get(),'approve');restored.close();
 assert.equal(f.hub.db.prepare('SELECT write_policy FROM upstream').pluck().get(),'allow');
 assert.ok(result.warnings.some((w:string)=>/back at approval/.test(w)&&/^Every server.*1 server\(s\)/.test(w)),result.warnings.join('\n'));
});

test('a new secret or sign-in on an account sets its servers back to approval, audited',async t=>{
 const f=await fixture(t);
 f.hub.db.prepare("INSERT INTO connection(id,provider,alias,status,created_at) VALUES('conn','api_key','acct','active',0)").run();
 f.hub.db.prepare("UPDATE upstream SET connection_id='conn',write_policy='allow' WHERE id=?").run(f.server.id);
 assert.deepEqual(forgetConnectionApprovals(f.hub,'conn'),[f.server.name]);
 assert.equal(f.hub.db.prepare('SELECT write_policy FROM upstream WHERE id=?').pluck().get(f.server.id),'approve');
 assert.ok(f.hub.db.prepare("SELECT detail FROM audit_event WHERE action='upstream.write_policy' AND resource=?").all(f.server.id).length===1);
 assert.deepEqual(forgetConnectionApprovals(f.hub,'conn'),[],'nothing left to reset');
});

test('under allow, a chat decline or cancel never runs the call, whether or not its question still exists',async t=>{
 const f=await fixture(t),a=await f.agent('one');await f.chat(true);
 const open=await a.call(args);assert.equal(open.code,'ask');
 await f.ok('PATCH',`/api/v1/upstreams/${f.server.id}`,{write_policy:'allow'});
 for(const answer of [decline,cancel]){
  assert.notEqual((await a.call(args,{state:open.state,answer})).code,'success','the question dropped by the switch');
  assert.notEqual((await a.call(args,{state:'x.y',answer})).code,'success','no question at all');
 }
 assert.equal(f.calls(),0);
 assert.equal((await a.call(args)).code,'success','without an answer the delete runs directly');assert.equal(f.calls(),1);
});
