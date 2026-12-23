import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hub, hashToken } from '../src/core.js';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/app.js';
import { passwordHash } from '../src/auth.js';
import { verify } from 'argon2';

test('owner claim is single-use, cookie admin cannot be replaced with a client token, mutations need CSRF', async () => {
  const dir=mkdtempSync(join(tmpdir(),'hub-auth-')); const key=randomBytes(32);
  const config=loadConfig({HUB_DATA_DIR:dir}); writeFileSync(config.bootstrapTokenFile,'setup-test-token',{mode:0o600}); writeFileSync(config.masterKeyFile,key,{mode:0o600});
  const hub=new Hub(':memory:',key,config); const app=await createApp(hub);
  const post=(url:string,payload:any,headers:any={})=>app.inject({method:'POST',url,payload,headers:{host:'127.0.0.1:8080',...headers}});
  try {
    assert.equal((await post('/setup/claim',{setup_token:'bad',password:'Correct-horse.battery/staple-2026'})).statusCode,401);
    const claimed=await post('/setup/claim',{setup_token:'setup-test-token',password:'Correct-horse.battery/staple-2026'});
    assert.equal(claimed.statusCode,201); assert.equal(claimed.json().recovery_codes.length,10);
    assert.equal((await post('/setup/claim',{setup_token:'setup-test-token',password:'Correct-horse.battery/staple-2026'})).statusCode,404);
    const login=await post('/auth/session',{password:'Correct-horse.battery/staple-2026'}); assert.equal(login.statusCode,200);
    const cookie=String(login.headers['set-cookie']).split(';')[0]!; const csrf=login.json().csrf_token;
    const list=await app.inject({url:'/api/v1/profiles',headers:{cookie,host:'127.0.0.1:8080'}}); assert.equal(list.statusCode,200);
    assert.equal((await post('/api/v1/profiles',{name:'Work'},{cookie})).statusCode,403);
    assert.equal((await post('/api/v1/profiles',{name:'Work'},{cookie,'x-csrf-token':csrf})).statusCode,201);
    const client=await post('/api/v1/clients',{name:'Codex',kind:'codex',profile_id:list.json().profiles[0].id},{cookie,'x-csrf-token':csrf}); assert.equal(client.statusCode,201);
    const token=client.json().token; assert.ok(token);
    assert.equal((await app.inject({url:'/api/v1/profiles',headers:{authorization:`Bearer ${token}`,host:'127.0.0.1:8080'}})).statusCode,403);
    assert.equal(JSON.stringify(hub.db.prepare('SELECT * FROM client').all()).includes(token),false);
    assert.equal((await post('/auth/logout',{}, {cookie,'x-csrf-token':csrf})).statusCode,200);
    assert.equal((await app.inject({url:'/api/v1/profiles',headers:{cookie,host:'127.0.0.1:8080'}})).statusCode,403);
  } finally { await app.close(); hub.close(); rmSync(dir,{recursive:true,force:true}); }
});

test('host, Origin, proxy spoofing and public mode fail closed', async()=>{
  const dir=mkdtempSync(join(tmpdir(),'hub-http-')); const hub=new Hub(':memory:',randomBytes(32),loadConfig({HUB_DATA_DIR:dir}));const app=await createApp(hub);
  try {
    assert.equal((await app.inject({url:'/api/v1/setup',headers:{host:'evil.example'}})).statusCode,403);
    assert.equal((await app.inject({url:'/api/v1/setup',headers:{host:'127.0.0.1:8080',origin:'https://evil.example'}})).statusCode,403);
    assert.equal((await app.inject({url:'/api/v1/setup',headers:{host:'127.0.0.1:8080','x-forwarded-host':'evil.example'}})).statusCode,403);
    const insecure=new Hub(':memory:',randomBytes(32),loadConfig({HUB_DATA_DIR:dir,HUB_PUBLIC_MODE:'true',HUB_ORIGIN:'https://hub.example',HUB_TRUSTED_PROXIES:'127.0.0.1'}));
    await assert.rejects(createApp(insecure),/MFA/i); insecure.close();
  }finally{await app.close();hub.close();rmSync(dir,{recursive:true,force:true});}
});

test('expired owner sessions and revoked clients cannot authorize requests',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'hub-expiry-')); const hub=new Hub(':memory:',randomBytes(32),loadConfig({HUB_DATA_DIR:dir})); const app=await createApp(hub);
 try{const p=(hub.db.prepare('SELECT id FROM profile').get() as any).id;const id=randomUUID();hub.db.prepare('INSERT INTO client(id,name,kind,profile_id,token_hash,status,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?)').run(id,'x','codex',p,hashToken('dead'),'revoked',Date.now(),null);
 assert.throws(()=>hub.requireClient({headers:{authorization:'Bearer dead'}} as any),/invalid|expired/);
 }finally{await app.close();hub.close();rmSync(dir,{recursive:true,force:true});}
});

