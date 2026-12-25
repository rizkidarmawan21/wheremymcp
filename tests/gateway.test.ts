import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import Fastify from 'fastify';
import Database from 'better-sqlite3';
import {Server,createMcpHandler,ProtocolError} from '@modelcontextprotocol/server';
import {toNodeHandler} from '@modelcontextprotocol/node';
import {Client,StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {registerGateway,classifyRisk,compileSchema,compiledSchemaEntries} from '../src/gateway/index.js';
import {gatewayToolName} from '../src/names.js';

test('a tool schema compiles to one reused validator, so repeated calls do not grow Ajv memory',()=>{
  const parse=(text:string)=>JSON.parse(text) as Record<string,unknown>;
  const text='{"type":"object","properties":{"text":{"type":"string"}},"required":["text"]}';
  const validate=compileSchema(parse(text));
  assert.equal(compileSchema(parse(text)),validate,'an equal schema from a new parse must reuse the validator');
  assert.notEqual(compileSchema(parse('{"type":"object","properties":{"other":{"type":"number"}}}')),validate);
  assert.equal(validate({text:'x'}),true);assert.equal(validate({}),false);
});

async function fixture(t:any) {
 const db=new Database(':memory:');
 db.exec(`CREATE TABLE profile(id TEXT PRIMARY KEY); INSERT INTO profile VALUES('profile');
 CREATE TABLE client(id TEXT PRIMARY KEY,name TEXT,kind TEXT,profile_id TEXT,status TEXT,expires_at INTEGER,last_used INTEGER); INSERT INTO client VALUES('client','test','codex','profile','active',NULL,NULL);
 CREATE TABLE connection(id TEXT PRIMARY KEY,provider TEXT,alias TEXT,status TEXT,identity TEXT,scopes TEXT,credential TEXT,config TEXT,expires_at INTEGER,created_at INTEGER);
 CREATE TABLE upstream(id TEXT PRIMARY KEY,name TEXT,url TEXT,connection_id TEXT,status TEXT,allowed_private_ips TEXT,timeout_ms INTEGER,created_at INTEGER,write_policy TEXT NOT NULL DEFAULT 'approve');
 CREATE TABLE tool(id TEXT PRIMARY KEY,upstream_id TEXT,name TEXT,gateway_name TEXT UNIQUE,description TEXT,input_schema TEXT,annotations TEXT,fingerprint TEXT,approved_fingerprint TEXT,risk TEXT,enabled INTEGER,previous_metadata TEXT,UNIQUE(upstream_id,name));
 CREATE TABLE profile_grant(profile_id TEXT,tool_id TEXT,connection_id TEXT,action_class TEXT,PRIMARY KEY(profile_id,tool_id));
 CREATE TABLE approval(id TEXT PRIMARY KEY,client_id TEXT,tool_id TEXT,arguments_hash TEXT,expires_at INTEGER,used_at INTEGER);`);
 let annotations:Record<string,unknown>={readOnlyHint:true};let advertised=true;let beforeList:(()=>void)|undefined;
 let description='Echo';let calls=0;let delay=0;let replyText:string|undefined;let inputSchema:any={type:'object',properties:{text:{type:'string'}},required:['text'],additionalProperties:false};const authHeaders:string[]=[];const events:any[]=[];const settings=new Map();
 let httpStatus=200;let rpcError='';let toolName='echo';
 const handler=createMcpHandler(()=>{
  const server=new Server({name:'fake',version:'1'},{capabilities:{tools:{}}});
  server.setRequestHandler('tools/list',()=>{const hook=beforeList;beforeList=undefined;hook?.();return {tools:advertised?[{name:toolName,description,inputSchema,annotations}]:[]};});
  server.setRequestHandler('tools/call',async req=>{calls++;if(rpcError)throw new ProtocolError(-32000,rpcError);if(delay)await new Promise(resolve=>setTimeout(resolve,delay));return {content:[{type:'text',text:replyText??String(req.params.arguments?.text)}]};});return server;
 });
 const nodeHandler=toNodeHandler(handler);let oversized=false;const upstream=createServer((req,res)=>{authHeaders.push(req.headers.authorization??'');if(oversized){let body='';req.on('data',chunk=>{body+=chunk;});req.on('end',()=>{const {id,method}=JSON.parse(body||'{}');res.writeHead(200,{'content-type':'application/json'});res.end(method==='initialize'?'x'.repeat(1_100_000):JSON.stringify({jsonrpc:'2.0',id,error:{code:-32601,message:'Method not found'}}));});return;}if(httpStatus!==200){res.writeHead(httpStatus,{'content-type':'application/json'});res.end(JSON.stringify({error:'private-upstream-response-canary'}));return;}void nodeHandler(req,res);});
 await new Promise<void>(resolve=>upstream.listen(0,'127.0.0.1',resolve));
 const app=Fastify();
 const hub:any={db,config:{maxBodyBytes:65536,origin:'http://localhost'},open:(s:string)=>s,audit:(e:any)=>events.push(e),setting:(k:string)=>settings.get(k),setSetting:(k:string,v:string)=>settings.set(k,v),requireClient:(req:any)=>{if(req.headers.authorization!=='Bearer agent-secret')throw Object.assign(new Error('unauthorized'),{statusCode:401});const c=db.prepare('SELECT * FROM client WHERE id=?').get('client') as any;if(c.status!=='active')throw Object.assign(new Error('revoked'),{statusCode:401});return c;}};
 await registerGateway(app,hub,async req=>{if(req.headers['x-owner']!=='yes')throw Object.assign(new Error('forbidden'),{statusCode:403});});
 await app.listen({host:'127.0.0.1',port:0});
 t.after(async()=>{await app.close();await handler.close();upstream.closeAllConnections();await new Promise<void>(resolve=>upstream.close(()=>resolve()));db.close();});
 const api=async(method:string,path:string,body?:any)=>{const res=await app.inject({method:method as any,url:path,headers:{'x-owner':'yes'},payload:body});assert.ok(res.statusCode<300,res.body);return res.json();};
 const add=async(connection_id?:string)=>{const {upstream:u}=await api('POST','/api/v1/upstreams',{name:'same-name',url:`http://127.0.0.1:${(upstream.address() as any).port}/mcp`,allowed_private_ips:['127.0.0.1'],connection_id});await api('POST',`/api/v1/upstreams/${u.id}/refresh`);await api('POST',`/api/v1/upstreams/${u.id}/approve`);return u;};
 const client=async(mode:any='auto')=>{const c=new Client({name:'test',version:'1'},{versionNegotiation:{mode}});await c.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${(app.server.address() as any).port}/mcp`),{requestInit:{headers:{authorization:'Bearer agent-secret'}}}));t.after(()=>c.close());return c;};
 return {db,app,hub,api,add,client,settings,events,authHeaders,setHttpStatus:(value:number)=>{httpStatus=value;},beforeNextList:(callback:()=>void)=>{beforeList=callback;},setRpcError:(value:string)=>{rpcError=value;},setToolName:(value:string)=>{toolName=value;},setAnnotations:(value:Record<string,unknown>)=>{annotations=value;},setAdvertised:(value:boolean)=>{advertised=value;},setDelay:(n:number)=>{delay=n;},setReply:(s:string)=>{replyText=s;},setSchema:(schema:any)=>{inputSchema=schema;},getCalls:()=>calls,setOversized:(value:boolean)=>{oversized=value;},setDescription:(s:string)=>{description=s;}};
}

test('official modern and legacy clients obey deny-default, namespace, fresh grants and drift quarantine',async t=>{
 const f=await fixture(t);await f.add();await f.add();const {tools}=await f.api('GET','/api/v1/tools');
 assert.equal(tools.length,2);assert.notEqual(tools[0].gateway_name,tools[1].gateway_name);
 const modern=await f.client();const legacy=await f.client('legacy');assert.equal(modern.getProtocolEra(),'modern');assert.equal(modern.getNegotiatedProtocolVersion(),'2026-07-28');assert.equal(legacy.getProtocolEra(),'legacy');assert.equal(legacy.getNegotiatedProtocolVersion(),'2025-11-25');
 assert.equal((await modern.listTools()).tools.length,0);assert.equal((await legacy.listTools()).tools.length,0);
 for(const tool of tools){await f.api('POST',`/api/v1/tools/${tool.id}/approve`,{risk:'read',enabled:true});f.db.prepare('INSERT INTO profile_grant VALUES(?,?,NULL,?)').run('profile',tool.id,'read');}
 assert.equal((await modern.listTools()).tools.length,2);assert.equal((await legacy.listTools()).tools.length,2);
 assert.equal((await modern.callTool({name:tools[0].gateway_name,arguments:{text:'ok'}})).content[0]?.type,'text');
 await assert.rejects(modern.callTool({name:tools[0].gateway_name,arguments:{text:42}}));
 f.db.prepare('DELETE FROM profile_grant WHERE tool_id=?').run(tools[0].id);
 await assert.rejects(modern.callTool({name:tools[0].gateway_name,arguments:{text:'blocked'}}));assert.equal(f.getCalls(),1);
 f.setDescription('Changed instructions');await f.api('POST',`/api/v1/upstreams/${tools[1].upstream_id}/refresh`);
 assert.equal((await modern.listTools()).tools.length,0);
 const changed=(await f.api('GET','/api/v1/tools')).tools.find((x:any)=>x.id===tools[1].id);assert.equal(changed.enabled,0);assert.equal(changed.previous_metadata.description,'Echo');
 assert.ok(!JSON.stringify(f.events).includes('agent-secret'));
});

test('write approval is one-use, argument-bound and upstream receives only its credential',async t=>{
 const f=await fixture(t);f.db.prepare('INSERT INTO connection VALUES(?,?,?,?,?,?,?,?,?,?)').run('connection','bearer','account','active',null,'[]',JSON.stringify({secret:'provider-secret'}),'{}',null,Date.now());await f.add('connection');const tool=(await f.api('GET','/api/v1/tools')).tools[0];
 await f.api('POST',`/api/v1/tools/${tool.id}/approve`,{risk:'write',enabled:true});f.db.prepare('INSERT INTO profile_grant VALUES(?,?,?,?)').run('profile',tool.id,'connection','write');
 const c=await f.client();await assert.rejects(c.callTool({name:tool.gateway_name,arguments:{text:'x'}}));
 const {approval_id}=await f.api('POST','/api/v1/approvals',{client_id:'client',tool_id:tool.id,arguments:{text:'x'}});
 await assert.rejects(c.callTool({name:tool.gateway_name,arguments:{text:'y'},_meta:{unifymcp_approval_id:approval_id}}));
 await c.callTool({name:tool.gateway_name,arguments:{text:'x'},_meta:{unifymcp_approval_id:approval_id}});
 await assert.rejects(c.callTool({name:tool.gateway_name,arguments:{text:'x'},_meta:{unifymcp_approval_id:approval_id}}));assert.equal(f.getCalls(),1);
 assert.ok(f.authHeaders.every(h=>h==='Bearer provider-secret'));
 f.settings.set('emergency_stop','true');assert.equal((await c.listTools()).tools.length,0);await assert.rejects(c.callTool({name:tool.gateway_name,arguments:{text:'x'}}));
 f.settings.set('emergency_stop','false');f.db.prepare("UPDATE connection SET status='revoked'").run();assert.equal((await c.listTools()).tools.length,0);
 f.db.prepare("UPDATE client SET status='revoked'").run();await assert.rejects(c.listTools());
});


test('bounded calls reject overload, abort on emergency stop and never retry writes',async t=>{
 const f=await fixture(t);await f.add();const tool=(await f.api('GET','/api/v1/tools')).tools[0];
 await f.api('POST',`/api/v1/tools/${tool.id}/approve`,{risk:'write',enabled:true});f.db.prepare('INSERT INTO profile_grant VALUES(?,?,NULL,?)').run('profile',tool.id,'write');
 const c=await f.client();const {approval_id}=await f.api('POST','/api/v1/approvals',{client_id:'client',tool_id:tool.id,arguments:{text:'x'}});
 f.setDelay(250);const pending=c.callTool({name:tool.gateway_name,arguments:{text:'x'},_meta:{unifymcp_approval_id:approval_id}});
 while(f.getCalls()===0)await new Promise(resolve=>setTimeout(resolve,5));
 await assert.rejects(c.callTool({name:tool.gateway_name,arguments:{text:'x'},_meta:{unifymcp_approval_id:approval_id}}));
 f.settings.set('emergency_stop','true');await assert.rejects(pending);assert.equal(f.getCalls(),1);
 f.settings.set('emergency_stop','false');f.setDelay(0);await assert.rejects(c.callTool({name:tool.gateway_name,arguments:{text:'x'},_meta:{unifymcp_approval_id:approval_id}}));assert.equal(f.getCalls(),1);
});

test('metadata and output limits, secret redaction, Origin and owner guards',async t=>{
 const f=await fixture(t);f.db.prepare('INSERT INTO connection VALUES(?,?,?,?,?,?,?,?,?,?)').run('connection','bearer','account','active',null,'[]',JSON.stringify({secret:'provider-secret'}),'{}',null,Date.now());await f.add('connection');const tool=(await f.api('GET','/api/v1/tools')).tools[0];
 await f.api('POST',`/api/v1/tools/${tool.id}/approve`,{risk:'read',enabled:true});f.db.prepare('INSERT INTO profile_grant VALUES(?,?,?,?)').run('profile',tool.id,'connection','read');const c=await f.client();
 f.setReply('upstream provider-secret / agent-secret');const result=await c.callTool({name:tool.gateway_name,arguments:{text:'x'}});assert.equal((result.content[0] as any).text,'upstream [REDACTED] / [REDACTED]');
 f.setReply('x'.repeat(1_100_000));await assert.rejects(c.callTool({name:tool.gateway_name,arguments:{text:'x'}}));assert.equal(f.getCalls(),2);
 assert.equal((await f.app.inject({method:'GET',url:'/api/v1/tools',headers:{authorization:'Bearer agent-secret'}})).statusCode,403);
 assert.equal((await f.app.inject({method:'POST',url:'/mcp',headers:{authorization:'Bearer agent-secret',origin:'https://evil.example'},payload:{jsonrpc:'2.0',id:1,method:'tools/list'}})).statusCode,403);
 f.setSchema({type:'object',properties:{text:{type:'string',pattern:'(a+)+$'}}});const refresh=await f.app.inject({method:'POST',url:`/api/v1/upstreams/${tool.upstream_id}/refresh`,headers:{'x-owner':'yes'}});assert.equal(refresh.statusCode,502);
 assert.equal((await c.listTools()).tools.length,0);
 assert.ok(!JSON.stringify(f.events).includes('provider-secret'));
});


test('native provider adapters retain namespace, deny-default, approval and invocation policy',async t=>{
 const f=await fixture(t);f.db.prepare('INSERT INTO connection VALUES(?,?,?,?,?,?,?,?,?,?)').run('native-account','github','work','active',null,'[]',JSON.stringify({secret:'native-secret'}),'{}',null,Date.now());
 let calls=0;f.hub.nativeTools=async()=>[{name:'create_issue',description:'Create an issue',inputSchema:{type:'object',properties:{title:{type:'string'}},required:['title'],additionalProperties:false}}];
 f.hub.nativeCall=async(connection:string,name:string,args:any,signal:AbortSignal)=>{assert.equal(connection,'native-account');assert.equal(name,'create_issue');assert.equal(signal.aborted,false);calls++;return {content:[{type:'text',text:args.title}]};};
 f.db.prepare('INSERT INTO upstream(id,name,url,connection_id,status,allowed_private_ips,timeout_ms,created_at) VALUES(?,?,?,?,?,?,?,?)').run('native-upstream','GitHub work','native://github/native-account','native-account','registered','[]',1000,Date.now());
 await f.api('POST','/api/v1/upstreams/native-upstream/refresh');await f.api('POST','/api/v1/upstreams/native-upstream/approve');const tool=(await f.api('GET','/api/v1/tools')).tools[0];
 const c=await f.client();assert.equal((await c.listTools()).tools.length,0);
 await f.api('POST',`/api/v1/tools/${tool.id}/approve`,{risk:'write',enabled:true});f.db.prepare('INSERT INTO profile_grant VALUES(?,?,?,?)').run('profile',tool.id,'native-account','write');
 const {approval_id}=await f.api('POST','/api/v1/approvals',{client_id:'client',tool_id:tool.id,arguments:{title:'test'}});await c.callTool({name:tool.gateway_name,arguments:{title:'test'},_meta:{unifymcp_approval_id:approval_id}});assert.equal(calls,1);
 f.db.prepare("UPDATE connection SET status='revoked' WHERE id='native-account'").run();await assert.rejects(c.callTool({name:tool.gateway_name,arguments:{title:'test'},_meta:{unifymcp_approval_id:approval_id}}));assert.equal(calls,1);
});

test('gateway routes integrate with the production Hub schema, client auth and audit',async t=>{
 const {Hub,hashToken}=await import('../src/core.js');const {loadConfig}=await import('../src/config.js');const {randomBytes}=await import('node:crypto');
 const hub=new Hub(':memory:',randomBytes(32),loadConfig({}));const app=Fastify();t.after(async()=>{await app.close();hub.close();});
 const profile=(hub.db.prepare('SELECT id FROM profile WHERE is_default=1').get() as any).id;
 hub.db.prepare('INSERT INTO client(id,name,kind,profile_id,token_hash,status,created_at) VALUES(?,?,?,?,?,?,?)').run('real-client','Real','codex',profile,hashToken('real-client-token'),'active',Date.now());
 hub.db.prepare('INSERT INTO connection(id,provider,alias,status,credential,created_at) VALUES(?,?,?,?,?,?)').run('real-connection','github','work','connected',hub.seal(JSON.stringify({secret:'stored-encrypted'}),'connection:real-connection'),Date.now());
 hub.db.prepare('INSERT INTO upstream(id,name,url,connection_id,status,allowed_private_ips,timeout_ms,created_at) VALUES(?,?,?,?,?,?,?,?)').run('real-upstream','Native','native://github/real-connection','real-connection','registered','[]',1000,Date.now());
 (hub as any).nativeTools=async()=>[{name:'read',description:'Read',inputSchema:{type:'object',properties:{},additionalProperties:false}}];(hub as any).nativeCall=async()=>({content:[{type:'text',text:'verified'}]});
 await registerGateway(app,hub,async()=>{});await app.listen({host:'127.0.0.1',port:0});
 let response=await app.inject({method:'POST',url:'/api/v1/upstreams/real-upstream/refresh'});assert.equal(response.statusCode,200,response.body);
 response=await app.inject({method:'POST',url:'/api/v1/upstreams/real-upstream/approve'});assert.equal(response.statusCode,200,response.body);
 const tool=(hub.db.prepare('SELECT * FROM tool').get() as any);response=await app.inject({method:'POST',url:`/api/v1/tools/${tool.id}/approve`,payload:{risk:'read',enabled:true}});assert.equal(response.statusCode,200,response.body);
 hub.db.prepare('INSERT INTO profile_grant VALUES(?,?,?,?)').run(profile,tool.id,'real-connection','read');
 const client=new Client({name:'real',version:'1'},{versionNegotiation:{mode:'auto'}});t.after(()=>client.close());await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${(app.server.address() as any).port}/mcp`),{requestInit:{headers:{authorization:'Bearer real-client-token'}}}));
 assert.equal((await client.listTools()).tools.length,1);assert.equal((await client.callTool({name:tool.gateway_name,arguments:{}})).content[0]?.type,'text');
 assert.ok((hub.db.prepare('SELECT COUNT(*) AS n FROM audit_event').get() as any).n>=4);
});

