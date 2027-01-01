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
import {PendingApprovals,pendingPerClient,pendingTotal,pendingLifetime,redactArguments,type PendingRequest} from '../src/gateway/pending.js';

const sessionToken='owner-session-token',csrf='owner-csrf-token';

// The real app and schema, a local MCP server with one delete tool and one write tool, and an inserted owner session.
async function fixture(t:any,sink?:(line:string)=>void){
 let calls=0;
 const handler=createMcpHandler(()=>{
  const server=new Server({name:'fake',version:'1'},{capabilities:{tools:{}}});
  const schema={type:'object' as const,properties:{applicationId:{type:'string'},password:{type:'string'},note:{type:'string'}},required:['applicationId'],additionalProperties:false};
  server.setRequestHandler('tools/list',()=>({tools:[{name:'application-delete',inputSchema:schema},{name:'application-update',inputSchema:schema}]}));
  server.setRequestHandler('tools/call',()=>{calls++;return {content:[{type:'text',text:'done'}]};});return server;
 });
 const node=toNodeHandler(handler),upstream=createServer((req,res)=>void node(req,res));
 await new Promise<void>(resolve=>upstream.listen(0,'127.0.0.1',resolve));
 const probe=createServer();await new Promise<void>(resolve=>probe.listen(0,'127.0.0.1',resolve));const port=(probe.address() as any).port;await new Promise<void>(resolve=>probe.close(()=>resolve()));
 const dir=await mkdtemp(join(tmpdir(),'wheremymcp-approvals-')),config=loadConfig({HUB_DATA_DIR:dir,HUB_PORT:String(port)}),key=randomBytes(32);
 await writeFile(config.masterKeyFile,key,{mode:0o600});
 let hub=new Hub(join(dir,'hub.sqlite'),key,config),app=await createApp(hub,sink);await app.listen({host:'127.0.0.1',port});
 const clients:Client[]=[];
 t.after(async()=>{await Promise.all(clients.map(c=>c.close().catch(()=>{})));await app.close();hub.close();await handler.close();upstream.closeAllConnections();await new Promise<void>(resolve=>upstream.close(()=>resolve()));await rm(dir,{recursive:true,force:true});});
 hub.db.prepare('INSERT INTO session VALUES(?,?,?,?,?,?,?)').run(randomUUID(),hashToken(sessionToken),hashToken(csrf),csrf,Date.now(),Date.now(),Date.now()+3600_000);
 const send=(method:'GET'|'POST'|'PATCH',url:string,payload?:unknown,headers:Record<string,string>={cookie:'hub_session='+sessionToken,'x-csrf-token':csrf})=>app.inject({method,url,headers:{host:new URL(config.origin).host,...headers},...(payload===undefined?{}:{payload:payload as object})});
 const ok=async(method:'GET'|'POST'|'PATCH',url:string,payload?:unknown)=>{const res=await send(method,url,payload);assert.ok(res.statusCode<300,res.body);return res.json();};
 const {upstream:server}=await ok('POST','/api/v1/upstreams',{name:'dokploy',url:`http://127.0.0.1:${(upstream.address() as any).port}/mcp`,allowed_private_ips:['127.0.0.1']});
 await ok('POST',`/api/v1/upstreams/${server.id}/auto-approve-tools`,{trust_server:true});
 const tools=(await ok('GET','/api/v1/tools')).tools as any[],remove=tools.find(tool=>tool.name==='application-delete'),update=tools.find(tool=>tool.name==='application-update');
 const profile=(hub.db.prepare('SELECT id FROM profile WHERE is_default=1').get() as any).id;
 await ok('POST','/api/v1/tools/'+remove.id+'/approve',{risk:'delete',enabled:true});
 for(const [tool,risk] of [[remove,'delete'],[update,'write']] as const)hub.db.prepare('INSERT INTO profile_grant VALUES(?,?,NULL,?)').run(profile,tool.id,risk);
 const connect=async(name:string,token:string)=>{
  const sdk=new Client({name,version:'1'},{versionNegotiation:{mode:'auto'}});clients.push(sdk);
  await sdk.connect(new StreamableHTTPClientTransport(new URL(config.origin+'/mcp'),{requestInit:{headers:{authorization:'Bearer '+token}}}));
  // 'success' or the gateway error code.
  const call=(args:Record<string,unknown>,tool=remove,meta?:Record<string,unknown>)=>sdk.callTool({name:tool.gateway_name,arguments:args,...(meta?{_meta:meta}:{})}).then(()=>'success',(error:any)=>String(error.data?.code??error.message));
  return {sdk,call};
 };
 const agent=async(name:string)=>{
  const {client,token}=await ok('POST','/api/v1/clients',{name,kind:'claude',profile_id:profile});
  return {id:client.id as string,token:token as string,...await connect(name,token)};
 };
 const waiting=async()=>(await ok('GET','/api/v1/approvals/pending')).requests as any[];
 const decide=(id:string,action:'approve'|'reject',payload:unknown={})=>send('POST',`/api/v1/approvals/pending/${id}/${action}`,payload);
 const restart=async()=>{await Promise.all(clients.map(c=>c.close().catch(()=>{})));await app.close();hub.close();hub=new Hub(join(dir,'hub.sqlite'),key,config);app=await createApp(hub);await app.listen({host:'127.0.0.1',port});};
 return {get hub(){return hub;},server,remove,update,agent,connect,send,ok,waiting,decide,restart,calls:()=>calls,audits:(action:string)=>hub.db.prepare('SELECT count(*) FROM audit_event WHERE action=?').pluck().get(action) as number};
}

