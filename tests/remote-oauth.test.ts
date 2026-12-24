import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {generateKeyPair,exportJWK,SignJWT} from 'jose';
import {Hub} from '../src/core.js';
import {loadConfig} from '../src/config.js';
import {RemoteOAuthManager} from '../src/gateway/remote-oauth.js';

function fixture(t:any){
 const hub=new Hub(':memory:',randomBytes(32),loadConfig({}));t.after(()=>hub.close());
 const id=randomUUID(),sessionId=randomUUID(),config={client_id:'byo-client',issuer:'https://auth.example/tenant',resource:'https://mcp.example/mcp',allowed_origin:'https://mcp.example'};
 hub.db.prepare('INSERT INTO session VALUES(?,?,?,?,?,?,?)').run(sessionId,'session-hash','csrf-hash','encrypted-csrf',Date.now(),Date.now(),Date.now()+3600000);
 hub.db.prepare('INSERT INTO connection(id,provider,alias,status,credential,config,scopes,created_at) VALUES(?,?,?,?,?,?,?,?)').run(id,'remote_oauth','remote','not_configured',hub.seal(JSON.stringify({client_secret:'byo-secret'}),'connection:'+id),JSON.stringify(config),'["tools:read"]',Date.now());
 const metadata:any={issuer:config.issuer,authorization_endpoint:'https://auth.example/authorize',token_endpoint:'https://auth.example/token',revocation_endpoint:'https://auth.example/revoke',code_challenge_methods_supported:['S256'],token_endpoint_auth_methods_supported:['client_secret_post'],authorization_response_iss_parameter_supported:true};
 let token:any={access_token:'opaque-access',refresh_token:'opaque-refresh',token_type:'Bearer',expires_in:3600,scope:'tools:read'};let hook:((input:string,init:RequestInit)=>Promise<Response|undefined>)|undefined;const calls:{url:string;init:RequestInit}[]=[];
 const manager=new RemoteOAuthManager(hub,async(input,init={})=>{const url=String(input);calls.push({url,init});const overridden=await hook?.(url,init);if(overridden)return overridden;if(url.includes('/.well-known/'))return Response.json(metadata);if(url==='https://auth.example/token')return Response.json(token);if(url==='https://auth.example/revoke')return new Response('',{status:200});throw new Error('unexpected_endpoint');});
 return {hub,id,sessionId,config,metadata,calls,manager,setToken:(value:any)=>{token=value;},setHook:(value:typeof hook)=>{hook=value;}};
}

test('resource-bound PKCE authorization is session-bound, encrypted and single-use',async t=>{
 const f=fixture(t);const start=await f.manager.start(f.id,f.sessionId);const auth=new URL(start.authorization_url),state=auth.searchParams.get('state')!;
 assert.equal(auth.searchParams.get('resource'),f.config.resource);assert.equal(auth.searchParams.get('code_challenge_method'),'S256');assert.equal(auth.searchParams.get('code_challenge')?.length,43);
 await assert.rejects(f.manager.finish(f.id,state,'code','other-session',f.config.issuer));
 await assert.rejects(f.manager.finish(f.id,state,'code',f.sessionId,'https://wrong.example'));
 assert.deepEqual(await f.manager.finish(f.id,state,'code',f.sessionId,f.config.issuer),{connection_id:f.id});
 const posted=new URLSearchParams(String(f.calls.find(c=>c.url.endsWith('/token'))!.init.body));assert.equal(posted.get('resource'),f.config.resource);assert.ok(posted.get('code_verifier'));assert.equal(posted.get('client_secret'),'byo-secret');
 assert.equal((await f.manager.resolve(f.id)).secret,'opaque-access');await assert.rejects(f.manager.finish(f.id,state,'code',f.sessionId,f.config.issuer));
 assert.ok(!JSON.stringify(f.hub.db.prepare('SELECT * FROM connection').all()).includes('opaque-access'));
});

test('discovery rejects issuer mismatch, cross-origin credentials and missing S256',async t=>{
 for(const mutation of [(m:any)=>{m.issuer='https://other.example';},(m:any)=>{m.token_endpoint='https://evil.example/token';},(m:any)=>{m.code_challenge_methods_supported=['plain'];}]){
  const f=fixture(t);mutation(f.metadata);await assert.rejects(f.manager.start(f.id,f.sessionId));assert.equal(f.calls.filter(c=>c.url.endsWith('/token')).length,0);
 }
});