test('a live refresh replaces metadata an imported file supplied, and drops the file risk and grants',async t=>{
 const f=await fixture(t);const upstream=await f.add();const tool=(await f.api('GET','/api/v1/tools')).tools[0];
 const live=f.db.prepare('SELECT description,annotations FROM tool WHERE id=?').get(tool.id) as {description:string;annotations:string};
 // An imported file can hold metadata that differs from the live server, with a read risk.
 f.db.prepare("UPDATE tool SET description='Edited imported description',annotations=?,risk='read',enabled=0,approved_fingerprint=NULL WHERE id=?").run(JSON.stringify({readOnlyHint:true}),tool.id);
 f.db.prepare('INSERT INTO profile_grant VALUES(?,?,NULL,?)').run('profile',tool.id,'read');f.settings.set('import_requires_refresh:'+upstream.id,'true');f.settings.set('import_pending:'+upstream.id,'true');
 await f.api('POST',`/api/v1/upstreams/${upstream.id}/refresh`);
 const after=f.db.prepare('SELECT description,annotations,risk,enabled FROM tool WHERE id=?').get(tool.id) as {description:string;annotations:string;risk:string;enabled:number};
 assert.equal(after.description,live.description);assert.equal(after.annotations,live.annotations);
 assert.equal(after.risk,'unreviewed','the file-chosen risk must not survive the live refresh');assert.equal(after.enabled,0);
 assert.equal(f.db.prepare('SELECT count(*) FROM profile_grant WHERE tool_id=?').pluck().get(tool.id),0);
 assert.notEqual(f.settings.get('import_requires_refresh:'+upstream.id),'true');
});