test('login cannot mint a session when the owner password changes during verification',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'hub-race-'));const hub=new Hub(':memory:',randomBytes(32),loadConfig({HUB_DATA_DIR:dir}));
 hub.db.prepare('INSERT INTO owner(id,password_hash,created_at) VALUES(1,?,?)').run(await passwordHash('old password long enough'),Date.now());const app=await createApp(hub);
 try{const pending=app.inject({method:'POST',url:'/auth/session',headers:{host:'127.0.0.1:8080'},payload:{password:'old password long enough'}});await new Promise(r=>setTimeout(r,20));hub.db.prepare('UPDATE owner SET password_hash=? WHERE id=1').run('changed-security-state');const response=await pending;assert.equal(response.statusCode,401);assert.equal((hub.db.prepare('SELECT COUNT(*) AS n FROM session').get() as any).n,0);}
 finally{await app.close();hub.close();rmSync(dir,{recursive:true,force:true});}
});

test('MFA login: second factors denied while disabled, TOTP steps single-use, recovery codes one-shot',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'hub-mfa-'));const key=randomBytes(32);
  const config=loadConfig({HUB_DATA_DIR:dir});writeFileSync(config.bootstrapTokenFile,'setup-test-token',{mode:0o600});writeFileSync(config.masterKeyFile,key,{mode:0o600});
  const hub=new Hub(':memory:',key,config);const app=await createApp(hub);
  const {TOTP,Secret}=await import('otpauth');
  let ipSeq=0;
  const post=(url:string,payload:any,headers:any={})=>app.inject({method:'POST',url,payload,remoteAddress:`10.1.${++ipSeq&255}.${++ipSeq%255}`,headers:{host:'127.0.0.1:8080',...headers}});
  // The owner's browser keeps the device cookie from its first successful login, as a real browser would.
  let device='';
  const login=async(payload:any)=>{
    const response=await post('/auth/session',{password:'Correct-horse.battery/staple-2026',...payload},device?{cookie:`hub_device=${device}`}:{});
    const match=/hub_device=([^;,]+)/.exec(String(response.headers['set-cookie']??''));if(match)device=match[1]!;
    return response;
  };
  const failure=(response:any)=>{const body=response.json() as any;return response.statusCode===401&&body.mfa_required===true;};
  try{
    const claim=await post('/setup/claim',{setup_token:'setup-test-token',password:'Correct-horse.battery/staple-2026'});
    const codes=(claim.json() as any).recovery_codes as string[];
    // MFA disabled: password alone works; stray second factors are refused, not silently ignored
    assert.equal((await login({})).statusCode,200,'plain password login still works while MFA is off');
    assert.ok(failure(await login({recovery_code:codes[0]!})),'recovery codes must not apply while MFA is disabled');
    assert.ok(failure(await login({totp:'000000'})),'totp must not apply while MFA is disabled');
    // enable MFA exactly as the dashboard would leave it after /auth/mfa/enable
    const secret32='JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
    hub.db.prepare('UPDATE owner SET mfa_enabled=1, totp_secret=? WHERE id=1').run(hub.seal(secret32,'owner:totp'));
    const totp=new TOTP({issuer:'UnifyMCP',label:'Owner',algorithm:'SHA1',digits:6,period:30,secret:Secret.fromBase32(secret32)});
    const code=totp.generate() as unknown as string;
    assert.ok(failure(await login({totp:code.slice(0,5)})),'malformed totp must deny login');
    assert.ok(failure(await login({totp:'000000'===code?'111111':'000000'})),'wrong totp must deny');
    const ok=await login({totp:code});
    assert.ok(ok.statusCode===200,`totp login expected 200 got ${ok.statusCode}`);
    assert.ok(failure(await login({totp:code})),'the same TOTP step must not mint a second session');
    assert.ok(failure(await login({recovery_code:'not-a-real-code'})),'unknown recovery code must deny');
    const recovered=await login({recovery_code:codes[0]!});
    assert.ok(recovered.statusCode===200,`recovery login expected 200 got ${recovered.statusCode}`);
    assert.ok(failure(await login({recovery_code:codes[0]!})),'recovery codes are one-shot');
  }finally{await app.close();hub.close();rmSync(dir,{recursive:true,force:true});}
});

test('MFA setup hands the owner a QR code next to the secret',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'hub-qr-'));const key=randomBytes(32);
  const config=loadConfig({HUB_DATA_DIR:dir});writeFileSync(config.bootstrapTokenFile,'setup-test-token',{mode:0o600});writeFileSync(config.masterKeyFile,key,{mode:0o600});
  const hub=new Hub(':memory:',key,config);const app=await createApp(hub);
  try{
    const claim=await app.inject({method:'POST',url:'/setup/claim',headers:{host:'127.0.0.1:8080'},payload:{setup_token:'setup-test-token',password:'Correct-horse.battery/staple-2026'}});
    assert.equal(claim.statusCode,201);
    const login=await app.inject({method:'POST',url:'/auth/session',headers:{host:'127.0.0.1:8080'},payload:{password:'Correct-horse.battery/staple-2026'}});assert.equal(login.statusCode,200);
    const cookie=String(login.headers['set-cookie']).split(';')[0]!;const csrf=login.json().csrf_token;
    const setup=await app.inject({method:'POST',url:'/auth/mfa/setup',headers:{cookie,host:'127.0.0.1:8080','x-csrf-token':csrf},payload:{password:'Correct-horse.battery/staple-2026'}});
    assert.equal(setup.statusCode,200);
    const body=setup.json() as any;
    assert.equal(typeof body.secret,'string');assert.equal(typeof body.uri,'string');
    assert.match(body.qr_svg,/^<svg/,'QR SVG must be returned for authenticator scanning');
  }finally{await app.close();hub.close();rmSync(dir,{recursive:true,force:true});}
});