test('logout and a newer authorization flow invalidate in-flight completion',async t=>{
 const f=fixture(t);let release!:()=>void;const gate=new Promise<void>(resolve=>release=resolve);f.setHook(async(url)=>{if(url.endsWith('/token')){await gate;return Response.json({access_token:'stale',token_type:'Bearer',expires_in:3600});}});
 const first=new URL((await f.manager.start(f.id,f.sessionId)).authorization_url).searchParams.get('state')!;const pending=f.manager.finish(f.id,first,'code',f.sessionId,f.config.issuer);await new Promise(resolve=>setImmediate(resolve));
 await f.manager.start(f.id,f.sessionId);release();await assert.rejects(pending);assert.equal((f.hub.db.prepare('SELECT status FROM connection WHERE id=?').get(f.id) as any).status,'pending_consent');
 f.setHook(undefined);const latest=new URL((await f.manager.start(f.id,f.sessionId)).authorization_url).searchParams.get('state')!;f.hub.db.prepare('DELETE FROM session WHERE id=?').run(f.sessionId);await assert.rejects(f.manager.finish(f.id,latest,'code',f.sessionId,f.config.issuer));
});

test('refresh serializes, binds resource, and immediate revoke beats pending refresh',async t=>{
 const f=fixture(t);const state=new URL((await f.manager.start(f.id,f.sessionId)).authorization_url).searchParams.get('state')!;await f.manager.finish(f.id,state,'code',f.sessionId,f.config.issuer);
 const row=f.hub.db.prepare('SELECT credential FROM connection WHERE id=?').get(f.id) as any;const credential=JSON.parse(f.hub.open(row.credential,'connection:'+f.id));credential.expires_at=1;f.hub.db.prepare('UPDATE connection SET credential=? WHERE id=?').run(f.hub.seal(JSON.stringify(credential),'connection:'+f.id),f.id);
 let release!:()=>void;const gate=new Promise<void>(resolve=>release=resolve);let refreshes=0;f.setHook(async(url,init)=>{if(url.endsWith('/token')){refreshes++;const body=new URLSearchParams(String(init.body));assert.equal(body.get('resource'),f.config.resource);assert.equal(body.get('grant_type'),'refresh_token');await gate;return Response.json({access_token:'fresh',token_type:'Bearer',expires_in:3600});}});
 const first=f.manager.resolve(f.id),second=f.manager.resolve(f.id);await new Promise(resolve=>setImmediate(resolve));assert.equal(refreshes,1);const revoked=f.manager.revoke(f.id);assert.equal((f.hub.db.prepare('SELECT status FROM connection WHERE id=?').get(f.id) as any).status,'revoked');release();await assert.rejects(first);await assert.rejects(second);await revoked;assert.equal((f.hub.db.prepare('SELECT credential FROM connection WHERE id=?').get(f.id) as any).credential,null);
});

test('signed access tokens require exact issuer and resource audience',async t=>{
 const f=fixture(t);const {privateKey,publicKey}=await generateKeyPair('RS256');f.metadata.jwks_uri='https://auth.example/keys';f.setHook(async url=>url.endsWith('/keys')?Response.json({keys:[{...await exportJWK(publicKey),kid:'key'}]}):undefined);
 const jwt=await new SignJWT({}).setProtectedHeader({alg:'RS256',kid:'key'}).setIssuer(f.config.issuer).setAudience('https://other-resource.example').setExpirationTime('1h').sign(privateKey);f.setToken({access_token:jwt,token_type:'Bearer',expires_in:3600});
 const state=new URL((await f.manager.start(f.id,f.sessionId)).authorization_url).searchParams.get('state')!;await assert.rejects(f.manager.finish(f.id,state,'code',f.sessionId,f.config.issuer));assert.notEqual((f.hub.db.prepare('SELECT status FROM connection WHERE id=?').get(f.id) as any).status,'connected');
});

test('an owner logout during token exchange blocks the final credential commit',async t=>{
 const f=fixture(t);let release!:()=>void;const gate=new Promise<void>(resolve=>release=resolve);f.setHook(async url=>{if(url.endsWith('/token')){await gate;return Response.json({access_token:'after-logout',token_type:'Bearer',expires_in:3600});}});
 const state=new URL((await f.manager.start(f.id,f.sessionId)).authorization_url).searchParams.get('state')!;const pending=f.manager.finish(f.id,state,'code',f.sessionId,f.config.issuer);await new Promise(resolve=>setImmediate(resolve));f.hub.db.prepare('DELETE FROM session WHERE id=?').run(f.sessionId);release();await assert.rejects(pending);
 assert.ok(!f.hub.open((f.hub.db.prepare('SELECT credential FROM connection WHERE id=?').get(f.id) as any).credential,'connection:'+f.id).includes('after-logout'));
});