test('the validator cache stays bounded when many distinct schemas are compiled',()=>{
 for(let i=0;i<600;i++)compileSchema({type:'object',properties:{[`p${i}`]:{type:'string'}}});
 assert.ok(compiledSchemaEntries()<=512,`validator entries ${compiledSchemaEntries()} must stay bounded`);
});

test('a schema that fails to compile is refused and leaves the validator caches usable and bounded',()=>{
 for(let i=0;i<600;i++)assert.throws(()=>compileSchema({type:'object',properties:{[`bad${i}`]:{type:'nonexistent'}}}));
 assert.ok(compiledSchemaEntries()<=512,`validator entries ${compiledSchemaEntries()} must stay bounded`);
 assert.equal(compileSchema({type:'object'})({}),true);
});

test('a server edit that is not an import keeps the reviewed risk and grants through a live refresh',async t=>{
 const f=await fixture(t);const upstream=await f.add();const tool=(await f.api('GET','/api/v1/tools')).tools[0];
 await f.api('POST',`/api/v1/tools/${tool.id}/approve`,{risk:'write',enabled:true});f.db.prepare('INSERT INTO profile_grant VALUES(?,?,NULL,?)').run('profile',tool.id,'write');
 f.settings.set('import_requires_refresh:'+upstream.id,'true');
 await f.api('POST',`/api/v1/upstreams/${upstream.id}/refresh`);
 assert.equal(f.db.prepare('SELECT risk FROM tool WHERE id=?').pluck().get(tool.id),'write');
 assert.equal(f.db.prepare('SELECT count(*) FROM profile_grant WHERE tool_id=?').pluck().get(tool.id),1);
 assert.notEqual(f.settings.get('import_requires_refresh:'+upstream.id),'true');
});

