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

const sessionToken='owner-session-token',csrf='owner-csrf-token';
const schema={type:'object' as const,properties:{applicationId:{type:'string'}},required:['applicationId'],additionalProperties:false};
const upstreamTools=[
 {name:'application-one',inputSchema:schema,annotations:{readOnlyHint:true}},
 {name:'application-update',inputSchema:schema},
 {name:'application-delete',inputSchema:schema},
];

// The real app and schema, a local MCP server with one read, one write and one delete tool, and an inserted owner session.
async function fixture(t:any){
 let calls=0;
 const handler=createMcpHandler(()=>{
  const server=new Server({name:'fake',version:'1'},{capabilities:{tools:{}}});
  server.setRequestHandler('tools/list',()=>({tools:upstreamTools}));
  server.setRequestHandler('tools/call',()=>{calls++;return {content:[{type:'text',text:'done'}]};});return server;
 });
 const node=toNodeHandler(handler),upstream=createServer((req,res)=>void node(req,res));
 await new Promise<void>(resolve=>upstream.listen(0,'127.0.0.1',resolve));
 const probe=createServer();await new Promise<void>(resolve=>probe.listen(0,'127.0.0.1',resolve));const port=(probe.address() as any).port;await new Promise<void>(resolve=>probe.close(()=>resolve()));
 const dir=await mkdtemp(join(tmpdir(),'wheremymcp-write-policy-')),config=loadConfig({HUB_DATA_DIR:dir,HUB_PORT:String(port)}),key=randomBytes(32);
 await writeFile(config.masterKeyFile,key,{mode:0o600});
 const logs:string[]=[];let hub=new Hub(join(dir,'hub.sqlite'),key,config),app=await createApp(hub,line=>logs.push(line));await app.listen({host:'127.0.0.1',port});
 const clients:Client[]=[];
 t.after(async()=>{await Promise.all(clients.map(c=>c.close().catch(()=>{})));await app.close();hub.close();await handler.close();upstream.closeAllConnections();await new Promise<void>(resolve=>upstream.close(()=>resolve()));await rm(dir,{recursive:true,force:true});});
 hub.db.prepare('INSERT INTO session VALUES(?,?,?,?,?,?,?)').run(randomUUID(),hashToken(sessionToken),hashToken(csrf),csrf,Date.now(),Date.now(),Date.now()+3600_000);
 const send=(method:'GET'|'POST'|'PATCH'|'DELETE',url:string,payload?:unknown)=>app.inject({method,url,headers:{host:new URL(config.origin).host,cookie:'hub_session='+sessionToken,'x-csrf-token':csrf},...(payload===undefined?{}:{payload:payload as object})});
 const ok=async(method:'GET'|'POST'|'PATCH'|'DELETE',url:string,payload?:unknown)=>{const res=await send(method,url,payload);assert.ok(res.statusCode<300,res.body+'\n'+logs.slice(-2).join('\n'));return res.json();};
 const upstreamUrl=`http://127.0.0.1:${(upstream.address() as any).port}/mcp`;
 const {upstream:server}=await ok('POST','/api/v1/upstreams',{name:'dokploy',url:upstreamUrl,allowed_private_ips:['127.0.0.1']});
 await ok('POST',`/api/v1/upstreams/${server.id}/auto-approve-tools`,{trust_server:true});
 const list=(await ok('GET','/api/v1/tools')).tools as any[];
 const profile=hub.db.prepare('SELECT id FROM profile WHERE is_default=1').pluck().get() as string;
 for(const tool of list)hub.db.prepare('INSERT INTO profile_grant VALUES(?,?,NULL,?)').run(profile,tool.id,tool.risk);
 const toolNamed=(name:string)=>{const tool=(hub.db.prepare('SELECT * FROM tool WHERE name=?').get(name) as any);assert.ok(tool,name);return tool;};
 const agent=async(name:string)=>{
  const {token}=await ok('POST','/api/v1/clients',{name,kind:'claude',profile_id:profile});
  const sdk=new Client({name,version:'1'},{versionNegotiation:{mode:'auto'}});clients.push(sdk);
  await sdk.connect(new StreamableHTTPClientTransport(new URL(config.origin+'/mcp'),{requestInit:{headers:{authorization:'Bearer '+token}}}));
  // 'success' or the gateway error code.
  return (toolName:string,args:Record<string,unknown>)=>sdk.callTool({name:toolNamed(toolName).gateway_name,arguments:args}).then(()=>'success',(error:any)=>String(error.data?.code??error.message));
 };
 const restart=async()=>{await Promise.all(clients.map(c=>c.close().catch(()=>{})));await app.close();hub.close();hub=new Hub(join(dir,'hub.sqlite'),key,config);app=await createApp(hub);await app.listen({host:'127.0.0.1',port});};
 return {get hub(){return hub;},server,send,ok,agent,toolNamed,restart,calls:()=>calls,setting:(key:string)=>hub.setting(key),upstream:async()=>({upstream:((await ok('GET','/api/v1/upstreams')).upstreams as any[]).find(u=>u.id===server.id)})};
}