test('valid signed access token commits, while resource configuration drift invalidates it',async t=>{
 const f=fixture(t);const {privateKey,publicKey}=await generateKeyPair('RS256');f.metadata.jwks_uri='https://auth.example/keys';f.setHook(async url=>url.endsWith('/keys')?Response.json({keys:[{...await exportJWK(publicKey),kid:'key'}]}):undefined);
 const token=await new SignJWT({}).setProtectedHeader({alg:'RS256',kid:'key'}).setIssuer(f.config.issuer).setAudience(f.config.resource).setExpirationTime('1h').sign(privateKey);f.setToken({access_token:token,token_type:'Bearer',expires_in:3600});
 const state=new URL((await f.manager.start(f.id,f.sessionId)).authorization_url).searchParams.get('state')!;await f.manager.finish(f.id,state,'code',f.sessionId,f.config.issuer);assert.equal((await f.manager.resolve(f.id)).access_token,token);
 f.hub.db.prepare('UPDATE connection SET config=? WHERE id=?').run(JSON.stringify({...f.config,resource:'https://mcp.example/other'}),f.id);await assert.rejects(f.manager.resolve(f.id));
});

test('local revocation succeeds even when encrypted credentials cannot be decoded',async t=>{
 const f=fixture(t);f.hub.db.prepare("UPDATE connection SET status='connected',credential='corrupt-ciphertext' WHERE id=?").run(f.id);await f.manager.revoke(f.id);const row=f.hub.db.prepare('SELECT status,credential FROM connection WHERE id=?').get(f.id) as any;assert.equal(row.status,'revoked');assert.equal(row.credential,null);
});

test('revocation sends the stored token to the issuer that issued it, even after the issuer is edited',async t=>{
 const f=fixture(t);const state=new URL((await f.manager.start(f.id,f.sessionId)).authorization_url).searchParams.get('state')!;await f.manager.finish(f.id,state,'code',f.sessionId,f.config.issuer);
 f.hub.db.prepare('UPDATE connection SET config=? WHERE id=?').run(JSON.stringify({...f.config,issuer:'https://other.example/tenant',allowed_origin:'https://other.example'}),f.id);
 await f.manager.revoke(f.id);
 const revokes=f.calls.filter(call=>call.url.endsWith('/revoke'));
 assert.deepEqual(revokes.map(call=>call.url),['https://auth.example/revoke']);
 assert.match(String(revokes[0]!.init.body),/token=opaque-refresh/);
 assert.equal(f.calls.some(call=>call.url.includes('other.example')&&String(call.init.body??'').includes('opaque-refresh')),false);
});

test('re-authorizing against a changed binding keeps the owner client secret and drops the old tokens',async t=>{
 const f=fixture(t);const state=new URL((await f.manager.start(f.id,f.sessionId)).authorization_url).searchParams.get('state')!;await f.manager.finish(f.id,state,'code',f.sessionId,f.config.issuer);
 const other={...f.metadata,issuer:'https://other.example/tenant',authorization_endpoint:'https://other.example/authorize',token_endpoint:'https://other.example/token',revocation_endpoint:'https://other.example/revoke',token_endpoint_auth_methods_supported:['client_secret_post']};
 const sent:string[]=[];
 f.setHook(async(url,init)=>{
  if(url.includes('other.example/.well-known/'))return Response.json(other);
  if(url==='https://other.example/token'){sent.push(String(init.body));return Response.json({access_token:'other-access',token_type:'Bearer',expires_in:3600,scope:'tools:read'});}
 });
 // The stored credential still has the first binding, and the owner has entered a client secret for the new issuer.
 const stored=JSON.parse(f.hub.open((f.hub.db.prepare('SELECT credential FROM connection WHERE id=?').get(f.id) as any).credential,'connection:'+f.id));
 f.hub.db.prepare('UPDATE connection SET config=? WHERE id=?').run(JSON.stringify({...f.config,issuer:'https://other.example/tenant',resource:'https://other.example/mcp',allowed_origin:'https://other.example'}),f.id);
 f.hub.db.prepare('UPDATE connection SET credential=? WHERE id=?').run(f.hub.seal(JSON.stringify({...stored,client_secret:'kept-owner-secret'}),'connection:'+f.id),f.id);
 const otherState=new URL((await f.manager.start(f.id,f.sessionId)).authorization_url).searchParams.get('state')!;
 await f.manager.finish(f.id,otherState,'code',f.sessionId,'https://other.example/tenant');
 assert.equal(sent.length,1);assert.equal(new URLSearchParams(sent[0]).get('client_secret'),'kept-owner-secret','the owner secret must reach the new token endpoint');
 const after=JSON.parse(f.hub.open((f.hub.db.prepare('SELECT credential FROM connection WHERE id=?').get(f.id) as any).credential,'connection:'+f.id));
 assert.equal(after.access_token,'other-access');assert.equal(after.refresh_token,undefined);
});