test('an imported file loses its risk and grants on the first live refresh even when the metadata matches',async t=>{
 const f=await fixture(t);const upstream=await f.add();const tool=(await f.api('GET','/api/v1/tools')).tools[0];
 f.db.prepare("UPDATE tool SET risk='read',enabled=0,approved_fingerprint=NULL WHERE id=?").run(tool.id);
 f.db.prepare('INSERT INTO profile_grant VALUES(?,?,NULL,?)').run('profile',tool.id,'read');
 f.settings.set('import_requires_refresh:'+upstream.id,'true');f.settings.set('import_pending:'+upstream.id,'true');
 await f.api('POST',`/api/v1/upstreams/${upstream.id}/refresh`);
 assert.equal(f.db.prepare('SELECT risk FROM tool WHERE id=?').pluck().get(tool.id),'unreviewed');
 assert.equal(f.db.prepare('SELECT count(*) FROM profile_grant WHERE tool_id=?').pluck().get(tool.id),0);
});

test('a tool that an imported file lists but the live server no longer has loses its file fingerprint, risk and grants',async t=>{
 const f=await fixture(t);const upstream=await f.add();
 f.db.prepare("INSERT INTO tool(id,upstream_id,name,gateway_name,description,input_schema,annotations,fingerprint,approved_fingerprint,risk,enabled) VALUES(?,?,?,?,?,?,?,?,NULL,?,0)").run('gone',upstream.id,'gone','gone','','{}','{}','file-fingerprint','read');
 f.db.prepare('INSERT INTO profile_grant VALUES(?,?,NULL,?)').run('profile','gone','read');
 f.settings.set('import_requires_refresh:'+upstream.id,'true');f.settings.set('import_pending:'+upstream.id,'true');
 await f.api('POST',`/api/v1/upstreams/${upstream.id}/refresh`);
 const after=f.db.prepare("SELECT risk,fingerprint,enabled FROM tool WHERE id='gone'").get() as {risk:string;fingerprint:string;enabled:number};
 assert.deepEqual({...after},{risk:'unreviewed',fingerprint:'',enabled:0});
 assert.equal(f.db.prepare("SELECT count(*) FROM profile_grant WHERE tool_id='gone'").pluck().get(),0);
});

