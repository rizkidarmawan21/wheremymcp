import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {createServer} from 'node:http';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {Client,StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {createApp} from '../src/app.js';
import {exportConfig,importConfig,rotateMasterKey} from '../src/backup.js';
import {loadConfig} from '../src/config.js';
import {Hub} from '../src/core.js';
import {managementToolPrefix} from '../src/management.js';
import {safeFetch} from '../src/gateway/network.js';
import {safeReason} from '../src/log.js';
import {hideSecretTail,metadataSecrets,redactSecrets,savedValue,secretArgs} from '../src/gateway/stdio.js';

const password='Correct-horse.battery/staple-2026',secret='stdio-secret-canary',script=fileURLToPath(new URL('./fixtures/stdio-server.mjs',import.meta.url));
const alive=(pid:number)=>{try{process.kill(pid,0);return true;}catch{return false;}};
async function until(check:()=>boolean,message:string){for(let i=0;i<100;i++){if(check())return;await new Promise(resolve=>setTimeout(resolve,50));}assert.fail(message);}

async function fixture(t:any){
 const lines:string[]=[];
 const port=await new Promise<number>(resolve=>{const probe=createServer().listen(0,'127.0.0.1',()=>{const {port}=probe.address() as {port:number};probe.close(()=>resolve(port));});});
 const dir=mkdtempSync(join(tmpdir(),'hub-stdio-')),key=randomBytes(32),config=loadConfig({HUB_DATA_DIR:dir,HUB_PORT:String(port)}),log=join(dir,'starts');
 writeFileSync(config.bootstrapTokenFile,'setup-test-token',{mode:0o600});writeFileSync(config.masterKeyFile,key,{mode:0o600});writeFileSync(log,'');
 const hub=new Hub(join(dir,'hub.sqlite'),key,config),app=await createApp(hub,line=>lines.push(line));await app.listen({host:'127.0.0.1',port});
 const headers={host:`127.0.0.1:${port}`};
 await app.inject({method:'POST',url:'/setup/claim',headers,payload:{setup_token:'setup-test-token',password}});
 const login=await app.inject({method:'POST',url:'/auth/session',headers,payload:{password}});
 const owner={...headers,cookie:String(login.headers['set-cookie']).split(';')[0]!,'x-csrf-token':login.json().csrf_token};
 const send=(method:string,url:string,payload?:any)=>app.inject({method:method as any,url:'/api/v1/'+url,headers:owner,payload});
 const ok=async(method:string,url:string,payload?:any)=>{const response=await send(method,url,payload);assert.ok(response.statusCode<300,response.body);return response.json();};
 const clients:Client[]=[];
 let closed=false;const close=async()=>{if(closed)return;closed=true;await Promise.all(clients.map(client=>client.close().catch(()=>{})));await app.close();hub.close();};
 t.after(async()=>{await close();rmSync(dir,{recursive:true,force:true});});
 const launch={command:process.execPath,args:[script,'--mode','a b'],env:{API_TOKEN:secret,FIXTURE_LOG:log}};
 const add=async(extra:any={})=>(await ok('POST','upstreams',{name:'Local tools',...launch,password,...extra})).upstream;
 const connect=async(management_scopes:string[]=[])=>{
  const {token}=await ok('POST','clients',{name:'agent',kind:'codex',profile_id:hub.db.prepare('SELECT id FROM profile').pluck().get(),management_scopes,...(management_scopes.length?{password}:{})});
  const client=new Client({name:'test',version:'1'});clients.push(client);
  await client.connect(new StreamableHTTPClientTransport(new URL(config.origin+'/mcp'),{requestInit:{headers:{authorization:'Bearer '+token}}}));
  return client;
 };
 const grantAll=()=>{for(const tool of hub.db.prepare('SELECT * FROM tool WHERE enabled=1').all() as any[])hub.db.prepare('INSERT OR REPLACE INTO profile_grant SELECT id,?,NULL,? FROM profile').run(tool.id,tool.risk);};
 const inspect=async(client:Client,text='hi')=>JSON.parse(((await client.callTool({name:'local_tools__inspect',arguments:{text}})).content[0] as any).text);
 const starts=()=>readFileSync(log,'utf8').trim().split('\n').filter(Boolean).map(Number);
 return {lines,dir,config,hub,app,send,ok,add,connect,grantAll,inspect,starts,close,launch};
}

test('a command server runs one process without a shell, with only the owner\'s variables, and hides secrets',async t=>{
 process.env.HUB_TEST_CANARY='gateway-environment-canary';t.after(()=>{delete process.env.HUB_TEST_CANARY;});
 const f=await fixture(t),server=await f.add();
 assert.deepEqual(server.launch,{command:process.execPath,args:[script,'--mode','a b'],env:['API_TOKEN','FIXTURE_LOG']});
 assert.equal(f.hub.db.prepare('SELECT launch FROM upstream').pluck().get()!.toString().includes(secret),false);
 assert.deepEqual((await f.ok('POST',`upstreams/${server.id}/auto-approve-tools`,{trust_server:true})).risk_counts,{read:2,write:1,delete:0});
 f.grantAll();const client=await f.connect();
 const results=await Promise.all(['one','two','three','$(id)'].map(text=>f.inspect(client,text)));
 assert.deepEqual(results.map(result=>result.text),['one','two','three','$(id)']);
 assert.equal(new Set([...results.map(result=>result.pid),...f.starts()]).size,1,'Discovery and parallel calls share one process');
 assert.deepEqual(results[0].args,['--mode','a b']);
 assert.equal(results[0].env.API_TOKEN,'[REDACTED]');
 assert.equal(Object.keys(results[0].env).some(name=>name.startsWith('HUB_')),false,'Gateway settings must not reach the process');
 assert.equal((await f.send('GET','upstreams')).body.includes(secret),false);
 await assert.rejects(client.callTool({name:'local_tools__save_note',arguments:{}}),/owner must approve/);
 await f.ok('PATCH',`upstreams/${server.id}`,{write_policy:'allow'});
 assert.notEqual((await client.callTool({name:'local_tools__save_note',arguments:{text:'x'}})).isError,true);

 // A crash fails that call only; the next one starts a new process.
 await assert.rejects(client.callTool({name:'local_tools__crash',arguments:{}}));
 const restarted=await f.inspect(client);assert.notEqual(restarted.pid,results[0].pid);assert.equal(f.starts().length,2);

 await f.ok('POST','emergency-stop',{enabled:true});await until(()=>!alive(restarted.pid),'Emergency stop must end the process');
 await f.ok('POST','emergency-stop',{enabled:false});const resumed=(await f.inspect(client)).pid;
 await f.ok('POST',`upstreams/${server.id}/disable`);await until(()=>!alive(resumed),'Disabling must end the process');
 await f.ok('POST',`upstreams/${server.id}/approve`);const last=(await f.inspect(client)).pid;
 await f.close();assert.equal(alive(last),false,'Shutdown must end the process');
});

test('only the owner, with the password, can set a command',async t=>{
 const f=await fixture(t);
 for(const wrong of [undefined,'Wrong-password-123!'])assert.equal((await f.send('POST','upstreams',{name:'x',...f.launch,password:wrong})).statusCode,403);
 for(const bad of [{url:'https://example.com/mcp'},{command:''},{command:'a\0b'},{args:'--flag'},{args:[1]},{env:{'BAD-NAME':'x'}},{env:{A:1}},{connection_id:null,allowed_private_ips:['127.0.0.1']}])assert.equal((await f.send('POST','upstreams',{name:'x',...f.launch,password,...bad})).statusCode,400,JSON.stringify(bad));
 assert.equal(f.starts().length,0);assert.equal(f.hub.db.prepare('SELECT count(*) FROM upstream').pluck().get(),0);
 const server=await f.add();await f.ok('POST',`upstreams/${server.id}/auto-approve-tools`,{trust_server:true,allow_writes:true});f.grantAll();

 const manager=await f.connect(['read','write','delete']);
 const list=JSON.stringify(await manager.callTool({name:'wheremymcp_manage_servers_list',arguments:{}}));
 assert.match(list,/stdio:\/\//);assert.equal(list.includes('--mode')||list.includes('API_TOKEN')||list.includes(secret),false,'Agents must not see arguments or variables');
 for(const [name,args] of [['server_create',{name:'evil',command:'sh'}],['server_update',{id:server.id,command:'sh'}],['server_update',{id:server.id,url:'https://example.com/mcp'}]] as const){
  const result=await manager.callTool({name:'wheremymcp_manage_'+name,arguments:args}).catch(error=>({isError:true,error}));assert.equal(result.isError,true,name);
 }
 const http=(await f.ok('POST','upstreams',{name:'Remote',url:'http://127.0.0.1:9/mcp',allowed_private_ips:['127.0.0.1']})).upstream;
 assert.equal((await f.send('PATCH',`upstreams/${http.id}`,{command:'sh',password})).statusCode,400,'A URL server cannot become a command server');

 // Renaming needs no password; a new command does, and it ends the earlier trust.
 await f.ok('PATCH',`upstreams/${server.id}`,{name:'Renamed'});
 assert.equal((await f.send('PATCH',`upstreams/${server.id}`,{args:[script,'--new']})).statusCode,403);
 const before=(await f.inspect(manager)).pid;
 const changed=(await f.ok('PATCH',`upstreams/${server.id}`,{args:[script,'--new'],env:{API_TOKEN:null,FIXTURE_LOG:null,EXTRA:'1'},password})).upstream;
 assert.deepEqual(changed.launch,{command:process.execPath,args:[script,'--new'],env:['API_TOKEN','FIXTURE_LOG','EXTRA']});
 assert.equal(changed.status,'registered');assert.equal(changed.write_policy,'approve');
 await assert.rejects(f.inspect(manager));await until(()=>!alive(before),'The old command must not keep running');
 await f.ok('POST',`upstreams/${server.id}/auto-approve-tools`,{trust_server:true});
 const now=await f.inspect(manager);assert.deepEqual(now.args,['--new']);assert.equal(now.env.EXTRA,'1');assert.equal(now.env.API_TOKEN,'[REDACTED]','null keeps the stored value');
 await f.ok('DELETE',`upstreams/${server.id}`);await until(()=>!alive(now.pid),'Deleting must end the process');
});

test('wrong passwords for a command are limited, and other changes keep working',async t=>{
 const f=await fixture(t),server=await f.add();
 const attempt=async(method:string,path:string,password:string)=>(await f.send(method as any,path,{name:'x',...f.launch,password})).statusCode;
 for(let i=0;i<8;i++)assert.equal(await attempt(i%2?'PATCH':'POST',i%2?`upstreams/${server.id}`:'upstreams','Wrong-password-123!'),403);
 assert.equal(await attempt('POST','upstreams',password),429);assert.equal(await attempt('PATCH',`upstreams/${server.id}`,password),429);
 assert.equal((await f.send('PATCH',`upstreams/${server.id}`,{name:'Renamed'})).statusCode,200);
});

test('the owner sees why a command fails, without its secrets',async t=>{
 const f=await fixture(t);
 const missing=await f.add({name:'Missing',command:'no-such-command-here'}),none=await f.send('POST',`upstreams/${missing.id}/refresh`);
 assert.equal(none.statusCode,502);assert.equal(none.json().error,'upstream_start_failed');assert.match(none.json().message,/Command not found: no-such-command-here/);
 const broken=await f.add({name:'Broken',args:[script,'--broken']}),failed=await f.send('POST',`upstreams/${broken.id}/refresh`);
 assert.match(failed.json().message,/Cannot log in with \[REDACTED\]/);assert.equal(failed.body.includes(secret),false);
 assert.equal(f.hub.db.prepare('SELECT status FROM upstream WHERE id=?').pluck().get(broken.id),'error');
});

test('commands survive key rotation and stay out of the exported configuration',async t=>{
 const f=await fixture(t),server=await f.add();await f.ok('POST',`upstreams/${server.id}/auto-approve-tools`,{trust_server:true});f.grantAll();
 const exported=exportConfig(f.hub);assert.deepEqual([exported.upstreams,exported.tools,exported.grants],[[],[],[]]);assert.equal(JSON.stringify(exported).includes(secret),false);
 assert.throws(()=>importConfig(f.hub,{...exported,profiles:[],upstreams:[{id:server.id,name:'x',url:'stdio://'+server.id,connection_id:null,allowed_private_ips:[],timeout_ms:1000}]}));
 await f.close();
 const {hub:_hub,config}=f,old=new Hub(join(f.dir,'hub.sqlite'),readFileSync(config.masterKeyFile),config);
 const nextKey=join(f.dir,'next.key');writeFileSync(nextKey,randomBytes(32),{mode:0o600});await rotateMasterKey(old,nextKey);
 const next=new Hub(join(f.dir,'hub.sqlite'),readFileSync(config.masterKeyFile),config);t.after(()=>next.close());
 const row=next.db.prepare('SELECT id,launch FROM upstream').get() as any;assert.equal(JSON.parse(next.open(row.launch,'launch:'+row.id)).env.API_TOKEN,secret);
});

test('secrets are redacted completely, longest first, and a cut never shows part of one',()=>{
 assert.equal(redactSecrets('one LONGSECRET and LONG',['LONG','LONGSECRET']),'one [REDACTED] and [REDACTED]');
 assert.equal(hideSecretTail('value LONGSE',['LONGSECRET']),'value ');
 assert.deepEqual(secretArgs(['--token=abcdefgh1','--password','pw-canary-1','-v','a'.repeat(32),'--path=/tmp/x']),['abcdefgh1','pw-canary-1','a'.repeat(32)]);
});

test('secret-looking arguments are redacted from tool output, as environment values are',async t=>{
 const f=await fixture(t),argument='arg-canary-123456';
 const server=await f.add({args:[script,`--token=${argument}`]});
 await f.ok('POST',`upstreams/${server.id}/auto-approve-tools`,{trust_server:true});f.grantAll();
 const result=await f.inspect(await f.connect());
 assert.ok(result.args.includes('--token=[REDACTED]'),JSON.stringify(result.args));
 assert.equal(JSON.stringify(result).includes(argument),false);
});

test('refresh does not start a disabled or stopped command server, and a delegated caller cannot re-enable it',async t=>{
 const f=await fixture(t),server=await f.add();
 await f.ok('POST',`upstreams/${server.id}/auto-approve-tools`,{trust_server:true});
 await f.ok('POST',`upstreams/${server.id}/disable`);
 const disabled=await f.send('POST',`upstreams/${server.id}/refresh`);
 assert.equal(disabled.statusCode,403);assert.match(disabled.json().message,/This MCP server is disabled/);
 const manager=await f.connect(['write']);
 const delegated=await manager.callTool({name:'wheremymcp_manage_server_auto_approve',arguments:{id:server.id,trust_server:true}}).catch(error=>({isError:true,error}));
 assert.equal(delegated.isError,true);
 assert.equal(f.hub.db.prepare('SELECT status FROM upstream WHERE id=?').pluck().get(server.id),'disabled');
 await f.ok('POST',`upstreams/${server.id}/approve`);
 const before=f.starts().length;
 await f.ok('POST','emergency-stop',{enabled:true});
 const stopped=await f.send('POST',`upstreams/${server.id}/refresh`);
 assert.equal(stopped.statusCode,403);assert.equal(stopped.json().message,'gateway_stopped');
 assert.equal(f.starts().length,before,'An emergency stop must not start a command');
 await f.ok('POST','emergency-stop',{enabled:false});
 await f.ok('POST',`upstreams/${server.id}/refresh`);
});

test('the saved-value placeholder keeps a stored variable and is never stored; unknown names and secret references are refused',async t=>{
 const f=await fixture(t),server=await f.add();
 const stored=()=>JSON.parse(f.hub.open(f.hub.db.prepare('SELECT launch FROM upstream WHERE id=?').pluck().get(server.id) as string,'launch:'+server.id));
 assert.equal((await f.send('PATCH',`upstreams/${server.id}`,{password,env:{API_TOKEN:savedValue,FIXTURE_LOG:null,EXTRA:'1'}})).statusCode,200);
 assert.equal(stored().env.API_TOKEN,secret);assert.equal(stored().env.EXTRA,'1');
 assert.equal((await f.send('PATCH',`upstreams/${server.id}`,{password,env:{NEW_ONE:savedValue,API_TOKEN:null,FIXTURE_LOG:null}})).statusCode,400,'A placeholder needs a stored name');
 assert.equal((await f.send('PATCH',`upstreams/${server.id}`,{password,env:{API_TOKEN:null,FIXTURE_LOG:null,NEW_ONE:null}})).statusCode,400,'Null needs a stored name too');
 assert.equal((await f.send('POST','upstreams',{name:'x',...f.launch,password,env:{API_TOKEN:savedValue}})).statusCode,400,'A new server has nothing to keep');
 const reference=await f.send('POST','upstreams',{name:'x',command:process.execPath,args:['${secret:TOKEN}'],env:{},password});
 assert.equal(reference.statusCode,400);assert.equal(reference.json().message,'secret_reference_unsupported');
 assert.equal(f.starts().length,0);assert.equal(stored().env.API_TOKEN,secret);
});

test('plain redaction helpers: overlaps are merged, arguments with userinfo or bearer values count, plain variables do not',()=>{
 assert.equal(redactSecrets('abcdefghij',['abcdefgh','cdefghij']),'[REDACTED]');
 assert.deepEqual(secretArgs(['https://user:pw-canary-12@example.com/mcp','Bearer tok-canary-123456']),['user:pw-canary-12','pw-canary-12','tok-canary-123456']);
 assert.deepEqual(metadataSecrets({command:'node',args:[],env:{TOOLSET:'save_note',API_TOKEN:'abcdefgh1234'}} as any),['abcdefgh1234']); // gitleaks:allow
});

test('owner auto-approve enables a disabled command server again; a plain refresh and a stopped gateway do not',async t=>{
 const f=await fixture(t),server=await f.add();
 await f.ok('POST',`upstreams/${server.id}/auto-approve-tools`,{trust_server:true});
 await f.ok('POST',`upstreams/${server.id}/disable`);
 assert.equal((await f.send('POST',`upstreams/${server.id}/refresh`)).statusCode,403,'A plain refresh does not start it');
 await f.ok('POST','emergency-stop',{enabled:true});
 assert.equal((await f.send('POST',`upstreams/${server.id}/auto-approve-tools`,{trust_server:true})).statusCode,403);
 await f.ok('POST','emergency-stop',{enabled:false});
 assert.equal((await f.ok('POST',`upstreams/${server.id}/auto-approve-tools`,{trust_server:true})).approved,3);
 assert.equal(f.hub.db.prepare('SELECT status FROM upstream WHERE id=?').pluck().get(server.id),'active');
});

test('plain variables may hold any text: a variable value named like a tool does not reject it',async t=>{
 const f=await fixture(t),server=await f.add({env:{TOOLSET:'save_note'}});
 assert.equal((await f.ok('POST',`upstreams/${server.id}/refresh`)).tools_count,3);
 assert.deepEqual(f.hub.db.prepare('SELECT name FROM tool WHERE upstream_id=? ORDER BY name').pluck().all(server.id),['crash','inspect','save_note']);
});

test('an edit of a disabled server keeps it disabled',async t=>{
 const f=await fixture(t);
 const remote=(await f.ok('POST','upstreams',{name:'Remote',url:'http://127.0.0.1:9/mcp',allowed_private_ips:['127.0.0.1']})).upstream;
 await f.ok('POST',`upstreams/${remote.id}/disable`);
 await f.ok('PATCH',`upstreams/${remote.id}`,{url:'http://127.0.0.1:10/mcp'});
 assert.deepEqual(f.hub.db.prepare('SELECT url,status FROM upstream WHERE id=?').get(remote.id),{url:'http://127.0.0.1:10/mcp',status:'disabled'});
});

test('stored previous metadata is redacted as well',async t=>{
 const f=await fixture(t),server=await f.add();
 await f.ok('POST',`upstreams/${server.id}/auto-approve-tools`,{trust_server:true});
 f.hub.db.prepare("UPDATE tool SET description=?,fingerprint='stale',approved_fingerprint='stale' WHERE upstream_id=? AND name='inspect'").run(`old text ${secret}`,server.id);
 await f.ok('POST',`upstreams/${server.id}/refresh`);
 const previous=String(f.hub.db.prepare("SELECT previous_metadata FROM tool WHERE upstream_id=? AND name='inspect'").pluck().get(server.id));
 assert.match(previous,/old text \[REDACTED\]/);assert.equal(previous.includes(secret),false);
});

test('a long log cut keeps a secret that straddles the cut hidden',async t=>{
 const f=await fixture(t),noisy=await f.add({name:'Noisy',args:[script,'--noisy']});
 const failed=await f.send('POST',`upstreams/${noisy.id}/refresh`);
 assert.equal(failed.statusCode,502);assert.match(failed.body,/\[REDACTED\]/);
 assert.equal(failed.body.includes('stdio-secret'),false);
});

test('a placeholder for a saved variable is refused as a command or an argument',async t=>{
 const f=await fixture(t),server=await f.add();
 assert.equal((await f.send('POST','upstreams',{name:'x',command:savedValue,password})).statusCode,400);
 assert.equal((await f.send('PATCH',`upstreams/${server.id}`,{args:[script,savedValue],password})).statusCode,400);
 assert.equal(f.starts().length,0);
});


test('errors for a changed server and for too many tools are plain messages',async t=>{
 const f=await fixture(t),server=await f.add();
 await f.ok('POST',`upstreams/${server.id}/auto-approve-tools`,{trust_server:true});
 const tool=f.hub.db.prepare('SELECT id FROM tool').pluck().get();
 await f.ok('PATCH',`upstreams/${server.id}`,{args:[script,'--many'],password});
 for(const [url,payload] of [[`upstreams/${server.id}/approve`,undefined],[`tools/${tool}/approve`,{risk:'read',enabled:true}]] as const){
  const refused=await f.send('POST',url,payload);
  assert.equal(refused.statusCode,403);assert.equal(refused.json().error,'live_refresh_required');assert.match(refused.json().message,/Use "Enable tools"/);
 }
 const many=await f.send('POST',`upstreams/${server.id}/refresh`);
 assert.equal(many.statusCode,502);assert.equal(many.json().error,'too_many_tools');assert.match(many.json().message,/more than 256 tools.*Reduce the server's toolset/);
 const manager=await f.connect(['read','write']);
 const delegated=((await manager.callTool({name:managementToolPrefix+'server_refresh',arguments:{id:server.id}})).content[0] as any).text;
 assert.deepEqual(Object.keys(JSON.parse(delegated)),['error','message','request_id']);assert.equal(JSON.parse(delegated).message,many.json().message);
});

test('requests, outbound calls and errors are logged with the request id, without secrets or error text',async t=>{
 const f=await fixture(t),parsed=()=>f.lines.map(line=>JSON.parse(line));
 const broken=await f.add({name:'Broken',args:[script,'--broken']});
 const failed=await f.send('POST',`upstreams/${broken.id}/refresh?token=query-canary`);
 assert.equal(failed.statusCode,502);assert.match(failed.body,/Cannot log in/);
 const id=failed.json().request_id,own=parsed().filter(line=>line.request_id===id);
 const {time,latency_ms,...error}=own.find(line=>line.event==='error');assert.ok(Date.parse(time));
 assert.deepEqual(error,{event:'error',request_id:id,method:'POST',route:'/api/v1/upstreams/:id/refresh',status:502,reason:'upstream_start_failed',cause:'start_failed',server_id:broken.id});
 assert.equal(own.find(line=>line.event==='request').status,502);
 assert.equal(own.find(line=>line.event==='upstream').outcome,'failure');
 assert.ok(parsed().some(line=>line.event==='stdio'&&line.state==='start_failed'&&line.server_id===broken.id));

 const server=await f.add();await f.ok('POST',`upstreams/${server.id}/auto-approve-tools`,{trust_server:true});
 f.grantAll();const client=await f.connect();await f.inspect(client,'argument-canary');
 const call=parsed().find(line=>line.operation==='tool_call');
 assert.equal(call.tool,'inspect');assert.equal(call.server_id,server.id);assert.equal(call.outcome,'success');
 await until(()=>parsed().some(line=>line.event==='request'&&line.route==='/mcp'&&line.request_id===call.request_id),'The call shares the id of its request');
 await f.ok('POST',`upstreams/${server.id}/disable`);
 await until(()=>parsed().some(line=>line.state==='exit'&&line.server_id===server.id),'Exit is logged');
 await f.app.inject({method:'GET',url:'/health/live'});
 assert.equal(parsed().some(line=>line.route==='/health/live'),false);

 t.mock.method(f.hub,'setting',()=>{throw new Error(`boom ${secret}\n    at ${secret}`);});
 const crashed=await f.send('GET','settings');assert.equal(crashed.statusCode,500);
 const internal=parsed().find(line=>line.event==='error'&&line.request_id===crashed.json().request_id);assert.equal(internal.error_class,'Error');assert.ok(internal.stack.length);
 assert.doesNotMatch(f.lines.join(''),new RegExp(`${secret}|query-canary|argument-canary|Cannot log in|boom|${password}|Bearer`));
});

test('lines anyone can produce are capped and counted, and a failing log never fails a request',async t=>{
 const f=await fixture(t);let now=Date.now();t.mock.method(Date,'now',()=>now);
 const requests=()=>f.lines.map(line=>JSON.parse(line)).filter(line=>line.event==='request');
 const before=requests().length;
 for(let i=0;i<70;i++)assert.equal((await f.app.inject({method:'GET',url:'/api/v1/clients',headers:{host:f.hub.config.origin.slice(7)}})).statusCode,403);
 assert.equal(requests().length-before,60);
 now+=60_000;await f.ok('GET','clients');assert.equal(requests().at(-1).dropped,10);
 let attempts=0;f.lines.push=()=>{attempts++;throw new Error('disk full');};
 await f.ok('GET','clients');await until(()=>attempts>0,'The sink was tried');
});

test('a blocked or slow outbound request has a safe reason, and callers see the same message as before',async t=>{
 const reason=async(url:string,policy:Parameters<typeof safeFetch>[2])=>{const error=await safeFetch(url,{},policy).then(()=>assert.fail('not refused'),(error:Error)=>error);assert.equal(error.message,'outbound_request_rejected');return safeReason(error);};
 assert.equal(await reason('https://127.0.0.1:1/',{}),'blocked_target');
 const silent=createServer(()=>{});await new Promise<void>(resolve=>silent.listen(0,'127.0.0.1',resolve));t.after(()=>{silent.closeAllConnections();silent.close();});
 assert.equal(await reason(`http://127.0.0.1:${(silent.address() as {port:number}).port}/`,{allowedPrivateIps:['127.0.0.1'],timeoutMs:100}),'outbound_timeout');
});