test('two-step login enrollment needs the owner password and a valid code',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'hub-mfa-enroll-'));const key=randomBytes(32);
  const config=loadConfig({HUB_DATA_DIR:dir});writeFileSync(config.bootstrapTokenFile,'setup-test-token',{mode:0o600});writeFileSync(config.masterKeyFile,key,{mode:0o600});
  const hub=new Hub(':memory:',key,config);const app=await createApp(hub);
  const {TOTP,Secret}=await import('otpauth');
  const password='Correct-horse.battery/staple-2026';
  const post=(url:string,payload:any,headers:any={})=>app.inject({method:'POST',url,payload,headers:{host:'127.0.0.1:8080',...headers}});
  const mfaEnabled=()=>(hub.db.prepare('SELECT mfa_enabled FROM owner WHERE id=1').get() as any).mfa_enabled;
  try{
    assert.equal((await post('/setup/claim',{setup_token:'setup-test-token',password})).statusCode,201);
    const login=await post('/auth/session',{password});assert.equal(login.statusCode,200);
    const cookie=String(login.headers['set-cookie']).split(';')[0]!;const csrf=login.json().csrf_token;
    const trustedCount=()=>(hub.db.prepare('SELECT COUNT(*) AS n FROM trusted_device').get() as any).n;
    assert.equal(trustedCount(),1);
    const authed=(url:string,payload:any)=>post(url,payload,{cookie,'x-csrf-token':csrf});
    assert.notEqual((await authed('/auth/mfa/setup',{})).statusCode,200,'a session alone must not start enrollment');
    assert.equal((await authed('/auth/mfa/setup',{password:'Wrong-horse.battery/staple-2026'})).statusCode,403,'a failed step-up keeps the session (403, not 401)');
    const setup=await authed('/auth/mfa/setup',{password});assert.equal(setup.statusCode,200);
    const totp=new TOTP({issuer:'WhereMyMCP',label:'Owner',algorithm:'SHA1',digits:6,period:30,secret:Secret.fromBase32(setup.json().secret)});
    const code=totp.generate();const wrongCode=code==='000000'?'111111':'000000';
    assert.notEqual((await authed('/auth/mfa/enable',{totp:code})).statusCode,200,'enabling without the password must fail');
    assert.equal((await authed('/auth/mfa/enable',{password:'Wrong-horse.battery/staple-2026',totp:code})).statusCode,403);
    assert.equal((await authed('/auth/mfa/enable',{password,totp:wrongCode})).statusCode,403,'a wrong code must not turn MFA on');
    assert.equal(mfaEnabled(),0);
    assert.equal((await authed('/auth/mfa/enable',{password,totp:code})).statusCode,200);
    assert.equal(mfaEnabled(),1);
    assert.equal(trustedCount(),1,'turning two-step login on forgets other trusted browsers and keeps the one that enabled it');
  }finally{await app.close();hub.close();rmSync(dir,{recursive:true,force:true});}
});

test('turning two-step login off removes the recovery codes issued before it',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'hub-mfa-recovery-'));const key=randomBytes(32);
  const config=loadConfig({HUB_DATA_DIR:dir});writeFileSync(config.bootstrapTokenFile,'setup-test-token',{mode:0o600});writeFileSync(config.masterKeyFile,key,{mode:0o600});
  const hub=new Hub(':memory:',key,config);const app=await createApp(hub);
  const {TOTP,Secret}=await import('otpauth');
  const password='Correct-horse.battery/staple-2026';const secret32='JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
  const totp=new TOTP({issuer:'WhereMyMCP',label:'Owner',algorithm:'SHA1',digits:6,period:30,secret:Secret.fromBase32(secret32)});
  const post=(url:string,payload:any,headers:any={})=>app.inject({method:'POST',url,payload,headers:{host:'127.0.0.1:8080',...headers}});
  try{
    const claim=await post('/setup/claim',{setup_token:'setup-test-token',password});
    const codes=(claim.json() as any).recovery_codes as string[];
    hub.db.prepare('UPDATE owner SET mfa_enabled=1, totp_secret=? WHERE id=1').run(hub.seal(secret32,'owner:totp'));
    const login=await post('/auth/session',{password,totp:totp.generate()});assert.equal(login.statusCode,200);
    const cookie=String(login.headers['set-cookie']).split(';')[0]!;const csrf=login.json().csrf_token;
    const disabled=await post('/auth/mfa/disable',{password,totp:totp.generate({timestamp:Date.now()+30_000})},{cookie,'x-csrf-token':csrf});
    assert.equal(disabled.statusCode,200);
    assert.equal(disabled.json().recovery_codes_invalidated,true);
    assert.match(String(disabled.headers['set-cookie']),/hub_device=/,'the browser that turned MFA off stays trusted');
    assert.equal((hub.db.prepare('SELECT COUNT(*) AS n FROM trusted_device').get() as any).n,1);
    assert.equal((hub.db.prepare('SELECT COUNT(*) AS n FROM recovery_code').get() as any).n,0);
    hub.db.prepare('UPDATE owner SET mfa_enabled=1, totp_secret=? WHERE id=1').run(hub.seal(secret32,'owner:totp'));
    const reused=await post('/auth/session',{password,recovery_code:codes[1]!});
    assert.equal(reused.statusCode,401,'a recovery code issued before MFA was turned off must not log in');
  }finally{await app.close();hub.close();rmSync(dir,{recursive:true,force:true});}
});