test('imported upstreams cannot approve or execute until successful live rediscovery',async t=>{
 const f=await fixture(t);const upstream=await f.add();const tool=(await f.api('GET','/api/v1/tools')).tools[0];await f.api('POST',`/api/v1/tools/${tool.id}/approve`,{risk:'read',enabled:true});f.db.prepare('INSERT INTO profile_grant VALUES(?,?,NULL,?)').run('profile',tool.id,'read');
 const c=await f.client();f.settings.set('import_requires_refresh:'+upstream.id,'true');assert.equal((await c.listTools()).tools.length,0);
 for(const [url,payload] of [[`/api/v1/upstreams/${upstream.id}/approve`,undefined],[`/api/v1/tools/${tool.id}/approve`,{risk:'read',enabled:true}]] as const){const res=await f.app.inject({method:'POST',url,headers:{'x-owner':'yes'},payload});assert.equal(res.statusCode,403);}
 await assert.rejects(c.callTool({name:tool.gateway_name,arguments:{text:'x'}}));assert.equal(f.getCalls(),0);
 await f.api('POST',`/api/v1/upstreams/${upstream.id}/refresh`);assert.notEqual(f.settings.get('import_requires_refresh:'+upstream.id),'true');assert.equal((await c.listTools()).tools.length,1);
});

test('tool listing carries upstream name and status so review screens show exact state',async t=>{
 const f=await fixture(t);await f.add();
 const tools=(await f.api('GET','/api/v1/tools')).tools;
 assert.equal(tools[0].upstream_name,'same-name');
 assert.equal(tools[0].upstream_status,'active');
});


test('bulk tool approval requires owner trust, uses conservative hint classification, and never grants client access',async t=>{
 const f=await fixture(t);const u=await f.add(),other=await f.add();const path=`/api/v1/upstreams/${u.id}/auto-approve-tools`;
 assert.equal((await f.app.inject({method:'POST',url:path,payload:{trust_server:true}})).statusCode,403);
 assert.equal((await f.app.inject({method:'POST',url:path,headers:{'x-owner':'yes'},payload:{}})).statusCode,400);
 const result=await f.api('POST',path,{trust_server:true});assert.equal(result.approved,1);assert.equal(result.risk_counts.read,1);
 let tool=(await f.api('GET','/api/v1/tools')).tools.find((tool:any)=>tool.upstream_id===u.id);
 assert.equal(tool.enabled,1);assert.equal(tool.risk,'read');assert.equal(tool.approved_fingerprint,tool.fingerprint);
 assert.equal(f.db.prepare('SELECT count(*) FROM profile_grant').pluck().get(),0);
 assert.equal((await (await f.client()).listTools()).tools.length,0);
 assert.equal((await f.api('GET','/api/v1/tools')).tools.find((tool:any)=>tool.upstream_id===other.id).enabled,0,'Other servers remain untouched');
 f.setAnnotations({});await f.api('POST',path,{trust_server:true});tool=(await f.api('GET','/api/v1/tools')).tools.find((tool:any)=>tool.upstream_id===u.id);assert.equal(tool.risk,'write');
 f.db.prepare('INSERT INTO profile_grant VALUES(?,?,NULL,?)').run('profile',tool.id,'write');
 await assert.rejects((await f.client()).callTool({name:tool.gateway_name,arguments:{text:'needs-approval'}}));assert.equal(f.getCalls(),0);
 f.setAnnotations({readOnlyHint:true,destructiveHint:true});await f.api('POST',path,{trust_server:true});assert.equal((await f.api('GET','/api/v1/tools')).tools.find((tool:any)=>tool.upstream_id===u.id).risk,'delete');
 f.setDescription('Changed metadata');await f.api('POST',`/api/v1/upstreams/${u.id}/refresh`);assert.equal((await f.api('GET','/api/v1/tools')).tools.find((tool:any)=>tool.upstream_id===u.id).enabled,0,'Future changes still require explicit approval');
 f.setAdvertised(false);assert.equal((await f.app.inject({method:'POST',url:path,headers:{'x-owner':'yes'},payload:{trust_server:true}})).statusCode,409);
 assert.equal((await f.api('GET','/api/v1/tools')).tools.find((tool:any)=>tool.upstream_id===u.id).enabled,0,'Removed tools must never be resurrected by bulk approval');
});


