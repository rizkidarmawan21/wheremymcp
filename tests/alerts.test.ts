import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from 'node:http';
import {Hub} from '../src/core.js';
import {loadConfig} from '../src/config.js';
import {createApp} from '../src/app.js';
import {exportConfig} from '../src/backup.js';
import {AlertChannel,alertsFor,attachAlerts,clean} from '../src/alerts.js';

const password='Alerts-test-password-123!';
const token='123456789:AAFakeTokenOnlyForTests_0123456789';
const chatId='-1009876543210';

// Every outbound call goes to this stub. The real Telegram API is never reached.
function stub(status=200){
 const calls:{url:string;body:any}[]=[];
 let next:number|'hang'=status;
 const fetcher=async(input:string|URL|Request,init?:RequestInit)=>{
  calls.push({url:String(input),body:JSON.parse(String(init?.body??'{}'))});
  if(next==='hang')return new Promise<Response>(()=>{});
  return new Response('{}',{status:next});
 };
 return {calls,fetcher,set:(value:number|'hang')=>{next=value;}};
}
const until=async(check:()=>boolean,label:string)=>{for(let i=0;i<400;i++){if(check())return;await new Promise(resolve=>setTimeout(resolve,5));}assert.fail('timed out: '+label);};

async function fixture(t:any,fetcher:ReturnType<typeof stub>['fetcher'],delayMs=0){
 const reservation=createServer();await new Promise<void>(resolve=>reservation.listen(0,'127.0.0.1',resolve));const reservedPort=(reservation.address() as any).port;await new Promise<void>(resolve=>reservation.close(()=>resolve()));
 const dir=await mkdtemp(join(tmpdir(),'wmcp-alerts-')),key=randomBytes(32),config=loadConfig({HUB_DATA_DIR:dir,HUB_PORT:String(reservedPort)});
 await writeFile(config.masterKeyFile,key,{mode:0o600});await writeFile(config.bootstrapTokenFile,'setup-token',{mode:0o600});
 const hub=new Hub(':memory:',key,config);
 const channel=attachAlerts(hub,new AlertChannel(hub,fetcher,delayMs));
 const app=await createApp(hub);const host=`127.0.0.1:${reservedPort}`;
 await app.inject({method:'POST',url:'/setup/claim',headers:{host},payload:{setup_token:'setup-token',password}});
 const login=await app.inject({method:'POST',url:'/auth/session',headers:{host},payload:{password}}),cookie=String(login.headers['set-cookie']).split(';')[0]!,csrf=login.json().csrf_token;
 const owner=(method:string,url:string,payload?:any)=>app.inject({method:method as any,url,headers:{host,cookie,'x-csrf-token':csrf},payload});
 t.after(async()=>{channel.close();await app.close();hub.close();await rm(dir,{recursive:true,force:true});});
 const defaultProfile=hub.db.prepare('SELECT id FROM profile WHERE is_default=1').pluck().get() as string;
 return {app,hub,owner,channel,host,defaultProfile,
  bearer:(value:string,url:string,method='GET')=>app.inject({method:method as any,url,headers:{host,authorization:'Bearer '+value}})};
}

// Turning alerts on sends one "Alert settings changed" message; it is waited for and cleared so each test counts its own.
async function enable(f:Awaited<ReturnType<typeof fixture>>,s:ReturnType<typeof stub>,enabled=true,target:any=undefined){
 const body:any={enabled,password};if(target!==undefined)body.telegram=target;
 const response=await f.owner('PUT','/api/v1/alerts',body);
 if(enabled&&response.statusCode===200){await until(()=>s.calls.length===1,'settings message');s.calls.length=0;}
 return response;
}

test('alerts are off by default and send nothing', async t=>{
 const s=stub();const f=await fixture(t,s.fetcher);
 assert.deepEqual((await f.owner('GET','/api/v1/alerts')).json(),{enabled:false,channel:'telegram',configured:false});
 await f.owner('POST','/api/v1/clients',{name:'Laptop',kind:'codex',profile_id:f.defaultProfile,password});
 await new Promise(resolve=>setTimeout(resolve,20));
 assert.equal(s.calls.length,0);
});