test('a blocked call waits for the owner and then runs once when repeated without an ID',async t=>{
 const f=await fixture(t),a=await f.agent('one'),b=await f.agent('two'),args={applicationId:'app-1'};
 await assert.rejects(a.sdk.callTool({name:f.remove.gateway_name,arguments:args}),/approve it under Approvals.*repeat the same call/);
 assert.deepEqual(await Promise.all([a.call(args),a.call(args),a.call(args)]),['approval_required','approval_required','approval_required']);
 const [request,...others]=await f.waiting();assert.equal(others.length,0,'the same call is one request');
 assert.deepEqual([request.client,request.server,request.tool,request.risk,request.redacted],['one','dokploy','application-delete','delete',false]);
 assert.deepEqual(JSON.parse(request.arguments),args);assert.equal(request.expires_at-request.created_at,pendingLifetime);
 // Whatever the browser sends with the decision is ignored.
 assert.equal((await f.decide(request.id,'approve',{client_id:b.id,arguments:{applicationId:'other'},tool_id:f.update.id})).statusCode,200);
 assert.equal((await f.waiting()).length,0);
 assert.equal(await b.call(args),'approval_required','another client');
 assert.equal(await a.call({applicationId:'other'}),'approval_required','changed arguments');
 assert.equal(await a.call(args,f.update),'approval_required','another tool');
 assert.equal(f.calls(),0);
 const results=await Promise.all(Array.from({length:6},()=>a.call(args)));
 assert.equal(results.filter(result=>result==='success').length,1,results.join());assert.equal(f.calls(),1);
 assert.equal(await a.call(args),'approval_required','one use only');assert.equal(f.calls(),1);
 assert.equal((await f.decide(request.id,'approve')).statusCode,404,'a decided request cannot be decided again');
 assert.deepEqual([f.audits('approval.create'),f.audits('approval.use')],[1,1]);assert.ok(f.audits('approval.request')>=4);
});