test('bulk approval refuses stale discovery when the server configuration changes in flight',async t=>{
 const f=await fixture(t),u=await f.add();
 f.beforeNextList(()=>{f.db.prepare("UPDATE upstream SET url='https://example.com/changed',status='registered' WHERE id=?").run(u.id);f.settings.set('import_requires_refresh:'+u.id,'true');});
 const response=await f.app.inject({method:'POST',url:`/api/v1/upstreams/${u.id}/auto-approve-tools`,headers:{'x-owner':'yes'},payload:{trust_server:true}});
 assert.equal(response.statusCode,502);
 assert.equal(f.settings.get('import_requires_refresh:'+u.id),'true');
 assert.equal(f.db.prepare('SELECT count(*) FROM tool WHERE upstream_id=? AND enabled=1').pluck().get(u.id),0);
 assert.equal(f.db.prepare('SELECT status FROM upstream WHERE id=?').pluck().get(u.id),'error');
});

test('JSON Schema 2020-12 discovery, invocation and write approvals enforce the declared dialect',async t=>{
 const f=await fixture(t);
 f.setSchema({$schema:'https://json-schema.org/draft/2020-12/schema',type:'object',$defs:{text:{type:'string',minLength:1}},properties:{text:{$ref:'#/$defs/text'}},required:['text'],unevaluatedProperties:false});
 const u=await f.add();let tool=(await f.api('GET','/api/v1/tools')).tools[0];
 await f.api('POST',`/api/v1/tools/${tool.id}/approve`,{risk:'read',enabled:true});
 f.db.prepare('INSERT INTO profile_grant VALUES(?,?,NULL,?)').run('profile',tool.id,'read');
 const client=await f.client();await assert.rejects(client.callTool({name:tool.gateway_name,arguments:{text:'ok',extra:true}}));assert.equal(f.getCalls(),0);
 assert.equal((await client.callTool({name:tool.gateway_name,arguments:{text:'ok'}})).content[0]?.type,'text');
 f.setAnnotations({});await f.api('POST',`/api/v1/upstreams/${u.id}/auto-approve-tools`,{trust_server:true});
 tool=(await f.api('GET','/api/v1/tools')).tools[0];f.db.prepare("UPDATE profile_grant SET action_class='write'").run();
 const invalid=await f.app.inject({method:'POST',url:'/api/v1/approvals',headers:{'x-owner':'yes'},payload:{client_id:'client',tool_id:tool.id,arguments:{text:'ok',extra:true}}});assert.equal(invalid.statusCode,400);
 const approval=await f.api('POST','/api/v1/approvals',{client_id:'client',tool_id:tool.id,arguments:{text:'ok'}});
 await client.callTool({name:tool.gateway_name,arguments:{text:'ok'},_meta:{wheremymcp_approval_id:approval.approval_id}});assert.equal(f.getCalls(),2);
});


test('upstream HTTP authentication failures become safe actionable discovery codes',async t=>{
 for(const status of [401,403]){
  const f=await fixture(t),u=await f.add();f.setHttpStatus(status);
  const result=await f.app.inject({method:'POST',url:`/api/v1/upstreams/${u.id}/auto-approve-tools`,headers:{'x-owner':'yes'},payload:{trust_server:true}});
  assert.equal(result.statusCode,403,result.body);assert.equal(result.json().message,'upstream_auth_required');assert.equal(result.body.includes('private-upstream-response-canary'),false);
 }
});


const ready=async(f:any,risk:string,policy?:string)=>{
 const u=await f.add(),tool=(await f.api('GET','/api/v1/tools')).tools.find((row:any)=>row.upstream_id===u.id);
 await f.api('POST',`/api/v1/tools/${tool.id}/approve`,{risk,enabled:true});f.db.prepare('INSERT INTO profile_grant VALUES(?,?,NULL,?)').run('profile',tool.id,risk);
 if(policy)await f.api('PATCH',`/api/v1/upstreams/${u.id}`,{write_policy:policy});
 return {u,tool,status:()=>f.db.prepare('SELECT status FROM upstream WHERE id=?').pluck().get(u.id)};
};
const codeOf=async(call:Promise<unknown>)=>{try{await call;}catch(error){return (error as any).data?.code;}return 'success';};

test('trusted servers run writes and deletes directly, and approve keeps asking for both',async t=>{
 const f=await fixture(t),{u,tool,status}=await ready(f,'write'),c=await f.client(),call=()=>c.callTool({name:tool.gateway_name,arguments:{text:'x'}});
 assert.equal(await codeOf(call()),'approval_required');assert.equal(f.getCalls(),0);
 await f.api('PATCH',`/api/v1/upstreams/${u.id}`,{write_policy:'allow'});assert.equal(status(),'active','Policy edits must not take the server out of service');
 assert.equal(await codeOf(call()),'success');assert.equal(f.getCalls(),1);
 const unneeded=await f.app.inject({method:'POST',url:'/api/v1/approvals',headers:{'x-owner':'yes'},payload:{client_id:'client',tool_id:tool.id,arguments:{text:'x'}}});assert.match(unneeded.body,/approval_not_required/);
 await f.api('POST',`/api/v1/tools/${tool.id}/approve`,{risk:'delete',enabled:true});f.db.prepare("UPDATE profile_grant SET action_class='delete'").run();
 assert.equal(await codeOf(call()),'success','On an allow server a delete runs at once');assert.equal(f.getCalls(),2);
 assert.ok(f.events.some((event:any)=>event.action==='tool.run_direct'&&event.resource===tool.id&&event.detail==='write_policy_allow'),'a direct delete is audited as such');
 await f.api('PATCH',`/api/v1/upstreams/${u.id}`,{write_policy:'approve'});
 assert.equal(await codeOf(call()),'approval_required');assert.equal(f.getCalls(),2);
 const {approval_id}=await f.api('POST','/api/v1/approvals',{client_id:'client',tool_id:tool.id,arguments:{text:'x'}});
 assert.equal(await codeOf(c.callTool({name:tool.gateway_name,arguments:{text:'x'},_meta:{wheremymcp_approval_id:approval_id}})),'success');
 assert.ok(f.events.some((event:any)=>event.action==='approval.use'&&event.detail==='approved_in_dashboard'),'an approved delete keeps its own audit entry');
 assert.ok(!f.events.some((event:any)=>event.action==='tool.run_direct'&&event.resource===tool.id&&event.latency_ms===undefined&&event.detail!=='write_policy_allow'));
 await f.api('PATCH',`/api/v1/upstreams/${u.id}`,{write_policy:'allow'});
 const moved=await f.api('PATCH',`/api/v1/upstreams/${u.id}`,{url:u.url+'?'.replace('?','/'),allowed_private_ips:['127.0.0.1']});
 assert.equal(moved.upstream.write_policy,'approve','A new endpoint must not inherit trust');assert.equal(moved.upstream.status,'registered');
});