const setPolicy=(f:Awaited<ReturnType<typeof fixture>>,policy:string)=>f.ok('PATCH',`/api/v1/upstreams/${f.server.id}`,{write_policy:policy});

// The matrix: three policies by read, write and delete, with the tools the owner reviewed through "Enable tools".
const expected={
 approve:{'application-one':'success','application-update':'approval_required','application-delete':'approval_required'},
 deletes_only:{'application-one':'success','application-update':'success','application-delete':'approval_required'},
 allow:{'application-one':'success','application-update':'success','application-delete':'success'},
} as const;
for(const policy of ['approve','deletes_only','allow'] as const)
 test(`write policy ${policy}: read, write and delete calls follow the matrix`,async t=>{
  const f=await fixture(t),call=await f.agent('matrix-'+policy);
  // The owner reviews the write before deletes only: the switch itself marks nothing.
  if(policy==='deletes_only')await f.ok('POST',`/api/v1/tools/${f.toolNamed('application-update').id}/approve`,{risk:'write',enabled:true});
  if(policy!=='approve')await setPolicy(f,policy);
  assert.equal((await f.upstream()).upstream.write_policy,policy);
  for(const [name,outcome] of Object.entries(expected[policy]))assert.equal(await call(name,{applicationId:`${policy}-${name}`}),outcome,`${policy} ${name}`);
  assert.equal(f.calls(),Object.values(expected[policy]).filter(outcome=>outcome==='success').length);
 });

test('under deletes only a write the owner has not reviewed asks, and a review at an old fingerprint does not count',async t=>{
 const f=await fixture(t),call=await f.agent('unreviewed');
 await f.ok('POST',`/api/v1/tools/${f.toolNamed('application-update').id}/approve`,{risk:'write',enabled:true});
 await setPolicy(f,'deletes_only');
 assert.equal(await call('application-update',{applicationId:'a'}),'success');
 // A write enabled by management is not review: the owner's mark is gone, as after a management change.
 f.hub.db.prepare("DELETE FROM settings WHERE key=?").run('reviewed_tool:'+f.toolNamed('application-update').id);
 assert.equal(await call('application-update',{applicationId:'b'}),'approval_required');
 // A mark holds one fingerprint only.
 f.hub.setSetting('reviewed_tool:'+f.toolNamed('application-update').id,'old-fingerprint');
 assert.equal(await call('application-update',{applicationId:'c'}),'approval_required');
});

test('Enable tools keeps the class the owner raised, and a lowered one comes back to the classified class',async t=>{
 const f=await fixture(t);
 const update=f.toolNamed('application-update'),remove=f.toolNamed('application-delete');
 await f.ok('POST',`/api/v1/tools/${update.id}/approve`,{risk:'delete',enabled:true});
 await f.ok('POST',`/api/v1/upstreams/${f.server.id}/auto-approve-tools`,{trust_server:true});
 assert.equal(f.toolNamed('application-update').risk,'delete','raised class kept');
 await f.ok('POST',`/api/v1/tools/${remove.id}/approve`,{risk:'read',enabled:true});
 await f.ok('POST',`/api/v1/upstreams/${f.server.id}/auto-approve-tools`,{trust_server:true});
 assert.equal(f.toolNamed('application-delete').risk,'delete','classified class restored');
 assert.equal(f.toolNamed('application-one').risk,'read');
});