test('each event kind sends one message with its title, names and time only', async t=>{
 const s=stub();const f=await fixture(t,s.fetcher);
 const put=await enable(f,s,true,{token,chat_id:chatId});assert.equal(put.statusCode,200,put.body);
 const cases:Array<[any,string]>=[
  [{principal:'owner',action:'client.create',resource:'x'},'Client created'],
  [{principal:'owner',action:'client.rotate',resource:'x'},'Client token rotated'],
  [{principal:'owner',action:'client.revoke',resource:'x'},'Client revoked'],
  [{principal:'owner',action:'client.management.update',resource:'x'},'Management access changed'],
  [{principal:'x',action:'client.ip_new',resource:'x',detail:'ip:203.0.113.7'},'Token used from a new address'],
  [{principal:'x',action:'client.ip_refused',resource:'x',detail:'ip:203.0.113.8'},'Token refused from a blocked address'],
  [{principal:'owner',action:'upstream.write_policy',resource:'x',detail:'allow'},'Write policy changed to Run everything'],
  [{principal:'owner',action:'upstream.update',resource:'x',detail:'endpoint_or_account'},'Server address or account changed'],
  [{principal:'owner',action:'upstream.disable',resource:'x'},'Server disabled'],
  [{principal:'owner',action:'upstream.approve',resource:'x'},'Server enabled'],
  [{principal:'owner',action:'tool.approve',resource:'x'},'Tool class or enable changed'],
  [{principal:'owner',action:'upstream.tools.auto_approve',resource:'x'},'Tools enabled in bulk'],
  [{principal:'owner',action:'profile.grants.update',resource:'x'},'Profile access changed'],
  [{principal:'owner',action:'emergency_stop.update',detail:'enabled'},'Emergency stop turned on'],
  [{principal:'management:m1',action:'upstream.delete',resource:'x',label:'Docs server'},'Management deleted an item'],
 ];
 for(const [event,_title] of cases)f.hub.audit(event);
 await until(()=>s.calls.length>=cases.length,'all kinds');
 const texts=s.calls.map(call=>call.body.text as string);
 cases.forEach(([,title],index)=>{assert.ok(texts[index]!.startsWith('wheremymcp: '+title),texts[index]);});
 assert.ok(texts[4]!.includes('IP: 203.0.113.7'));
 assert.ok(texts[14]!.includes('Item: Docs server'));
 for(const text of texts){assert.ok(text.includes('\nTime: '),text);assert.ok(text.includes('\nIP: '),text);}
});

test('write policy alerts only when loosened, owner deletes stay quiet', async t=>{
 const s=stub();const f=await fixture(t,s.fetcher);
 await enable(f,s,true,{token,chat_id:chatId});
 f.hub.audit({principal:'owner',action:'upstream.write_policy',resource:'x',detail:'approve'});
 f.hub.audit({principal:'owner',action:'upstream.write_policy',resource:'x',detail:'deletes_only'});
 f.hub.audit({principal:'owner',action:'upstream.update',resource:'x'});
 f.hub.audit({principal:'owner',action:'upstream.delete',resource:'x',label:'Gone'});
 await until(()=>s.calls.length>=1,'deletes only write policy');
 await new Promise(resolve=>setTimeout(resolve,20));
 assert.equal(s.calls.length,1);
 assert.ok(s.calls[0]!.body.text.includes('Ask for deletes only'));
});

test('no secret, chat id or argument reaches the payload or the stored settings', async t=>{
 const s=stub();const f=await fixture(t,s.fetcher);
 await enable(f,s,true,{token,chat_id:chatId});
 f.hub.audit({principal:'owner',action:'emergency_stop.update',detail:'enabled'});
 await until(()=>s.calls.length===1,'one message');
 // The chat ID is in the request body, which Telegram needs; the message text must not carry it.
 const sent=s.calls[0]!.body.text as string;
 assert.ok(!sent.includes(token.split(':')[1]!),'token in payload');
 assert.ok(!sent.includes(chatId),'chat id in payload');
 assert.equal(s.calls[0]!.url,`https://api.telegram.org/bot${token}/sendMessage`);
 const stored=f.hub.setting('alerts:target')!;
 assert.ok(!stored.includes(token.split(':')[1]!) && !stored.includes(chatId));
 const view=(await f.owner('GET','/api/v1/alerts')).body;
 assert.ok(!view.includes(token.split(':')[1]!) && !view.includes(chatId));
 assert.ok(!JSON.stringify(exportConfig(f.hub)).includes(token.split(':')[1]!));
 const audit=JSON.stringify(f.hub.db.prepare('SELECT * FROM audit_event').all());
 assert.ok(!audit.includes(token.split(':')[1]!) && !audit.includes(chatId));
});