test('a rejected call is not queued again, and an expired request or approval is not used',async t=>{
 const f=await fixture(t),a=await f.agent('one'),args={applicationId:'app-1'};
 await a.call(args);const [first]=await f.waiting();assert.equal((await f.decide(first.id,'reject')).statusCode,200);
 const created=f.audits('approval.request');
 assert.equal(await a.call(args),'approval_rejected');assert.equal(await a.call(args),'approval_rejected');
 assert.deepEqual([(await f.waiting()).length,f.audits('approval.request'),f.audits('approval.reject')],[0,created,1]);
 assert.equal((await f.decide(first.id,'approve')).statusCode,404);
 let offset=pendingLifetime+1000;const now=Date.now.bind(Date);t.mock.method(Date,'now',()=>now()+offset);
 assert.equal(await a.call(args),'approval_required');const [second]=await f.waiting();assert.ok(second);
 offset+=pendingLifetime+1000;
 assert.equal((await f.waiting()).length,0);assert.equal((await f.decide(second.id,'approve')).statusCode,404,'expired request');
 await a.call(args);const [third]=await f.waiting();await f.decide(third.id,'approve');
 offset+=300_000+1000;
 assert.equal(await a.call(args),'approval_required','expired approval');assert.equal(f.calls(),0);
});

test('only the owner session with its CSRF token sees and decides requests',async t=>{
 const f=await fixture(t),a=await f.agent('one');await a.call({applicationId:'app-1'});const [request]=await f.waiting();
 const cookie='hub_session='+sessionToken;
 for(const headers of [{},{authorization:'Bearer '+a.token},{cookie},{cookie,'x-csrf-token':'wrong'},{cookie,'x-csrf-token':csrf,origin:'https://evil.example'}] as Record<string,string>[])
  for(const action of ['approve','reject'])assert.equal((await f.send('POST',`/api/v1/approvals/pending/${request.id}/${action}`,{},headers)).statusCode,403);
 assert.equal((await f.send('GET','/api/v1/approvals/pending',undefined,{authorization:'Bearer '+a.token})).statusCode,403);
 assert.equal((await f.waiting()).length,1);
 // Management tools offer nothing that reaches approvals.
 f.hub.db.prepare('UPDATE client SET management_scopes=? WHERE id=?').run('["read","write","delete"]',a.id);
 assert.deepEqual((await a.sdk.listTools()).tools.filter(tool=>/approval/i.test(tool.name)),[]);
 // Polling the list does not keep an idle session alive.
 f.hub.db.prepare('UPDATE session SET last_used=?').run(Date.now()-60_000);const before=(f.hub.db.prepare('SELECT last_used FROM session').get() as any).last_used;
 await f.waiting();assert.equal((f.hub.db.prepare('SELECT last_used FROM session').get() as any).last_used,before);
});

test('withdrawn access, a changed server and the emergency stop drop requests and approvals',async t=>{
 const f=await fixture(t),a=await f.agent('one'),args={applicationId:'app-1'};
 const request=async()=>{assert.equal(await a.call(args),'approval_required');return (await f.waiting())[0];};
 let pending=await request();
 await f.ok('POST','/api/v1/emergency-stop',{enabled:true});await f.ok('POST','/api/v1/emergency-stop',{enabled:false});
 assert.equal((await f.decide(pending.id,'approve')).statusCode,404);
 pending=await request();
 f.hub.db.prepare('DELETE FROM profile_grant WHERE tool_id=?').run(f.remove.id);
 assert.equal((await f.decide(pending.id,'approve')).statusCode,404,'grant removed');assert.equal(await a.call(args),'tool_unavailable');
 f.hub.db.prepare('INSERT INTO profile_grant SELECT id,?,NULL,? FROM profile WHERE is_default=1').run(f.remove.id,'delete');
 pending=await request();
 f.hub.db.prepare("UPDATE tool SET fingerprint='changed',approved_fingerprint='changed' WHERE id=?").run(f.remove.id);
 assert.equal((await f.waiting()).length,0,'changed tool');assert.equal((await f.decide(pending.id,'approve')).statusCode,404);
 pending=await request();assert.equal((await f.decide(pending.id,'approve')).statusCode,200);
 await f.ok('PATCH','/api/v1/upstreams/'+f.server.id,{url:f.server.url+'/'});
 assert.equal(f.hub.db.prepare('SELECT count(*) FROM approval WHERE used_at IS NULL').pluck().get(),0,'an approval for the old endpoint is removed');
 assert.equal(f.calls(),0);
});