test('a delete on an allow server stops at an emergency stop or a revoked grant, and a rebind returns it to approve',async t=>{
 const f=await fixture(t),{u,tool}=await ready(f,'delete','allow'),c=await f.client(),call=()=>c.callTool({name:tool.gateway_name,arguments:{text:'x'}});
 assert.equal(await codeOf(call()),'success');assert.equal(f.getCalls(),1);
 f.settings.set('emergency_stop','true');assert.equal(await codeOf(call()),'gateway_stopped');assert.equal(f.getCalls(),1);
 f.settings.set('emergency_stop','false');
 f.db.prepare('DELETE FROM profile_grant WHERE tool_id=?').run(tool.id);assert.notEqual(await codeOf(call()),'success');assert.equal(f.getCalls(),1);
 f.db.prepare('INSERT INTO profile_grant VALUES(?,?,NULL,?)').run('profile',tool.id,'delete');
 assert.equal(await codeOf(call()),'success');assert.equal(f.getCalls(),2);
 const moved=await f.api('PATCH',`/api/v1/upstreams/${u.id}`,{url:u.url+'/',allowed_private_ips:['127.0.0.1']});
 assert.equal(moved.upstream.write_policy,'approve','A rebound server starts at approve again');assert.equal(moved.upstream.status,'registered');
 assert.equal(await codeOf(call()),'tool_unavailable','A rebound server is paused until it is enabled again');assert.equal(f.getCalls(),2);
});


test('a policy change to approve during connection setup stops the write',async t=>{
 const f=await fixture(t);f.db.prepare('INSERT INTO connection VALUES(?,?,?,?,?,?,?,?,?,?)').run('connection','bearer','a','active',null,'[]','{}','{}',null,0);
 const {u,tool}=await ready(f,'write','allow');f.db.prepare("UPDATE upstream SET connection_id='connection'").run();f.db.prepare("UPDATE profile_grant SET connection_id='connection'").run();
 f.hub.resolveConnectionCredential=async()=>{f.db.prepare("UPDATE upstream SET write_policy='approve' WHERE id=?").run(u.id);return {secret:'s'};};
 const c=await f.client();assert.equal(await codeOf(c.callTool({name:tool.gateway_name,arguments:{text:'x'}})),'approval_required');assert.equal(f.getCalls(),0);
});

test('bulk approval sets write policy only when asked and recognises destructive names',async t=>{
 const f=await fixture(t);f.setAnnotations({});f.setToolName('deleteNote');const u=await f.add(),path=`/api/v1/upstreams/${u.id}/auto-approve-tools`,policy=()=>f.db.prepare('SELECT write_policy FROM upstream WHERE id=?').pluck().get(u.id);
 assert.equal((await f.api('POST',path,{trust_server:true})).risk_counts.delete,1);assert.equal(policy(),'approve');
 await f.api('POST',path,{trust_server:true,allow_writes:true});assert.equal(policy(),'allow');
 await f.api('POST',path,{trust_server:true});assert.equal(policy(),'allow');
 await f.api('POST',path,{trust_server:true,allow_writes:false});assert.equal(policy(),'approve');
 assert.equal(classifyRisk('repo.remove-file',{}),'delete');assert.equal(classifyRisk('HTTPPurge',{}),'delete');
 assert.equal(classifyRisk('undeleted_list',{}),'write');assert.equal(classifyRisk('delete_note',{destructiveHint:false}),'write');assert.equal(classifyRisk('delete_log',{readOnlyHint:true}),'read');
});

test('eight calls run in parallel on one server and the ninth is told to retry',async t=>{
 const f=await fixture(t),{tool,u}=await ready(f,'read'),c=await f.client();f.setDelay(400);
 const codes=await Promise.all(Array.from({length:9},(_,i)=>codeOf(c.callTool({name:tool.gateway_name,arguments:{text:String(i)}}))));
 assert.deepEqual(codes.sort(),['server_busy',...Array(8).fill('success')]);
 const slow=codeOf(c.callTool({name:tool.gateway_name,arguments:{text:'slow'}}));await f.api('POST',`/api/v1/upstreams/${u.id}/refresh`);assert.equal(await slow,'success','Discovery must not block running calls');
});

test('outages pause a server briefly and recover without owner action',async t=>{
 const f=await fixture(t),{tool,u,status}=await ready(f,'read'),c=await f.client(),call=()=>codeOf(c.callTool({name:tool.gateway_name,arguments:{text:'x'}}));
 f.setRpcError('Note not found');for(let i=0;i<6;i++)assert.equal(await call(),'upstream_error');f.setRpcError('');
 assert.equal(await call(),'success','Answers with an error mean the server is alive');
 f.setHttpStatus(500);for(let i=0;i<5;i++)assert.equal(await call(),'server_unavailable');
 assert.equal(f.events.filter((e:any)=>e.action==='upstream.circuit_open').at(-1)?.principal,'gateway','the pause is recorded under the gateway bucket, not owner');
 assert.equal((await f.app.inject({method:'POST',url:`/api/v1/upstreams/${u.id}/refresh`,headers:{'x-owner':'yes'}})).statusCode,502);
 assert.equal(status(),'active');f.setHttpStatus(200);const before=f.authHeaders.length;assert.equal(await call(),'server_unavailable');assert.equal(f.authHeaders.length,before,'A paused server must not be contacted');
 const real=Date.now;t.after(()=>{Date.now=real;});Date.now=()=>real()+31_000;assert.equal(await call(),'success');Date.now=real;assert.equal(await call(),'success');
 f.setHttpStatus(401);assert.equal(await call(),'server_auth_required');assert.equal(status(),'active');
});