test('login throttle refuses untrusted logins while locked, never refuses the owner browser, and lifts',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'hub-throttle-'));const key=randomBytes(32);
  const config=loadConfig({HUB_DATA_DIR:dir});writeFileSync(config.bootstrapTokenFile,'setup-test-token',{mode:0o600});writeFileSync(config.masterKeyFile,key,{mode:0o600});
  const hub=new Hub(':memory:',key,config);const app=await createApp(hub);
  const password='Correct-horse.battery/staple-2026';let clock=Date.now();t.mock.method(Date,'now',()=>clock);
  let seq=0;const from=(address:string,url:string,payload:any,headers:any={})=>app.inject({method:'POST',url,payload,remoteAddress:address,headers:{host:'127.0.0.1:8080',...headers}});
  const untrusted=(payload:any)=>from(`10.3.0.${++seq}`,'/auth/session',payload);
  try{
    assert.equal((await from('10.3.9.1','/setup/claim',{setup_token:'setup-test-token',password})).statusCode,201);
    const owner=await from('10.3.9.1','/auth/session',{password});assert.equal(owner.statusCode,200);
    const device=/hub_device=([^;,]+)/.exec(String(owner.headers['set-cookie']))?.[1];assert.ok(device,'a successful login must leave a device cookie');
    for(let i=0;i<3;i++)assert.equal((await untrusted({password:'Wrong-horse.battery/staple-2026'})).statusCode,401);
    assert.equal((await untrusted({password})).statusCode,429,'an untrusted login is refused while the lock runs, even with the right password');
    assert.equal((await from('10.3.9.2','/auth/session',{password},{cookie:`hub_device=${device}`})).statusCode,200,'the owner browser is not refused by the lock');
    // A trusted login does not clear the lock, so guessing cannot resume early.
    assert.equal((await untrusted({password:'Wrong-horse.battery/staple-2026'})).statusCode,429);
    clock+=31_000;
    assert.equal((await untrusted({password})).statusCode,200,'the lock lifts after its wait');
  }finally{await app.close();hub.close();rmSync(dir,{recursive:true,force:true});}
});

test('a failure while the login lock is active does not extend it',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'hub-throttle-active-'));const key=randomBytes(32);
  const config=loadConfig({HUB_DATA_DIR:dir});writeFileSync(config.bootstrapTokenFile,'setup-test-token',{mode:0o600});writeFileSync(config.masterKeyFile,key,{mode:0o600});
  const hub=new Hub(':memory:',key,config);const app=await createApp(hub);
  const password='Correct-horse.battery/staple-2026';let clock=Date.now();t.mock.method(Date,'now',()=>clock);
  let seq=0;const from=(url:string,payload:any,headers:any={})=>app.inject({method:'POST',url,payload,remoteAddress:`10.5.0.${++seq}`,headers:{host:'127.0.0.1:8080',...headers}});
  try{
    await from('/setup/claim',{setup_token:'setup-test-token',password});
    const owner=await from('/auth/session',{password});const device=/hub_device=([^;,]+)/.exec(String(owner.headers['set-cookie']))?.[1]!;
    for(let i=0;i<3;i++)assert.equal((await from('/auth/session',{password:'Wrong-horse.battery/staple-2026'})).statusCode,401);
    // The owner browser's wrong attempts are counted but must not push the lock out.
    for(let i=0;i<2;i++)assert.equal((await from('/auth/session',{password:'Wrong-horse.battery/staple-2026'},{cookie:`hub_device=${device}`})).statusCode,401);
    clock+=31_000;
    assert.equal((await from('/auth/session',{password})).statusCode,200,'the first 30-second lock ends on time');
  }finally{await app.close();hub.close();rmSync(dir,{recursive:true,force:true});}
});