test('a restart forgets waiting requests, while an approval already given still works once',async t=>{
 const f=await fixture(t),a=await f.agent('one'),args={applicationId:'app-1'};
 await a.call(args);const [first]=await f.waiting();await f.restart();
 assert.equal((await f.waiting()).length,0);assert.equal((await f.decide(first.id,'approve')).statusCode,404);assert.equal(f.calls(),0);
 const again=await f.connect('one',a.token);await again.call(args);const [second]=await f.waiting();await f.decide(second.id,'approve');
 await f.restart();const last=await f.connect('one',a.token);
 assert.equal(await last.call(args),'success');assert.equal(await last.call(args),'approval_required');assert.equal(f.calls(),1);
});

test('hidden values are marked and large calls are not queued; the manual form names missing arguments and IDs still work',async t=>{
 const f=await fixture(t),a=await f.agent('one');
 await a.call({applicationId:'app-1',password:'hunter2-canary',note:`use ${a.token}`});
 const [request]=await f.waiting();assert.equal(request.redacted,true);assert.ok(!JSON.stringify(request).includes('hunter2-canary')&&!JSON.stringify(request).includes(a.token));
 assert.match(request.arguments,/app-1/);assert.match(request.arguments,/\[HIDDEN\]/);
 await assert.rejects(a.sdk.callTool({name:f.remove.gateway_name,arguments:{applicationId:'big',note:'x'.repeat(20_000)}}),/too large to show/);
 assert.equal((await f.waiting()).length,1);
 const missing=await f.send('POST','/api/v1/approvals',{client_id:a.id,tool_id:f.remove.id,arguments:{}});
 assert.equal(missing.statusCode,400);assert.equal(missing.json().message,'Missing required arguments: applicationId');
 const args={applicationId:'app-2'};await a.call(args);assert.equal((await f.waiting()).length,2);
 const {approval_id}=await f.ok('POST','/api/v1/approvals',{client_id:a.id,tool_id:f.remove.id,arguments:args});
 assert.equal((await f.waiting()).length,1,'approving by hand settles the waiting request');
 assert.equal(await a.call(args,f.remove,{wheremymcp_approval_id:approval_id}),'success');assert.equal(f.calls(),1);
});

test('waiting requests are capped per client and in total, and rejected ones keep their slot',()=>{
 const store=new PendingApprovals();
 const entry=(clientId:string,key:string):PendingRequest=>({id:key,key,clientId,toolId:'t',argumentsHash:key,stamp:'',view:'',redacted:false,rejected:false,createdAt:Date.now(),expiresAt:Date.now()+1000});
 for(let i=0;i<pendingPerClient;i++)assert.equal(store.add(entry('a','a'+i)),true);
 store.find('a0')!.rejected=true;
 assert.equal(store.add(entry('a','more')),false);
 for(let i=0;i<pendingTotal-pendingPerClient;i++)assert.equal(store.add(entry('c'+i,'c'+i)),true);
 assert.equal(store.add(entry('new','new')),false);
});

const b64='Q29uZ3JhdHVsYXRpb25zIHlvdSBmb3VuZCB0aGUga2V5IG1hdGVyaWFsIDEyMzQ1';
const pem=`-----BEGIN PRIVATE KEY-----\n${b64.slice(0,64).padEnd(64,'A')}\nZm9v\n-----END PRIVATE KEY-----`; // gitleaks:allow