test('names chosen by a thief are cleaned: no line break, bidi or control character', async t=>{
 const s=stub();const f=await fixture(t,s.fetcher);
 await enable(f,s,true,{token,chat_id:chatId});
 // The API refuses such a name, so the row is written directly, as an older or edited database could hold it.
 const evil='Bob\nServer: forged\u202E\u0007 '+'x'.repeat(300);
 const created=await f.owner('POST','/api/v1/clients',{name:'Laptop',kind:'codex',profile_id:f.defaultProfile,password});
 assert.equal(created.statusCode,201,created.body);
 f.hub.db.prepare('UPDATE client SET name=? WHERE id=?').run(evil,created.json().client.id);
 await f.owner('POST',`/api/v1/clients/${created.json().client.id}/rotate`,{password});
 await until(()=>s.calls.length>=2,'create and rotate messages');
 const text=s.calls[1]!.body.text as string;
 const lines=text.split('\n');
 assert.equal(lines.length,4,text);
 assert.ok(lines[1]!.startsWith('Client: Bob Server: forged '),text);
 assert.ok(!/[\u202E\u0007]/.test(text));
 assert.ok(lines[1]!.length<=90);
 assert.equal(clean('a\u2066b\tc\r\nd',50),'a b c d');
});

test('a flood is limited per kind, policy and client kinds keep their own quota, and held events are summarised', async t=>{
 const s=stub();const f=await fixture(t,s.fetcher);
 await enable(f,s,true,{token,chat_id:chatId});
 for(let i=0;i<5;i++)f.hub.audit({principal:'management:m1',action:'upstream.delete',resource:'x',label:`Server ${i}`});
 f.hub.audit({principal:'owner',action:'client.revoke',resource:'x'});
 await until(()=>s.calls.length>=2,'delete once, client once');
 await new Promise(resolve=>setTimeout(resolve,20));
 assert.equal(s.calls.length,2,'one delete and one client message, the rest held');
 assert.ok(s.calls[0]!.body.text.startsWith('wheremymcp: Management deleted an item'));
 assert.ok(s.calls[1]!.body.text.startsWith('wheremymcp: Client revoked'));
 (f.channel as any).flushSummary(Date.now());
 await until(()=>s.calls.length===3,'summary');
 const summary=s.calls[2]!.body.text as string;
 assert.ok(summary.includes('Management deleted an item: 4'),summary);
 assert.ok(summary.startsWith('wheremymcp: alerts held back by the flood limit'));
});

test('a refused send leaves the action alone, retries three times, audits alert.failed and shows a warning', async t=>{
 const s=stub(200);const f=await fixture(t,s.fetcher);
 await enable(f,s,true,{token,chat_id:chatId});
 s.set(500);
 const created=await f.owner('POST','/api/v1/clients',{name:'Laptop',kind:'codex',profile_id:f.defaultProfile,password});
 assert.equal(created.statusCode,201);
 await until(()=>s.calls.length>=3,'three tries');
 await until(()=>f.hub.db.prepare("SELECT count(*) FROM audit_event WHERE action='alert.failed'").pluck().get()===1,'audit alert.failed');
 const failed=f.hub.db.prepare("SELECT principal,outcome,detail FROM audit_event WHERE action='alert.failed'").get() as any;
 assert.deepEqual(failed,{principal:'system',outcome:'failure',detail:JSON.stringify({code:'http_500'})});
 const overview=(await f.owner('GET','/api/v1/overview')).json();
 assert.equal(typeof overview.alerts_failed_at,'number');
 s.set(200);
 const test=await f.owner('POST','/api/v1/alerts/test',{});
 assert.equal(test.statusCode,200,test.body);
 assert.equal((await f.owner('GET','/api/v1/overview')).json().alerts_failed_at,null);
});

test('the test message answers whether the target accepts messages, and a refusal says so', async t=>{
 const s=stub(401);const f=await fixture(t,s.fetcher);
 await enable(f,s,false,{token,chat_id:chatId});
 const refused=await f.owner('POST','/api/v1/alerts/test',{});
 assert.equal(refused.statusCode,502);
 assert.equal(refused.json().error,'alert_send_failed');
 assert.equal(s.calls.length,1,'test sends once, without retries');
 assert.ok(!refused.body.includes(token.split(':')[1]!));
});