test('the mode set in the dashboard is kept across a restart and switched back to approve',async t=>{
 const f=await fixture(t);
 await setPolicy(f,'deletes_only');
 await f.restart();
 assert.equal((await f.upstream()).upstream.write_policy,'deletes_only');
 await setPolicy(f,'approve');
 assert.equal((await f.upstream()).upstream.write_policy,'approve');
 assert.notEqual(f.setting('writes_direct:'+f.server.id),'true');
});

test('a policy change from the dashboard ends the mode for chat: the chat switch is forced off',async t=>{
 const f=await fixture(t);
 await f.ok('PATCH',`/api/v1/upstreams/${f.server.id}`,{chat_confirm:true});
 await setPolicy(f,'deletes_only');
 assert.equal((await f.upstream()).upstream.chat_confirm,false);
});

// Reset paths: each one must clear the setting, whichever release makes the change. Raw SQL stands for an older release.
test('a change of endpoint, policy, account or command clears the mode and the reviews',async t=>{
 const f=await fixture(t);
 const mode=()=>f.setting('writes_direct:'+f.server.id)==='true'?'true':'off',marks=()=>f.hub.db.prepare("SELECT count(*) FROM settings WHERE substr(key,1,14)='reviewed_tool:'").pluck().get() as number;
 await setPolicy(f,'deletes_only');assert.equal(mode(),'true');
 // Endpoint from the dashboard.
 await f.ok('PATCH',`/api/v1/upstreams/${f.server.id}`,{url:f.server.url.replace('/mcp','/other')});
 assert.equal(mode(),'off','dashboard URL change');assert.equal(marks(),0,'reviews after URL change');
 // Policy from an older release's write, with no dashboard code involved.
 await setPolicy(f,'deletes_only');f.hub.db.prepare("UPDATE upstream SET write_policy='allow' WHERE id=?").run(f.server.id);f.hub.db.prepare("UPDATE upstream SET write_policy='approve' WHERE id=?").run(f.server.id);
 assert.equal(mode(),'off','policy changed to allow and back');
 // Account: a connection added by raw SQL, then re-signed and renamed.
 f.hub.db.prepare("INSERT INTO connection(id,provider,alias,status,identity,scopes,credential,config,created_at) VALUES('c1','test','acct','connected','','[]',NULL,'{}',0)").run();
 f.hub.db.prepare("UPDATE upstream SET connection_id='c1' WHERE id=?").run(f.server.id);
 await setPolicy(f,'deletes_only');assert.equal(mode(),'true');
 f.hub.db.prepare("UPDATE connection SET alias='renamed' WHERE id='c1'").run();
 assert.equal(mode(),'off','connection alias');
 await setPolicy(f,'deletes_only');
 f.hub.db.prepare("UPDATE connection SET status='reauth_required' WHERE id='c1'").run();
 assert.equal(mode(),'off','connection status');
 // Command change.
 await setPolicy(f,'deletes_only');
 f.hub.db.prepare("UPDATE upstream SET launch=? WHERE id=?").run(f.hub.seal(JSON.stringify({command:'node',args:[],env:{}}),'launch:'+f.server.id),f.server.id);
 assert.equal(mode(),'off','launch change');
 // A refresh that only changes a credential keeps the mode.
 await setPolicy(f,'deletes_only');
 f.hub.db.prepare("UPDATE connection SET credential='new' WHERE id='c1'").run();
 assert.equal(mode(),'true','credential only');
});

test('removing a server removes its mode and its reviews',async t=>{
 const f=await fixture(t);
 await setPolicy(f,'deletes_only');
 await f.ok('DELETE',`/api/v1/upstreams/${f.server.id}`);
 assert.equal(f.hub.db.prepare("SELECT count(*) FROM settings WHERE key LIKE 'writes_direct:%' OR key LIKE 'reviewed_tool:%'").pluck().get(),0);
});