test('re-authorizing against a new issuer does not carry the old refresh token to it',async t=>{
 const f=fixture(t);const state=new URL((await f.manager.start(f.id,f.sessionId)).authorization_url).searchParams.get('state')!;await f.manager.finish(f.id,state,'code',f.sessionId,f.config.issuer);
 const other={...f.metadata,issuer:'https://other.example/tenant',authorization_endpoint:'https://other.example/authorize',token_endpoint:'https://other.example/token',revocation_endpoint:'https://other.example/revoke'};
 f.setHook(async url=>{
  if(url==='https://other.example/.well-known/oauth-authorization-server/tenant'||url.includes('other.example/.well-known/'))return Response.json(other);
  if(url==='https://other.example/token')return Response.json({access_token:'other-access',token_type:'Bearer',expires_in:3600,scope:'tools:read'});
 });
 f.hub.db.prepare('UPDATE connection SET config=?,status=? WHERE id=?').run(JSON.stringify({...f.config,issuer:'https://other.example/tenant',resource:'https://other.example/mcp',allowed_origin:'https://other.example'}),'not_configured',f.id);
 // The connection update that changes the issuer drops the stored tokens; the owner enters the client secret again.
 f.hub.db.prepare('UPDATE connection SET credential=? WHERE id=?').run(f.hub.seal(JSON.stringify({client_secret:'new-byo-secret'}),'connection:'+f.id),f.id);
 const otherState=new URL((await f.manager.start(f.id,f.sessionId)).authorization_url).searchParams.get('state')!;
 await f.manager.finish(f.id,otherState,'code',f.sessionId,'https://other.example/tenant');
 const stored=JSON.parse(f.hub.open((f.hub.db.prepare('SELECT credential FROM connection WHERE id=?').get(f.id) as any).credential,'connection:'+f.id));
 assert.equal(stored.access_token,'other-access');
 assert.equal(stored.refresh_token,undefined,'the refresh token issued by the old issuer must not be kept for the new one');
});

test('signing in again drops unused approvals of that account; a token refresh keeps them',async t=>{
 const f=fixture(t),upstream=randomUUID(),tool=randomUUID(),profile=(f.hub.db.prepare('SELECT id FROM profile').get() as any).id,client=randomUUID();
 f.hub.db.prepare('INSERT INTO client(id,name,kind,profile_id,token_hash,status,created_at) VALUES(?,?,?,?,?,?,?)').run(client,'c','codex',profile,'hash','active',Date.now());
 f.hub.db.prepare('INSERT INTO upstream(id,name,url,connection_id,status,created_at) VALUES(?,?,?,?,?,?)').run(upstream,'remote',f.config.resource,f.id,'active',Date.now());
 f.hub.db.prepare('INSERT INTO tool(id,upstream_id,name,gateway_name,input_schema,fingerprint) VALUES(?,?,?,?,?,?)').run(tool,upstream,'t','remote__t','{}','f');
 const approve=()=>f.hub.db.prepare('INSERT INTO approval VALUES(?,?,?,?,?,NULL)').run(randomUUID(),client,tool,'h',Date.now()+60_000);
 const open=()=>f.hub.db.prepare('SELECT count(*) FROM approval').pluck().get();
 const signIn=async()=>{const state=new URL((await f.manager.start(f.id,f.sessionId)).authorization_url).searchParams.get('state')!;await f.manager.finish(f.id,state,'code',f.sessionId,f.config.issuer);};
 await signIn();approve();
 const row=f.hub.db.prepare('SELECT credential FROM connection WHERE id=?').get(f.id) as any,credential=JSON.parse(f.hub.open(row.credential,'connection:'+f.id));
 f.hub.db.prepare('UPDATE connection SET credential=? WHERE id=?').run(f.hub.seal(JSON.stringify({...credential,expires_at:1}),'connection:'+f.id),f.id);
 await f.manager.resolve(f.id);assert.equal(open(),1,'token refresh');
 await signIn();assert.equal(open(),0,'new sign-in');
});
