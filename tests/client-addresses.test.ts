import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from 'node:http';
import {Client,StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {Hub} from '../src/core.js';
import {loadConfig} from '../src/config.js';
import {createApp} from '../src/app.js';
import {admitAddress,canonicalAddress,parseRange,rangeText,readAllowedAddresses,validateAllowedAddresses,writeAllowedAddresses} from '../src/addresses.js';

const password='Client-address-test-123!';
// Trusted proxy range used by the fixture. Documentation and CGNAT ranges only.
const trusted='100.64.0.0/16';

async function fixture(t:any){
 const reservation=createServer();await new Promise<void>(resolve=>reservation.listen(0,'127.0.0.1',resolve));const reservedPort=(reservation.address() as any).port;await new Promise<void>(resolve=>reservation.close(()=>resolve()));
 const dir=await mkdtemp(join(tmpdir(),'wmcp-client-addresses-')),key=randomBytes(32),config=loadConfig({HUB_DATA_DIR:dir,HUB_PORT:String(reservedPort),HUB_TRUSTED_PROXIES:trusted});
 await writeFile(config.masterKeyFile,key,{mode:0o600});await writeFile(config.bootstrapTokenFile,'setup-token',{mode:0o600});
 const hub=new Hub(':memory:',key,config),app=await createApp(hub);const host=`127.0.0.1:${reservedPort}`;
 await app.inject({method:'POST',url:'/setup/claim',headers:{host},payload:{setup_token:'setup-token',password}});
 const login=await app.inject({method:'POST',url:'/auth/session',headers:{host},payload:{password}}),cookie=String(login.headers['set-cookie']).split(';')[0]!,csrf=login.json().csrf_token;
 const owner=(method:string,url:string,payload?:any)=>app.inject({method:method as any,url,headers:{host,cookie,'x-csrf-token':csrf},payload});
 const clients:Client[]=[];
 await app.listen({host:'127.0.0.1',port:reservedPort});const port=(app.server.address() as any).port;
 const connect=async(token:string,path='/mcp/manage')=>{const c=new Client({name:'client-addresses-test',version:'1'},{versionNegotiation:{mode:'auto'}});clients.push(c);await c.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}${path}`),{requestInit:{headers:{authorization:'Bearer '+token,host}}}));return c;};
 t.after(async()=>{for(const c of clients)await c.close().catch(()=>{});await app.close();hub.close();await rm(dir,{recursive:true,force:true});});
 const agent=async(name:string,allowed?:string[])=>{
  const created=await owner('POST','/api/v1/clients',{name,kind:'codex',profile_id:defaultProfile(hub),password});assert.equal(created.statusCode,201,created.body);
  const id=created.json().client.id as string;
  if(allowed){const put=await owner('PUT',`/api/v1/clients/${id}/addresses`,{allowed_ips:allowed,password});assert.equal(put.statusCode,200,put.body);}
  return {id,token:created.json().token as string};
 };
 // A request as the gateway would see it: the socket address is set by the test, and forwarding headers are only honoured from trusted peers.
 const call=(method:string,url:string,token:string,remoteAddress:string,headers:Record<string,string>={})=>app.inject({method:method as any,url,headers:{host,authorization:'Bearer '+token,...headers},remoteAddress});
 return {app,hub,owner,agent,call,connect,host,port};
}
const defaultProfile=(hub:Hub)=>hub.db.prepare('SELECT id FROM profile WHERE is_default=1').pluck().get() as string;
const refusals=(hub:Hub,id:string)=>hub.db.prepare("SELECT detail FROM audit_event WHERE action='client.ip_refused' AND resource=?").all(id) as {detail:string}[];

test('addresses are canonical: IPv4, IPv6, CIDR and IPv4-mapped forms all compare equal', () => {
  assert.equal(canonicalAddress('::ffff:203.0.113.7'), '203.0.113.7');
  assert.equal(canonicalAddress('2001:DB8::0:1'), '2001:db8::1');
  assert.equal(canonicalAddress('not-an-address'), undefined);
  assert.equal(canonicalAddress('fe80::1%eth0'), undefined);
  assert.equal(rangeText(parseRange('::ffff:203.0.113.0/120')), '203.0.113.0/24');
  assert.equal(rangeText(parseRange('203.0.113.7')), '203.0.113.7');
  assert.equal(rangeText(parseRange('2001:db8::/32')), '2001:db8::/32');
  assert.deepEqual(validateAllowedAddresses(['::ffff:203.0.113.7','2001:DB8::/32'],[]), ['203.0.113.7','2001:db8::/32']);
});

test('invalid, over-broad and duplicate entries are refused', () => {
  for (const entry of ['x','203.0.113.0/33','2001:db8::/129','203.0.113.0/','::/0','0.0.0.0/0','::ffff:0:0/80','203.0.113.7%eth0'])
    assert.throws(() => validateAllowedAddresses([entry],[]), {statusCode:400}, entry);
  assert.throws(() => validateAllowedAddresses(['203.0.113.7','203.0.113.7'],[]), {statusCode:400});
  assert.throws(() => validateAllowedAddresses(Array.from({length:33},(_,i)=>`203.0.113.${i}`),[]), {statusCode:400});
});

test('a range that is, contains or sits inside a trusted proxy address or range is refused', () => {
  for (const entry of ['100.64.0.0/16','100.64.7.0/24','100.64.7.9','100.0.0.0/8','0.0.0.0/1'])
    assert.throws(() => validateAllowedAddresses([entry],['100.64.7.9','100.64.0.0/16']), {statusCode:400}, entry);
  assert.deepEqual(validateAllowedAddresses(['203.0.113.0/24'],['100.64.7.9','100.64.0.0/16']), ['203.0.113.0/24']);
  assert.throws(() => validateAllowedAddresses(['::ffff:100.64.7.9'],['100.64.7.9']), {statusCode:400});
});

test('IPv6 ranges never match IPv4 clients, and an IPv6 range covering a trusted IPv4 proxy is refused', async t => {
  // ::/1, ::/80 and ::ffff:0:0:0/64 all cover the IPv4-mapped form of the proxy below, so they are refused at save time.
  for (const entry of ['::/1', '::/80', '::ffff:0:0:0/64'])
    assert.throws(() => validateAllowedAddresses([entry], ['100.64.7.9']), {statusCode: 400}, entry);
  // Without such a proxy they are valid lists, and they admit IPv6 addresses only.
  assert.deepEqual(validateAllowedAddresses(['::/1', '::/80', '::ffff:0:0:0/64'], ['8000::1']), ['::/1', '::/80', '::ffff:0:0:0/64']);
  const dir = await mkdtemp(join(tmpdir(), 'wmcp-client-addresses-family-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const key = randomBytes(32), config = loadConfig({HUB_DATA_DIR: dir});
  await writeFile(config.masterKeyFile, key, {mode:0o600});
  const hub = new Hub(':memory:', key, config);
  t.after(() => hub.close());
  const id = '00000000-0000-4000-8000-000000000002';
  writeAllowedAddresses(hub, id, ['::/1', '::/80', '::ffff:0:0:0/64']);
  assert.equal(admitAddress(hub, id, '203.0.113.7'), false, 'an IPv4 client is not in an IPv6 range');
  assert.equal(admitAddress(hub, id, '100.64.7.9'), false, 'the IPv4 proxy address is not in an IPv6 range');
  assert.equal(admitAddress(hub, id, '2001:db8::5'), true);
});

test('admitAddress: an empty list allows any address, a list allows its members only and audits one refusal per window', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'wmcp-client-addresses-unit-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const key = randomBytes(32), config = loadConfig({HUB_DATA_DIR: dir});
  await writeFile(config.masterKeyFile, key, {mode:0o600});
  const hub = new Hub(':memory:', key, config);
  t.after(() => hub.close());
  const id = '00000000-0000-4000-8000-000000000001';
  assert.equal(admitAddress(hub, id, '198.51.100.9'), true);
  writeAllowedAddresses(hub, id, ['203.0.113.0/24','2001:db8::/32']);
  assert.equal(admitAddress(hub, id, '203.0.113.200'), true);
  assert.equal(admitAddress(hub, id, '::ffff:203.0.113.201'), true);
  assert.equal(admitAddress(hub, id, '2001:DB8::77'), true);
  assert.equal(admitAddress(hub, id, '203.0.114.1'), false);
  assert.equal(admitAddress(hub, id, '2001:db9::1'), false);
  assert.equal(admitAddress(hub, id, undefined), false);
  assert.equal(admitAddress(hub, id, 'junk'), false);
  assert.deepEqual(readAllowedAddresses(hub, id), ['203.0.113.0/24','2001:db8::/32']);
  assert.equal(refusals(hub, id).length, 1, 'one refusal audited in the window');
  assert.match(refusals(hub, id)[0]!.detail, /ip:203\.0\.114\.1/, 'the first refused address is in the detail');
  writeAllowedAddresses(hub, id, []);
  assert.equal(readAllowedAddresses(hub, id).length, 0);
  assert.equal(admitAddress(hub, id, '198.51.100.9'), true, 'an empty list is stored as no setting');
});

test('owner sets a list; members pass, others get the same 401 as a bad token; forged forwarding headers never reach the check', async t => {
  const f = await fixture(t);
  const a = await f.agent('laptop', ['203.0.113.0/24','2001:db8::/32']);
  const ok = await f.call('GET', '/mcp', a.token, '203.0.113.9');
  assert.equal(ok.statusCode, 405, 'allowed IPv4 reaches the handler');
  assert.equal((await f.call('GET', '/mcp', a.token, '2001:DB8::5')).statusCode, 405, 'allowed IPv6 reaches the handler');
  assert.equal((await f.call('GET', '/mcp', a.token, '::ffff:203.0.113.9')).statusCode, 405, 'mapped address is the IPv4 address');
  const refused = await f.call('GET', '/mcp', a.token, '198.51.100.9');
  const bad = await f.call('GET', '/mcp', 'umcp_not-a-real-token', '203.0.113.9');
  assert.equal(refused.statusCode, 401);
  assert.equal(bad.statusCode, 401);
  assert.equal(refused.json().error, bad.json().error);
  assert.equal(refused.json().message, bad.json().message, 'refused reads like a bad token');
  // Bypass attempts: a forged X-Forwarded-For or Forwarded from a peer outside the trusted range is rejected before auth.
  const forged = await f.call('GET', '/mcp', a.token, '198.51.100.9', {'x-forwarded-for': '203.0.113.9'});
  assert.equal(forged.statusCode, 403);
  assert.equal(forged.json().message, 'Forwarded headers from untrusted proxy');
  assert.equal((await f.call('GET', '/mcp', a.token, '198.51.100.9', {forwarded: 'for=203.0.113.9'})).statusCode, 403);
  // x-real-ip is not a forwarding header the gateway trusts: the socket address is what counts, so it is refused.
  assert.equal((await f.call('GET', '/mcp', a.token, '198.51.100.9', {'x-real-ip': '203.0.113.9'})).statusCode, 401);
  assert.equal(refusals(f.hub, a.id).length, 1, 'the refusal is audited once in the window');
  assert.match(refusals(f.hub, a.id)[0]!.detail, /ip:198\.51\.100\.9/);
});

test('history lists the addresses that passed, with times, and not the refused ones', async t => {
  const f = await fixture(t);
  const a = await f.agent('phone', ['203.0.113.0/24']);
  await f.call('GET', '/mcp', a.token, '203.0.113.9');
  await f.call('GET', '/mcp', a.token, '198.51.100.9');
  const view = (await f.owner('GET', `/api/v1/clients/${a.id}/addresses`)).json();
  assert.deepEqual(view.allowed_ips, ['203.0.113.0/24']);
  assert.deepEqual(view.seen.map((entry: any) => entry.ip), ['203.0.113.9']);
  assert(view.seen[0].first_seen > 0 && view.seen[0].last_seen >= view.seen[0].first_seen);
  assert.equal(f.hub.db.prepare('SELECT count(*) FROM client WHERE id=? AND status=\'active\'').pluck().get(a.id), 1);
});

test('a management client reads the audit log without the address of a refused token; the owner still sees it', async t => {
  const f = await fixture(t);
  const a = await f.agent('audited', ['203.0.113.0/24']);
  assert.equal((await f.call('GET', '/mcp', a.token, '198.51.100.9')).statusCode, 401);
  const issued = (await f.owner('POST', '/api/v1/management/clients', {name:'Reader', scopes:['read'], password})).json();
  const reader = await f.connect(issued.token);
  const read = await reader.callTool({name:'audit_list', arguments:{limit:100}});
  assert.equal(read.isError, undefined);
  const text = JSON.stringify(read.content);
  assert(text.includes('client.ip_refused'), 'the refusal is listed');
  assert.equal(text.includes('198.51.100.9'), false, 'the management reader does not see the address');
  const overview = await reader.callTool({name:'overview_get', arguments:{}});
  assert.equal(overview.isError, undefined);
  assert(JSON.stringify(overview.content).includes('client.ip_refused'), 'the overview lists the refusal');
  assert.equal(JSON.stringify(overview.content).includes('198.51.100.9'), false, 'the management overview does not show the address');
  const owner = (await f.owner('GET', '/api/v1/audit?action=client.ip_refused')).json();
  assert(JSON.stringify(owner.events).includes('ip:198.51.100.9'), 'the owner sees the address');
  assert(JSON.stringify((await f.owner('GET', '/api/v1/overview')).json().recent_events).includes('ip:198.51.100.9'), 'the owner overview shows the address');
});

test('the owner edits the list with a password, validation applies, and management cannot read or change it', async t => {
  const f = await fixture(t);
  const a = await f.agent('tablet');
  const wrong = await f.owner('PUT', `/api/v1/clients/${a.id}/addresses`, {allowed_ips:['203.0.113.0/24'], password:'wrong-password-123'});
  assert.equal(wrong.statusCode, 403);
  assert.deepEqual(readAllowedAddresses(f.hub, a.id), []);
  for (const entry of ['0.0.0.0/0', '::/0', '100.64.7.0/24'])
    assert.equal((await f.owner('PUT', `/api/v1/clients/${a.id}/addresses`, {allowed_ips:[entry], password})).statusCode, 400, entry);
  const saved = await f.owner('PUT', `/api/v1/clients/${a.id}/addresses`, {allowed_ips:['203.0.113.0/24'], password});
  assert.deepEqual(saved.json().allowed_ips, ['203.0.113.0/24']);
  assert.equal((await f.owner('GET', `/api/v1/clients/${a.id}/addresses`)).json().allowed_ips.length, 1);
  assert.equal((await f.owner('GET', '/api/v1/clients/00000000-0000-4000-8000-0000000000ff/addresses')).statusCode, 404);
  // The owner's own session is not filtered by the list, so the owner cannot be locked out by it.
  assert.equal((await f.owner('GET', '/api/v1/overview')).statusCode, 200);
  assert.equal((await f.owner('GET', '/api/v1/clients')).statusCode, 200);
  // The list is stored in settings, never returned by the management client list.
  assert.equal(JSON.stringify((await f.owner('GET', '/api/v1/clients')).json()).includes('203.0.113'), false);
});

test('/mcp/manage with an older management token checks the list on the outer request', async t => {
  const f = await fixture(t);
  const issued = (await f.owner('POST', '/api/v1/management/clients', {name:'Older', scopes:['read'], password})).json();
  // The owner edits the list of an older token through the same route as an agent client.
  const put = await f.owner('PUT', `/api/v1/clients/${issued.client.id}/addresses`, {allowed_ips:['203.0.113.0/24'], password});
  assert.equal(put.statusCode, 200, put.body);
  assert.deepEqual(f.hub.setting('client_ips:' + issued.client.id) && JSON.parse(f.hub.setting('client_ips:' + issued.client.id)!), ['203.0.113.0/24']);
  const path = '/mcp/manage';
  const headers = {host: f.host, authorization: 'Bearer ' + issued.token};
  assert.equal((await f.app.inject({method:'GET', url:path, headers, remoteAddress:'198.51.100.9'})).statusCode, 401);
  assert.equal((await f.app.inject({method:'GET', url:path, headers, remoteAddress:'203.0.113.9'})).statusCode, 405);
  assert.equal((await f.app.inject({method:'GET', url:path, headers: {...headers, 'x-forwarded-for':'203.0.113.9'}, remoteAddress:'198.51.100.9'})).statusCode, 403);
});

test('a management client creates a client that inherits its list, and rotates one without a list to take the list', async t => {
  const f = await fixture(t);
  const issued = (await f.owner('POST', '/api/v1/management/clients', {name:'Manager', scopes:['read','write'], password})).json();
  // The manager's own list admits the loopback address of the test connection and nothing else.
  f.hub.setSetting('client_ips:' + issued.client.id, JSON.stringify(['127.0.0.1/32']));
  const manager = await f.connect(issued.token);
  const args = {name:'Inherits', kind:'codex', profile_id:defaultProfile(f.hub)};
  assert.equal((await manager.callTool({name:'client_create', arguments:args})).isError, true);
  const createId = (await f.owner('GET', '/api/v1/approvals/pending')).json().management[0].id;
  await f.owner('POST', `/api/v1/management/approvals/${createId}/approve`);
  const made = await manager.callTool({name:'client_create', arguments:args});
  assert.equal(made.isError, undefined);
  const childId = f.hub.db.prepare("SELECT id FROM client WHERE name='Inherits'").pluck().get() as string;
  assert.deepEqual(readAllowedAddresses(f.hub, childId), ['127.0.0.1/32']);
  // Rotation: a target with its own list keeps it; a target without one takes the manager's.
  const own = await f.agent('own-list', ['203.0.113.0/24']);
  const bare = await f.agent('bare');
  const rotate = async (id: string) => {
    assert.equal((await manager.callTool({name:'client_rotate', arguments:{id}})).isError, true);
    const pending = (await f.owner('GET', '/api/v1/approvals/pending')).json().management.find((entry: any) => entry.operation === 'client_rotate');
    await f.owner('POST', `/api/v1/management/approvals/${pending.id}/approve`);
    assert.equal((await manager.callTool({name:'client_rotate', arguments:{id}})).isError, undefined);
  };
  await rotate(own.id);
  assert.deepEqual(readAllowedAddresses(f.hub, own.id), ['203.0.113.0/24']);
  await rotate(bare.id);
  assert.deepEqual(readAllowedAddresses(f.hub, bare.id), ['127.0.0.1/32']);
});