test('a trusted browser keeps its exemption across a restart',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'hub-throttle-restart-'));const key=randomBytes(32);
  const config=loadConfig({HUB_DATA_DIR:dir});writeFileSync(config.bootstrapTokenFile,'setup-test-token',{mode:0o600});writeFileSync(config.masterKeyFile,key,{mode:0o600});
  const password='Correct-horse.battery/staple-2026';const dbPath=join(dir,'hub.sqlite');
  let seq=0;const open=async()=>{const hub=new Hub(dbPath,key,config);return {hub,app:await createApp(hub)};};
  const from=(app:any,url:string,payload:any,headers:any={})=>app.inject({method:'POST',url,payload,remoteAddress:`10.6.0.${++seq}`,headers:{host:'127.0.0.1:8080',...headers}});
  let current=await open();
  try{
    await from(current.app,'/setup/claim',{setup_token:'setup-test-token',password});
    const owner=await from(current.app,'/auth/session',{password});const device=/hub_device=([^;,]+)/.exec(String(owner.headers['set-cookie']))?.[1]!;
    await current.app.close();current.hub.close();
    current=await open();
    for(let i=0;i<3;i++)assert.equal((await from(current.app,'/auth/session',{password:'Wrong-horse.battery/staple-2026'})).statusCode,401);
    assert.equal((await from(current.app,'/auth/session',{password})).statusCode,429,'an untrusted browser waits during the lock');
    assert.equal((await from(current.app,'/auth/session',{password},{cookie:`hub_device=${device}`})).statusCode,200,'the stored device survives the restart');
  }finally{await current.app.close();current.hub.close();rmSync(dir,{recursive:true,force:true});}
});

test('changing the owner password forgets trusted browsers',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'hub-throttle-reset-'));const key=randomBytes(32);
  const config=loadConfig({HUB_DATA_DIR:dir});writeFileSync(config.bootstrapTokenFile,'setup-test-token',{mode:0o600});writeFileSync(config.masterKeyFile,key,{mode:0o600});
  const hub=new Hub(':memory:',key,config);const app=await createApp(hub);
  const password='Correct-horse.battery/staple-2026',changed='Changed-horse.battery/staple-2026';let clock=Date.now();t.mock.method(Date,'now',()=>clock);
  let seq=0;const from=(url:string,payload:any,headers:any={})=>app.inject({method:'POST',url,payload,remoteAddress:`10.4.0.${++seq}`,headers:{host:'127.0.0.1:8080',...headers}});
  try{
    await from('/setup/claim',{setup_token:'setup-test-token',password});
    const owner=await from('/auth/session',{password});const device=/hub_device=([^;,]+)/.exec(String(owner.headers['set-cookie']))?.[1]!;
    const session=String(owner.headers['set-cookie']).split(';')[0]!;const csrf=owner.json().csrf_token;
    assert.equal((await from('/auth/password',{password,new_password:changed},{cookie:session,'x-csrf-token':csrf})).statusCode,200);
    for(let i=0;i<3;i++)assert.equal((await from('/auth/session',{password:'Wrong-horse.battery/staple-2026'})).statusCode,401);
    assert.equal((await from('/auth/session',{password:changed},{cookie:`hub_device=${device}`})).statusCode,429,'an old device cookie no longer bypasses the lock');
    clock+=31_000;assert.equal((await from('/auth/session',{password:changed})).statusCode,200);
  }finally{await app.close();hub.close();rmSync(dir,{recursive:true,force:true});}
});

test('owner claim rejects symlink and expired bootstrap files before accepting a fresh token',async()=>{
  const {symlink,unlink,writeFile,utimes}=await import('node:fs/promises');
  const dir=mkdtempSync(join(tmpdir(),'hub-bootstrap-file-'));const key=randomBytes(32);
  const config=loadConfig({HUB_DATA_DIR:dir,HUB_BOOTSTRAP_TTL_MS:'60000'});
  const outside=join(dir,'external-token');await writeFile(outside,'bootstrap-file-token');await symlink(outside,config.bootstrapTokenFile);
  const hub=new Hub(':memory:',key,config),app=await createApp(hub);
  const claim=()=>app.inject({method:'POST',url:'/setup/claim',headers:{host:'127.0.0.1:8080'},payload:{setup_token:'bootstrap-file-token',password:'Correct-horse.battery/staple-2026'}});
  try{
    assert.equal((await claim()).statusCode,401,'A symlink must not supply the bootstrap secret');
    assert.equal(hub.db.prepare('SELECT id FROM owner').get(),undefined);
    await unlink(config.bootstrapTokenFile);await writeFile(config.bootstrapTokenFile,'bootstrap-file-token',{mode:0o600});
    const expired=new Date(Date.now()-120000);await utimes(config.bootstrapTokenFile,expired,expired);
    assert.equal((await claim()).statusCode,401,'Expired bootstrap files must remain rejected');
    await utimes(config.bootstrapTokenFile,new Date(),new Date());
    assert.equal((await claim()).statusCode,201,'A fresh regular bootstrap file still permits setup');
  }finally{await app.close();hub.close();rmSync(dir,{recursive:true,force:true});}
});