test('redaction hides a clean credential token and nothing around it',()=>{
 const jwt='eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl';
 const {value,redacted}=redactArguments({applicationId:'7f9c24e5-1c2b-4d3a-9e8f-0a1b2c3d4e5f',password:'hunter2-canary',env:'DB_PASSWORD=pw1abcdefg\nPORT=80\nDATABASE_URL=postgres://app:pw2abcdefg@db/x',
  header:'Bearer abcdefgh12345',url:'https://x.test/?token=pw3abcdefg&id=9',vars:[{name:'API_SECRET',value:'pw4abcdefg'}],jwt,pem});
 const text=JSON.stringify(value);
 for(const kept of ['7f9c24e5-1c2b-4d3a-9e8f-0a1b2c3d4e5f','PORT=80','postgres://app:','@db/x','id=9','API_SECRET','BEGIN PRIVATE KEY','END PRIVATE KEY','Bearer [HIDDEN]'])assert.ok(text.includes(kept),kept);
 for(const gone of ['hunter2','pw1abc','pw2abc','pw3abc','pw4abc','abcdefgh12345',jwt,'Zm9v'])assert.ok(!text.includes(gone),gone);
 assert.equal(redacted,true);
});

test('redaction cannot be used to hide a command or a target from the owner',()=>{
 for(const args of [
  {cmd:'AUTH=x; docker volume rm prod'},
  {cmd:'TOKEN=abc12345; docker volume rm prod'},
  {cmd:'KEY=abc12345 rm -rf /srv'},
  {cmd:'-----BEGIN PRIVATE KEY-----\ndocker volume rm prod'},
  {cmd:'-----BEGIN PRIVATE KEY-----\ndocker volume rm prod\n-----END PRIVATE KEY-----'}, // gitleaks:allow
  {cmd:'-----BEGIN PRIVATE KEY-----\n/var/lib/docker/volumes\n-----END PRIVATE KEY-----'},
  {cmd:'rm -rf basic /var/lib/docker'},
  {cmd:'bearer production-database'},
  {cmd:'curl https://u:x;reboot;@host'},
  {cmd:'curl https://u:${IFS}rm${IFS}-rf@host'},
  {cmd:'curl "https://x.test/?a=1&key=${IFS}&&reboot"'},
  {cmd:'x?key=abc12345;reboot'},
  {cmd:'sk-prod-database-cluster-01'},
  {secretsToDelete:['prod-db-password1']},
  {secret:'prod/db1'},
  {secret:'production'},
  {key:'AUTH_DISABLED',value:'true'},
  {credentials:{name:'prod-db-01',path:'/srv/data1'},secrets:[{id:'prod-db-01'}]},
  {auth:{database:'customers2024'}},
  {token:'7f9c24e5-1c2b-4d3a-9e8f-0a1b2c3d4e5f'}, // gitleaks:allow
 ])assert.deepEqual(redactArguments(args),{value:args,redacted:false},JSON.stringify(args));
});

test('a delete with hidden values cannot be approved from the card; a write can',async t=>{
 const f=await fixture(t),a=await f.agent('one'),args={applicationId:'app-1',password:'hunter2-canary'};
 await assert.rejects(a.sdk.callTool({name:f.remove.gateway_name,arguments:args}),/approve it by hand/);
 const [remove]=await f.waiting();assert.equal(remove.by_hand,true);
 assert.equal((await f.decide(remove.id,'approve')).statusCode,409);assert.equal(await a.call(args),'approval_required');assert.equal(f.calls(),0);
 await f.decide(remove.id,'reject');
 await a.call(args,f.update);const [write]=await f.waiting();assert.equal(write.by_hand,false);assert.equal(write.redacted,true);
 assert.equal((await f.decide(write.id,'approve')).statusCode,200);assert.equal(await a.call(args,f.update),'success');
});