test('an oversized initialize reply counts as an outage and pauses the server',async t=>{
 const f=await fixture(t),{tool}=await ready(f,'read'),c=await f.client(),call=()=>codeOf(c.callTool({name:tool.gateway_name,arguments:{text:'x'}}));
 f.setOversized(true);for(let i=0;i<5;i++)assert.equal(await call(),'server_unavailable');
 assert.ok(f.events.some((e:any)=>e.action==='upstream.circuit_open'));
});

test('call failures carry safe codes, and uncertain writes say so',async t=>{
 const f=await fixture(t);f.db.prepare('INSERT INTO connection VALUES(?,?,?,?,?,?,?,?,?,?)').run('connection','bearer','a','active',null,'[]',JSON.stringify({secret:'provider-secret'}),'{}',null,0);
 await f.add('connection');const tool=(await f.api('GET','/api/v1/tools')).tools[0];await f.api('POST',`/api/v1/tools/${tool.id}/approve`,{risk:'write',enabled:true});f.db.prepare('INSERT INTO profile_grant VALUES(?,?,?,?)').run('profile',tool.id,'connection','write');
 await f.api('PATCH',`/api/v1/upstreams/${tool.upstream_id}`,{write_policy:'allow',timeout_ms:300});const c=await f.client(),call=(args:any={text:'x'},name=tool.gateway_name)=>c.callTool({name,arguments:args});
 assert.equal(await codeOf(call({},'missing__tool')),'tool_unavailable');
 await assert.rejects(call({text:'x','private-canary':1}),(error:any)=>error.data.code==='invalid_arguments'&&!error.message.includes('private-canary'));
 f.setRpcError('Rejected provider-secret');await assert.rejects(call(),(error:any)=>error.data.code==='upstream_error'&&/Rejected \[REDACTED\]/.test(error.message));f.setRpcError('');
 f.setDelay(600);assert.equal(await codeOf(call()),'outcome_unknown');assert.equal(f.db.prepare('SELECT status FROM upstream').pluck().get(),'active');f.setDelay(0);
 f.settings.set('emergency_stop','true');assert.equal(await codeOf(call()),'gateway_stopped');
 assert.ok(f.events.some((event:any)=>event.action==='tool.call'&&event.detail==='outcome_unknown'));assert.ok(!JSON.stringify(f.events).includes('provider-secret'));
});

test('gateway tool names are readable, bounded, unique and never shadow management tools',()=>{
 const used=new Set<string>(),name=(id:string,server:string,tool:string)=>{const value=gatewayToolName(id,server,tool,candidate=>used.has(candidate));used.add(value);assert.match(value,/^[A-Za-z0-9_-]{1,47}$/);return value;};
 assert.equal(name('1','GitHub (work)','create_issue'),'github_work__create_issue');
 assert.match(name('2','GitHub work','create_issue'),/^github_work__create_issue_[a-f0-9]{6}$/);
 assert.equal(name('1','Docs','a.b'),'docs__a_b');assert.match(name('1','Docs','a_b'),/^docs__a_b_[a-f0-9]{6}$/);
 assert.match(name('1','Docs','x'.repeat(128)),/_[a-f0-9]{6}$/);assert.equal(name('1','日本','search'),'server__search');
 assert.ok(!name('1','WhereMyMCP manage','x').startsWith('wheremymcp_manage_'));
});

test('a refresh that started in error state does not undo a disable made during its discovery',async t=>{
 const f=await fixture(t);const upstream=await f.add();
 f.db.prepare("UPDATE upstream SET status='error' WHERE id=?").run(upstream.id);
 f.beforeNextList(()=>{f.db.prepare("UPDATE upstream SET status='disabled' WHERE id=?").run(upstream.id);});
 await f.api('POST',`/api/v1/upstreams/${upstream.id}/refresh`);
 assert.equal(f.db.prepare('SELECT status FROM upstream WHERE id=?').get(upstream.id)?.['status'],'disabled');
});

test('a tool approval carrying a fingerprint other than the stored one is refused, so an unseen version is not enabled',async t=>{
 const f=await fixture(t);await f.add();
 const tool=f.db.prepare('SELECT id,fingerprint FROM tool').get() as {id:string;fingerprint:string};
 const stale=await f.app.inject({method:'POST',url:`/api/v1/tools/${tool.id}/approve`,headers:{'x-owner':'yes'},payload:{risk:'read',enabled:true,fingerprint:'0'.repeat(64)}});
 assert.equal(stale.statusCode,409);assert.match(stale.body,/tool_changed_since_review/);
 assert.equal(f.db.prepare('SELECT enabled FROM tool WHERE id=?').pluck().get(tool.id),0);
 await f.api('POST',`/api/v1/tools/${tool.id}/approve`,{risk:'read',enabled:true,fingerprint:tool.fingerprint});
 assert.equal(f.db.prepare('SELECT enabled FROM tool WHERE id=?').pluck().get(tool.id),1);
});

test('a bulk write policy change ends the waiting requests of the server, and the delete then runs directly',async t=>{
 const f=await fixture(t);f.setAnnotations({});f.setToolName('deleteNote');const u=await f.add(),path=`/api/v1/upstreams/${u.id}/auto-approve-tools`;
 await f.api('POST',path,{trust_server:true});
 const tool=(await f.api('GET','/api/v1/tools')).tools.find((row:any)=>row.upstream_id===u.id);
 f.db.prepare('INSERT INTO profile_grant VALUES(?,?,NULL,?)').run('profile',tool.id,'delete');
 const c=await f.client(),call=()=>c.callTool({name:tool.gateway_name,arguments:{text:'x'}});
 assert.equal(await codeOf(call()),'approval_required');assert.equal((await f.api('GET','/api/v1/approvals/pending')).requests.length,1);
 await f.api('POST',path,{trust_server:true,allow_writes:true});
 assert.equal((await f.api('GET','/api/v1/approvals/pending')).requests.length,0,'the waiting request goes with the switch');
 assert.equal(await codeOf(call()),'success');assert.equal(f.getCalls(),1);
});