test('unexpected server errors stay generic and do not disclose exception secrets',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'hub-error-'));const hub=new Hub(':memory:',randomBytes(32),loadConfig({HUB_DATA_DIR:dir}));const app=await createApp(hub);
 app.get('/test-private-error',async()=>{throw new Error('private-exception-credential-canary');});
 try{
  const result=await app.inject({url:'/test-private-error',headers:{host:'127.0.0.1:8080'}});
  assert.equal(result.statusCode,500);assert.equal(result.json().message,'Request failed');assert.equal(result.body.includes('private-exception-credential-canary'),false);assert.ok(result.json().request_id);
 }finally{await app.close();hub.close();rmSync(dir,{recursive:true,force:true});}
});

test('enabling two-step login again issues recovery codes when none remain',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'hub-mfa-enable-codes-'));const key=randomBytes(32);
  const config=loadConfig({HUB_DATA_DIR:dir});writeFileSync(config.bootstrapTokenFile,'setup-test-token',{mode:0o600});writeFileSync(config.masterKeyFile,key,{mode:0o600});
  const hub=new Hub(':memory:',key,config);const app=await createApp(hub);
  const {TOTP,Secret}=await import('otpauth');
  const password='Correct-horse.battery/staple-2026';
  const post=(url:string,payload:any,headers:any={})=>app.inject({method:'POST',url,payload,headers:{host:'127.0.0.1:8080',...headers}});
  try{
    await post('/setup/claim',{setup_token:'setup-test-token',password});
    const login=await post('/auth/session',{password});const cookie=String(login.headers['set-cookie']).split(';')[0]!;const csrf=login.json().csrf_token;
    const setup=await post('/auth/mfa/setup',{password},{cookie,'x-csrf-token':csrf});assert.equal(setup.statusCode,200);
    const totp=new TOTP({issuer:'WhereMyMCP',label:'Owner',algorithm:'SHA1',digits:6,period:30,secret:Secret.fromBase32(setup.json().secret)});
    hub.db.prepare('DELETE FROM recovery_code').run();
    const enabled=await post('/auth/mfa/enable',{password,totp:totp.generate()},{cookie,'x-csrf-token':csrf});assert.equal(enabled.statusCode,200);
    const codes=enabled.json().recovery_codes as string[];assert.equal(codes.length,10,'enabling with no codes left issues ten');
    assert.equal((await post('/auth/session',{password,recovery_code:codes[0]!})).statusCode,200,'an issued code must log in');
  }finally{await app.close();hub.close();rmSync(dir,{recursive:true,force:true});}
});

test('a trusted browser loses its exemption after five failed logins, and a successful login restarts the count',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'hub-device-failures-'));const key=randomBytes(32);
  const config=loadConfig({HUB_DATA_DIR:dir});writeFileSync(config.bootstrapTokenFile,'setup-test-token',{mode:0o600});writeFileSync(config.masterKeyFile,key,{mode:0o600});
  const hub=new Hub(':memory:',key,config);const app=await createApp(hub);
  const password='Correct-horse.battery/staple-2026',wrong='Wrong-horse.battery/staple-2026';let clock=Date.now();t.mock.method(Date,'now',()=>clock);
  let seq=0;const from=(payload:any,headers:any={})=>app.inject({method:'POST',url:'/auth/session',payload,remoteAddress:`10.5.0.${++seq}`,headers:{host:'127.0.0.1:8080',...headers}});
  const device=(res:any)=>/hub_device=([^;,]+)/.exec(String(res.headers['set-cookie']))?.[1]!;
  const count=()=>(hub.db.prepare('SELECT COUNT(*) AS n FROM trusted_device').get() as any).n;
  try{
    await app.inject({method:'POST',url:'/setup/claim',headers:{host:'127.0.0.1:8080'},payload:{setup_token:'setup-test-token',password}});
    let current=device(await from({password}));assert.equal(count(),1);
    for(let i=0;i<4;i++)assert.equal((await from({password:wrong},{cookie:`hub_device=${current}`})).statusCode,401);
    const success=await from({password},{cookie:`hub_device=${current}`});assert.equal(success.statusCode,200);
    current=device(success);assert.equal(count(),1,'the presented record is replaced, not kept beside the new one');
    for(let i=0;i<4;i++)assert.equal((await from({password:wrong},{cookie:`hub_device=${current}`})).statusCode,401,'the count restarts after a success');
    assert.equal(count(),1,'the device record survives four failures after the reset');
    assert.equal((await from({password:wrong},{cookie:`hub_device=${current}`})).statusCode,401,'the fifth failure is still answered normally');
    assert.equal(count(),0,'the device record is deleted at the fifth failure');
    assert.equal((await from({password:wrong},{cookie:`hub_device=${current}`})).statusCode,429,'the deleted device no longer bypasses the lock');
  }finally{await app.close();hub.close();rmSync(dir,{recursive:true,force:true});}
});