test('a wrong approval ID does not queue a second request while an approval exists',async t=>{
 const f=await fixture(t),a=await f.agent('one'),args={applicationId:'app-1'},wrong={wheremymcp_approval_id:randomUUID()};
 await a.call(args);const [request]=await f.waiting();await f.decide(request.id,'approve');
 await assert.rejects(a.sdk.callTool({name:f.remove.gateway_name,arguments:args,_meta:wrong}),/without an ID/);
 assert.equal((await f.waiting()).length,0);
 assert.equal(await a.call(args),'success');assert.equal(await a.call(args),'approval_required');assert.equal(f.calls(),1);
});

test('a rejection lasts its full lifetime from the moment of rejecting',async t=>{
 const f=await fixture(t),a=await f.agent('one'),args={applicationId:'app-1'};
 let offset=0;const now=Date.now.bind(Date);t.mock.method(Date,'now',()=>now()+offset);
 await a.call(args);const [request]=await f.waiting();
 offset=pendingLifetime-5000;assert.equal((await f.decide(request.id,'reject')).statusCode,200);
 offset=2*pendingLifetime-10_000;assert.equal(await a.call(args),'approval_rejected');
 offset=2*pendingLifetime+5000;assert.equal(await a.call(args),'approval_required');
});

test('a replaced secret drops waiting and given approvals of that account; a rename does not',async t=>{
 const f=await fixture(t),a=await f.agent('one'),args={applicationId:'app-1'};
 const {connection}=await f.ok('POST','/api/v1/connections',{provider:'bearer',alias:'account',secret:'first-secret'});
 await f.ok('PATCH','/api/v1/upstreams/'+f.server.id,{connection_id:connection.id});
 await f.ok('POST',`/api/v1/upstreams/${f.server.id}/auto-approve-tools`,{trust_server:true});
 await f.ok('POST',`/api/v1/tools/${f.remove.id}/approve`,{risk:'delete',enabled:true});
 f.hub.db.prepare('UPDATE profile_grant SET connection_id=?').run(connection.id);
 await a.call(args);const [first]=await f.waiting();await f.decide(first.id,'approve');
 await a.call({applicationId:'app-2'});const [second]=await f.waiting();
 const open=()=>f.hub.db.prepare('SELECT count(*) FROM approval WHERE used_at IS NULL').pluck().get();
 await f.ok('PATCH','/api/v1/connections/'+connection.id,{alias:'renamed'});
 assert.equal(open(),1);assert.equal((await f.waiting()).length,1);
 await f.ok('PATCH','/api/v1/connections/'+connection.id,{secret:'other-account-secret'});
 assert.equal(open(),0);assert.equal((await f.waiting()).length,0);assert.equal((await f.decide(second.id,'approve')).statusCode,404);
 assert.equal(await a.call(args),'approval_required');assert.equal(f.calls(),0);
});

test('the server log leaves out successful polls and never holds the arguments of a blocked call',async t=>{
 const lines:string[]=[],f=await fixture(t,line=>lines.push(line)),a=await f.agent('one'),args={applicationId:'argument-canary'};
 const logged=()=>lines.map(line=>JSON.parse(line)),pendingLines=()=>logged().filter(line=>line.route==='/api/v1/approvals/pending').map(line=>line.status);
 assert.equal(await a.call(args),'approval_required');
 const [request]=await f.waiting();await f.waiting();assert.deepEqual(pendingLines(),[]);
 const refused=(await f.send('GET','/api/v1/approvals/pending',undefined,{})).statusCode;
 assert.ok(refused>=400);assert.deepEqual(pendingLines(),[refused]);
 assert.equal((await f.decide(request.id,'reject')).statusCode,200);
 assert.equal(await a.call(args),'approval_rejected');
 assert.ok(logged().some(line=>line.route==='/api/v1/approvals/pending/:id/reject'&&line.status===200),'decisions are logged');
 assert.ok(logged().some(line=>line.route==='/mcp'&&line.status===200));
 // A call that waits for the owner never reaches the MCP server.
 assert.ok(!logged().some(line=>line.operation==='tool_call'||line.event==='error'));
 assert.doesNotMatch(lines.join(''),/argument-canary/);
});