test('an action is never held up by a send that does not finish', async t=>{
 const s=stub();const f=await fixture(t,s.fetcher);
 await enable(f,s,true,{token,chat_id:chatId});
 s.set('hang');
 const created=await f.owner('POST','/api/v1/clients',{name:'Laptop',kind:'codex',profile_id:f.defaultProfile,password});
 assert.equal(created.statusCode,201);
});

test('settings need the owner and a step-up; management and a client token are refused', async t=>{
 const s=stub();const f=await fixture(t,s.fetcher);
 const created=await f.owner('POST','/api/v1/clients',{name:'Laptop',kind:'codex',profile_id:f.defaultProfile,password});
 const bearer=created.json().token as string;
 assert.equal((await f.bearer(bearer,'/api/v1/alerts')).statusCode,403);
 assert.equal((await f.bearer(bearer,'/api/v1/alerts','PUT')).statusCode,403);
 assert.equal((await f.bearer(bearer,'/api/v1/alerts/test','POST')).statusCode,403);
 const wrong=await f.owner('PUT','/api/v1/alerts',{enabled:true,telegram:{token,chat_id:chatId},password:'wrong-password-1234'});
 assert.equal(wrong.statusCode,403);
 assert.equal(f.hub.setting('alerts:enabled'),undefined);
 const invalid=await enable(f,s,true,{token:'not-a-token',chat_id:chatId});
 assert.equal(invalid.statusCode,400);
 const noTarget=await enable(f,s,true);
 assert.equal(noTarget.statusCode,400);
});

test('the channel only ever posts to the fixed Telegram host', async t=>{
 const s=stub();const f=await fixture(t,s.fetcher);
 await enable(f,s,true,{token,chat_id:chatId});
 f.hub.audit({principal:'owner',action:'emergency_stop.update',detail:'disabled'});
 await until(()=>s.calls.length===1,'one message');
 for(const call of s.calls)assert.ok(call.url.startsWith('https://api.telegram.org/bot'),call.url);
 assert.equal(alertsFor(f.hub),f.channel);
});

test('a delete that runs directly or is approved is alerted; a read or write approval is not', async t=>{
 const s=stub();const f=await fixture(t,s.fetcher);
 await enable(f,s,true,{token,chat_id:chatId});
 f.hub.db.prepare("INSERT INTO upstream(id,name,url,status,created_at) VALUES('u1','Dokploy','https://example.invalid/mcp','active',0)").run();
 f.hub.db.prepare("INSERT INTO tool(id,upstream_id,name,gateway_name,input_schema,fingerprint,risk,enabled) VALUES('t1','u1','app-delete','dokploy__app-delete','{}','f','delete',1)").run();
 f.hub.db.prepare("INSERT INTO tool(id,upstream_id,name,gateway_name,input_schema,fingerprint,risk,enabled) VALUES('t2','u1','app-read','dokploy__app-read','{}','f','read',1)").run();
 const created=await f.owner('POST','/api/v1/clients',{name:'Laptop',kind:'codex',profile_id:f.defaultProfile,password});
 const clientId=created.json().client.id as string;
 await until(()=>s.calls.length>=1,'client created');
 s.calls.length=0;
 f.hub.audit({principal:clientId,action:'tool.run_direct',resource:'t1',outcome:'success',detail:'write_policy_allow'});
 f.hub.audit({principal:clientId,action:'approval.use',resource:'t1',outcome:'success',detail:'approved_in_dashboard'});
 f.hub.audit({principal:clientId,action:'approval.use',resource:'t2',outcome:'success',detail:'approved_in_dashboard'});
 f.hub.audit({principal:clientId,action:'tool.run_direct',resource:'t2',outcome:'success',detail:'write_policy_allow'});
 await until(()=>s.calls.length>=1,'run_direct message');
 await new Promise(resolve=>setTimeout(resolve,30));
 // The second approval.use and run_direct of the same kind fall in the one-minute window, so only the first of each kind is sent.
 assert.equal(s.calls.length,1,s.calls.map(c=>c.body.text).join('\n---\n'));
 const text=s.calls[0]!.body.text as string;
 assert.ok(text.startsWith('wheremymcp: Delete ran'),text);
 assert.ok(text.includes(`Client: Laptop`),text);
 assert.ok(text.includes('Server: Dokploy'),text);
 assert.ok(text.includes('Tool: app-delete'),text);
 assert.ok(!text.includes('app-read'),text);
});