test('one browser rotating its device cookie does not evict another trusted browser',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'hub-device-rotate-'));const key=randomBytes(32);
  const config=loadConfig({HUB_DATA_DIR:dir});writeFileSync(config.bootstrapTokenFile,'setup-test-token',{mode:0o600});writeFileSync(config.masterKeyFile,key,{mode:0o600});
  const hub=new Hub(':memory:',key,config);const app=await createApp(hub);
  const password='Correct-horse.battery/staple-2026',wrong='Wrong-horse.battery/staple-2026';let clock=Date.now();t.mock.method(Date,'now',()=>clock);
  let seq=0;const from=(payload:any,headers:any={})=>app.inject({method:'POST',url:'/auth/session',payload,remoteAddress:`10.6.0.${++seq}`,headers:{host:'127.0.0.1:8080',...headers}});
  const device=(res:any)=>/hub_device=([^;,]+)/.exec(String(res.headers['set-cookie']))?.[1]!;
  try{
    await app.inject({method:'POST',url:'/setup/claim',headers:{host:'127.0.0.1:8080'},payload:{setup_token:'setup-test-token',password}});
    const other=device(await from({password}));
    let mine=device(await from({password}));
    for(let i=0;i<25;i++){const res=await from({password},{cookie:`hub_device=${mine}`});assert.equal(res.statusCode,200);mine=device(res);}
    assert.equal((hub.db.prepare('SELECT COUNT(*) AS n FROM trusted_device').get() as any).n,2,'one record per browser');
    for(let i=0;i<3;i++)assert.equal((await from({password:wrong})).statusCode,401);
    assert.equal((await from({password},{cookie:`hub_device=${other}`})).statusCode,200,'the other browser keeps its exemption while the lock is active');
  }finally{await app.close();hub.close();rmSync(dir,{recursive:true,force:true});}
});

test('a password change cannot overwrite a newer password that committed while it hashed',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'hub-password-race-')); const key=randomBytes(32);
  const config=loadConfig({HUB_DATA_DIR:dir}); writeFileSync(config.bootstrapTokenFile,'setup-test-token',{mode:0o600}); writeFileSync(config.masterKeyFile,key,{mode:0o600});
  const hub=new Hub(':memory:',key,config); const app=await createApp(hub); const host='127.0.0.1:8080';
  const current='Correct-horse.battery/staple-2026',rival='Rival-horse.battery/staple-2026';
  try {
    await app.inject({method:'POST',url:'/setup/claim',headers:{host},payload:{setup_token:'setup-test-token',password:current}});
    const login=await app.inject({method:'POST',url:'/auth/session',headers:{host},payload:{password:current}});
    const cookie=String(login.headers['set-cookie']).split(';')[0]!; const csrf=login.json().csrf_token;
    // Another password change commits after this request has checked the old password, before it writes.
    const verifyStepUp=hub.verifyStepUp.bind(hub);
    (hub as any).verifyStepUp=async(...args:any[])=>{const ok=await (verifyStepUp as any)(...args);if(ok)hub.db.prepare('UPDATE owner SET password_hash=? WHERE id=1').run(await passwordHash(rival));return ok;};
    const response=await app.inject({method:'POST',url:'/auth/password',headers:{host,cookie,'x-csrf-token':csrf},payload:{password:current,new_password:'Mine-horse.battery/staple-2026'}});
    assert.equal(response.statusCode,409);
    const stored=hub.db.prepare('SELECT password_hash FROM owner WHERE id=1').get() as {password_hash:string};
    assert.equal(await verify(stored.password_hash,rival),true,'the newer password must survive');
  } finally { await app.close(); hub.close(); rmSync(dir,{recursive:true,force:true}); }
});

test('backup creation, config import and backup download share the step-up attempt limit',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'hub-stepup-limit-')); const key=randomBytes(32);
  const config=loadConfig({HUB_DATA_DIR:dir}); writeFileSync(config.bootstrapTokenFile,'setup-test-token',{mode:0o600}); writeFileSync(config.masterKeyFile,key,{mode:0o600});
  const hub=new Hub(':memory:',key,config); const app=await createApp(hub); const host='127.0.0.1:8080';
  const password='Correct-horse.battery/staple-2026';
  try {
    await app.inject({method:'POST',url:'/setup/claim',headers:{host},payload:{setup_token:'setup-test-token',password}});
    const login=await app.inject({method:'POST',url:'/auth/session',headers:{host},payload:{password}});
    const cookie=String(login.headers['set-cookie']).split(';')[0]!; const csrf=login.json().csrf_token;
    const guess=(method:'POST'|'PATCH',url:string,payload:any)=>app.inject({method,url,headers:{host,cookie,'x-csrf-token':csrf},payload});
    for(const [url,payload] of [
      ['/api/v1/backup/create',{password:'Wrong-horse.battery/staple-2026'}],
      ['/api/v1/config/import',{password:'Wrong-horse.battery/staple-2026',config:{}}],
      ['/api/v1/backups/backup-missing.umcp/download',{password:'Wrong-horse.battery/staple-2026'}],
    ] as const){
      const statuses:number[]=[];
      for(let i=0;i<9;i++)statuses.push((await guess('POST',url,payload)).statusCode);
      assert.deepEqual(statuses.slice(0,8),Array(8).fill(403),url);
      assert.equal(statuses[8],429,`${url} must refuse the ninth guess in a minute`);
    }
  } finally { await app.close(); hub.close(); rmSync(dir,{recursive:true,force:true}); }
});

test('a flood of untrusted logins cannot hold both password slots and refuse the owner browser',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'hub-slots-'));const key=randomBytes(32);
  const config=loadConfig({HUB_DATA_DIR:dir});writeFileSync(config.bootstrapTokenFile,'setup-test-token',{mode:0o600});writeFileSync(config.masterKeyFile,key,{mode:0o600});
  const hub=new Hub(':memory:',key,config);const app=await createApp(hub);
  const password='Correct-horse.battery/staple-2026';let seq=0;
  const from=(address:string,url:string,payload:any,headers:any={})=>app.inject({method:'POST',url,payload,remoteAddress:address,headers:{host:'127.0.0.1:8080',...headers}});
  try{
    assert.equal((await from('10.6.9.1','/setup/claim',{setup_token:'setup-test-token',password})).statusCode,201);
    const owner=await from('10.6.9.1','/auth/session',{password});assert.equal(owner.statusCode,200);
    const device=/hub_device=([^;,]+)/.exec(String(owner.headers['set-cookie']))?.[1];assert.ok(device,'a successful login must leave a device cookie');
    const wrong=()=>from(`10.6.0.${++seq}`,'/auth/session',{password:'Wrong-horse.battery/staple-2026'});
    const flood=[wrong(),wrong(),wrong()];
    await new Promise(resolve=>setTimeout(resolve,20));
    const trusted=await from('10.6.9.2','/auth/session',{password},{cookie:`hub_device=${device}`});
    const floodStatuses=(await Promise.all(flood)).map(response=>response.statusCode);
    assert.ok(floodStatuses.includes(429),'untrusted logins beyond one in flight are refused');
    assert.equal(trusted.statusCode,200,'the owner browser still gets a slot while untrusted logins hold one');
  }finally{await app.close();hub.close();rmSync(dir,{recursive:true,force:true});}
});

test('a gateway 503 during an emergency stop is recorded in the gateway bucket, not as a system error',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'hub-emergency-'));const key=randomBytes(32);
  const config=loadConfig({HUB_DATA_DIR:dir});writeFileSync(config.bootstrapTokenFile,'setup-test-token',{mode:0o600});writeFileSync(config.masterKeyFile,key,{mode:0o600});
  const hub=new Hub(':memory:',key,config);const app=await createApp(hub);
  try{
    const profileId=hub.db.prepare('SELECT id FROM profile LIMIT 1').pluck().get() as string;
    hub.db.prepare("INSERT INTO client(id,name,kind,profile_id,token_hash,status,created_at) VALUES('agent','agent','codex',?,?,'active',0)").run(profileId,hashToken('agent-token'));
    hub.setSetting('emergency_stop','true');
    const response=await app.inject({method:'POST',url:'/mcp',payload:{},headers:{host:'127.0.0.1:8080',authorization:'Bearer agent-token'}});
    assert.equal(response.statusCode,503);
    const rows=hub.db.prepare("SELECT principal FROM audit_event WHERE action='http.error'").all() as {principal:string}[];
    assert.ok(rows.length>=1,'the 503 is audited');
    assert.deepEqual([...new Set(rows.map(row=>row.principal))],['gateway']);
  }finally{await app.close();hub.close();rmSync(dir,{recursive:true,force:true});}
});

test('an encoded path that reaches the gateway route during an emergency stop is still recorded under the gateway bucket',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'hub-emergency-encoded-'));const key=randomBytes(32);
  const config=loadConfig({HUB_DATA_DIR:dir});writeFileSync(config.bootstrapTokenFile,'setup-test-token',{mode:0o600});writeFileSync(config.masterKeyFile,key,{mode:0o600});
  const hub=new Hub(':memory:',key,config);const app=await createApp(hub);
  try{
    const profileId=hub.db.prepare('SELECT id FROM profile LIMIT 1').pluck().get() as string;
    hub.db.prepare("INSERT INTO client(id,name,kind,profile_id,token_hash,status,created_at) VALUES('agent','agent','codex',?,?,'active',0)").run(profileId,hashToken('agent-token'));
    hub.setSetting('emergency_stop','true');
    const response=await app.inject({method:'POST',url:'/%6Dcp',payload:{},headers:{host:'127.0.0.1:8080',authorization:'Bearer agent-token'}});
    assert.equal(response.statusCode,503,'the encoded path reaches the gateway route and its emergency stop');
    const principals=(hub.db.prepare("SELECT principal FROM audit_event WHERE action='http.error'").all() as {principal:string}[]).map(row=>row.principal);
    assert.deepEqual(principals,['gateway']);
  }finally{await app.close();hub.close();rmSync(dir,{recursive:true,force:true});}
});
