import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, readdirSync, statSync } from 'node:fs';
import Database from 'better-sqlite3';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hub, hashToken, SCHEMA_VERSION } from '../src/core.js';
import { loadConfig } from '../src/config.js';
// The older releases these fixtures imitate have no policy triggers, and SQLite refuses to drop a column a trigger names.
const dropPolicyTriggers='DROP TRIGGER IF EXISTS writes_direct_policy_reset;DROP TRIGGER IF EXISTS writes_direct_endpoint_reset;DROP TRIGGER IF EXISTS writes_direct_upstream_delete;DROP TRIGGER IF EXISTS writes_direct_connection_reset;';

test('vault binds ciphertext to a record and rejects tampering or the wrong key', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-core-'));
  const config = loadConfig({ HUB_DATA_DIR: dir });
  const hub = new Hub(':memory:', randomBytes(32), config);
  try {
    const ciphertext = hub.seal('credential-canary', 'connection:a');
    assert.equal(JSON.parse(ciphertext).v, 2);
    assert.ok(JSON.parse(ciphertext).wrapped_key);
    assert.equal(hub.open(ciphertext, 'connection:a'), 'credential-canary');
    assert.throws(() => hub.open(ciphertext, 'connection:b'));
    const pieces = JSON.parse(ciphertext); pieces.tag = randomBytes(16).toString('base64');
    assert.throws(() => hub.open(JSON.stringify(pieces), 'connection:a'));
    const other = new Hub(':memory:', randomBytes(32), config);
    assert.throws(() => other.open(ciphertext, 'connection:a')); other.close();
    assert.equal(ciphertext.includes('credential-canary'), false);
  } finally { hub.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('schema is versioned, singleton owner enforced, empty default profile has no grants', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-core-'));
  const hub = new Hub(':memory:', randomBytes(32), loadConfig({ HUB_DATA_DIR: dir }));
  try {
    assert.equal((hub.db.prepare('SELECT COUNT(*) AS n FROM schema_migration').get() as any).n, SCHEMA_VERSION);
    assert.equal((hub.db.prepare('SELECT COUNT(*) AS n FROM profile WHERE is_default=1').get() as any).n, 1);
    assert.equal((hub.db.prepare('SELECT COUNT(*) AS n FROM profile_grant').get() as any).n, 0);
    assert.throws(() => hub.db.prepare('INSERT INTO owner(id,password_hash,created_at) VALUES (2,?,?)').run('hash', Date.now()));
    assert.equal(hashToken('test').length, 64);
  } finally { hub.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('configuration refuses accidental public bind and insecure public origin', () => {
  assert.throws(() => loadConfig({ HUB_HOST: '0.0.0.0' }), /loopback|container/i);
  const vpn = 'http://100.64.0.10:8787';
  assert.throws(() => loadConfig({ HUB_ORIGIN: vpn }), /loopback/);
  assert.equal(loadConfig({ HUB_ORIGIN: vpn, HUB_PRIVATE_NETWORK: 'true' }).origin, vpn);
  for (const origin of ['http://8.8.8.8', 'http://100.128.0.1', 'http://hub.example.com']) assert.throws(() => loadConfig({ HUB_ORIGIN: origin, HUB_PRIVATE_NETWORK: 'true' }), /private IP/, origin);
  assert.throws(() => loadConfig({ HUB_ORIGIN: 'https://hub.example.com', HUB_PUBLIC_MODE: 'true', HUB_TRUSTED_PROXIES: '10.0.0.1', HUB_PRIVATE_NETWORK: 'true' }), /cannot be combined/);
  const proxied = (proxies: string) => loadConfig({ HUB_PUBLIC_MODE: 'true', HUB_ORIGIN: 'https://hub.example', HUB_TRUSTED_PROXIES: proxies }).trustedProxies;
  assert.deepEqual(proxied('100.64.0.0/16, 127.0.0.1'), ['100.64.0.0/16', '127.0.0.1']);
  for (const range of ['0.0.0.0/0', '8.8.8.0/24', '10.0.0.0/7', '100.64.0.0/33', '100.64.0.0/', 'fd00::/8']) assert.throws(() => proxied(range), /Trusted proxies/, range);
  assert.throws(() => loadConfig({ HUB_PUBLIC_MODE: 'true', HUB_ORIGIN: 'http://hub.example', HUB_TRUSTED_PROXIES: '127.0.0.1' }), /https/i);
  assert.throws(() => loadConfig({ HUB_PUBLIC_MODE: 'true', HUB_ORIGIN: 'https://hub.example' }), /prox/i);
  assert.equal(loadConfig({}).host, '127.0.0.1');
});

test('v3 upgrade preserves existing client credentials and never grants management implicitly',()=>{
 const dir=mkdtempSync(join(tmpdir(),'hub-v3-upgrade-')),key=randomBytes(32),config=loadConfig({HUB_DATA_DIR:dir}),path=join(dir,'hub.sqlite');
 let hub:Hub|undefined;
 try{
  hub=new Hub(path,key,config);const profile=hub.db.prepare('SELECT id FROM profile').pluck().get();
  hub.db.prepare('INSERT INTO client(id,name,kind,profile_id,token_hash,created_at) VALUES(?,?,?,?,?,?)').run('existing','Existing','codex',profile,hashToken('existing-token'),0);
  hub.db.prepare('INSERT INTO management_client(id,name,scopes,token_hash,expires_at,created_at) VALUES(?,?,?,?,?,?)').run('legacy','Legacy','["read"]',hashToken('legacy-token'),9999999999999,0);
  hub.db.exec(dropPolicyTriggers+'ALTER TABLE client DROP COLUMN management_scopes; ALTER TABLE upstream DROP COLUMN write_policy; ALTER TABLE upstream DROP COLUMN launch; DELETE FROM schema_migration WHERE version>=4');
  const before=hub.db.prepare('SELECT * FROM client').get() as any,legacy=hub.db.prepare('SELECT * FROM management_client').get();hub.close();hub=undefined;
  hub=new Hub(path,key,config);
  const {management_scopes,...after}=hub.db.prepare('SELECT * FROM client').get() as any;
  assert.equal(management_scopes,'[]');assert.deepEqual(after,before);assert.deepEqual(hub.db.prepare('SELECT * FROM management_client').get(),legacy);
  assert.equal(hub.db.prepare('SELECT max(version) FROM schema_migration').pluck().get(),SCHEMA_VERSION);
  const snapshot=readdirSync(dir).find(name=>name.includes('.pre-migration-v4-'));assert.ok(snapshot);assert.equal(statSync(join(dir,snapshot)).mode&0o777,0o600);
 }finally{hub?.close();rmSync(dir,{recursive:true,force:true});}
});

test('v6 upgrade marks imported servers without an approved tool as pending a live refresh',()=>{
 const dir=mkdtempSync(join(tmpdir(),'hub-v6-upgrade-')),key=randomBytes(32),config=loadConfig({HUB_DATA_DIR:dir}),path=join(dir,'hub.sqlite');
 let hub:Hub|undefined;
 try{
  hub=new Hub(path,key,config);
  hub.db.prepare('INSERT INTO upstream(id,name,url,status,created_at) VALUES(?,?,?,?,?)').run('imported','Imported','https://example.test/a','registered',0);
  hub.db.prepare('INSERT INTO upstream(id,name,url,status,created_at) VALUES(?,?,?,?,?)').run('reviewed','Reviewed','https://example.test/b','active',0);
  hub.db.prepare('INSERT INTO tool(id,upstream_id,name,gateway_name,input_schema,fingerprint,approved_fingerprint,risk) VALUES(?,?,?,?,?,?,?,?)').run('t1','imported','a','g1','{}','fp',null,'unreviewed');
  hub.db.prepare('INSERT INTO tool(id,upstream_id,name,gateway_name,input_schema,fingerprint,approved_fingerprint,risk) VALUES(?,?,?,?,?,?,?,?)').run('t2','reviewed','b','g2','{}','fp','fp','read');
  hub.db.prepare("INSERT INTO settings(key,value) VALUES('import_requires_refresh:imported','true'),('import_requires_refresh:reviewed','true')").run();
  hub.db.exec("DROP TABLE trusted_device; DELETE FROM schema_migration WHERE version>=7");hub.close();hub=undefined;
  hub=new Hub(path,key,config);
  assert.equal(hub.setting('import_pending:imported'),'true','an unapproved server keeps the import marker');
  assert.equal(hub.setting('import_pending:reviewed'),undefined,'a server with an approved tool is not treated as imported');
 }finally{hub?.close();rmSync(dir,{recursive:true,force:true});}
});

test('v5 upgrade gives generated tool names a readable form and keeps ids, grants and approvals',()=>{
 const dir=mkdtempSync(join(tmpdir(),'hub-v5-upgrade-')),key=randomBytes(32),config=loadConfig({HUB_DATA_DIR:dir}),path=join(dir,'hub.sqlite');
 let hub:Hub|undefined;
 try{
  hub=new Hub(path,key,config);const profile=hub.db.prepare('SELECT id FROM profile').pluck().get(),old=`u_${'a'.repeat(32)}__`;
  hub.db.prepare('INSERT INTO client(id,name,kind,profile_id,token_hash,created_at) VALUES(?,?,?,?,?,?)').run('c','C','codex',profile,'hash',0);
  hub.db.prepare('INSERT INTO upstream(id,name,url,status,created_at) VALUES(?,?,?,?,?)').run('u','Notes','https://example.test/mcp','active',0);
  for(const [id,name,gateway] of [['t1','add_note',old+'b'.repeat(64)],['t2','add.note',old+'c'.repeat(64)],['t3','custom','custom_name']])hub.db.prepare('INSERT INTO tool(id,upstream_id,name,gateway_name,input_schema,fingerprint) VALUES(?,?,?,?,?,?)').run(id,'u',name,gateway,'{}','fp');
  hub.db.prepare('INSERT INTO profile_grant VALUES(?,?,NULL,?)').run(profile,'t1','write');hub.db.prepare('INSERT INTO approval VALUES(?,?,?,?,?,NULL)').run('a','c','t1','h',1);
  hub.db.exec(dropPolicyTriggers+'ALTER TABLE upstream DROP COLUMN write_policy; ALTER TABLE upstream DROP COLUMN launch; DELETE FROM schema_migration WHERE version>=5');hub.close();hub=undefined;
  hub=new Hub(path,key,config);const names=hub.db.prepare('SELECT gateway_name FROM tool ORDER BY id').pluck().all() as string[];
  assert.ok(names.includes('notes__add_note'));assert.ok(names.some(name=>/^notes__add_note_[a-f0-9]{6}$/.test(name)));assert.equal(names[2],'custom_name');
  assert.deepEqual(hub.db.prepare('SELECT status,write_policy FROM upstream').get(),{status:'active',write_policy:'approve'});
  assert.equal(hub.db.prepare('SELECT count(*) FROM profile_grant').pluck().get(),1);assert.equal(hub.db.prepare('SELECT count(*) FROM approval').pluck().get(),1);
 }finally{hub?.close();rmSync(dir,{recursive:true,force:true});}
});

test('v1 upgrade snapshots existing data, preserves valid grants and indexes historical audit filters', () => {
  const dir=mkdtempSync(join(tmpdir(),'hub-migration-'));
  const dbPath=join(dir,'hub.sqlite'),key=randomBytes(32),config=loadConfig({HUB_DATA_DIR:dir});
  let hub:Hub|undefined;
  try {
    hub=new Hub(dbPath,key,config);
    const profile=(hub.db.prepare('SELECT id FROM profile').get() as any).id;
    const credential=hub.seal('migration-credential','connection:account');
    hub.db.prepare('INSERT INTO connection(id,provider,alias,status,credential,created_at) VALUES(?,?,?,?,?,?)').run('account','bearer','legacy-alias','active',credential,0);
    hub.db.prepare('INSERT INTO upstream(id,name,url,created_at) VALUES(?,?,?,?)').run('upstream','legacy','https://example.test/mcp',0);
    for(const name of ['valid','orphan'])hub.db.prepare('INSERT INTO tool(id,upstream_id,name,gateway_name,input_schema,fingerprint) VALUES(?,?,?,?,?,?)').run(name,'upstream',name,name,'{}','fp');
    hub.close();hub=undefined;
    const legacy=new Database(dbPath);
    try {
      legacy.exec(dropPolicyTriggers+`
        DROP INDEX audit_order; DROP INDEX audit_principal_order; DROP INDEX audit_profile_order; DROP INDEX audit_account_order; DROP INDEX audit_alias_order;
        ALTER TABLE audit_event DROP COLUMN profile_id; ALTER TABLE audit_event DROP COLUMN account_id; ALTER TABLE audit_event DROP COLUMN account_alias;
        CREATE INDEX audit_ts ON audit_event(ts); CREATE INDEX audit_principal ON audit_event(principal,ts);
        DROP TABLE profile_grant;
        CREATE TABLE profile_grant(profile_id TEXT NOT NULL REFERENCES profile(id) ON DELETE CASCADE,tool_id TEXT NOT NULL REFERENCES tool(id) ON DELETE CASCADE,connection_id TEXT,action_class TEXT NOT NULL CHECK(action_class IN ('read','write','delete')),PRIMARY KEY(profile_id,tool_id));
        DELETE FROM schema_migration WHERE version>=2;
        DROP TABLE management_client;
        ALTER TABLE client DROP COLUMN management_scopes;
        ALTER TABLE upstream DROP COLUMN write_policy; ALTER TABLE upstream DROP COLUMN launch;
      `);
      legacy.prepare('INSERT INTO profile_grant VALUES(?,?,?,?)').run(profile,'valid','account','read');
      legacy.prepare('INSERT INTO profile_grant VALUES(?,?,?,?)').run(profile,'orphan','missing-account','read');
      legacy.prepare('INSERT INTO audit_event VALUES(?,?,?,?,?,?,?,?)').run('event',123,'client','tool.call','valid','success',JSON.stringify({profile_id:profile,account_id:'account',account_alias:'legacy-alias'}),1);
    } finally {legacy.close();}
    hub=new Hub(dbPath,key,config);
    assert.equal(hub.open((hub.db.prepare('SELECT credential FROM connection WHERE id=?').get('account') as any).credential,'connection:account'),'migration-credential');
    assert.deepEqual(hub.db.prepare('SELECT tool_id,connection_id FROM profile_grant').all(),[{tool_id:'valid',connection_id:'account'}]);
    assert.deepEqual(hub.db.prepare('SELECT profile_id,account_id,account_alias FROM audit_event WHERE id=?').get('event'),{profile_id:profile,account_id:'account',account_alias:'legacy-alias'});
    assert.deepEqual(hub.db.pragma('foreign_key_check'),[]);
    assert.throws(()=>hub!.db.prepare('DELETE FROM connection WHERE id=?').run('account'),/FOREIGN KEY/);
    const queryPlan=hub.db.prepare('EXPLAIN QUERY PLAN SELECT * FROM audit_event WHERE profile_id=? ORDER BY ts DESC,id DESC LIMIT ?').all(profile,50) as {detail:string}[];
    assert(queryPlan.some(row=>row.detail.includes('audit_profile_order')));
    assert(!queryPlan.some(row=>row.detail.includes('TEMP B-TREE')));
    const snapshots=readdirSync(dir).filter(name=>name.includes('.pre-migration-v2-'));
    assert.equal(snapshots.length,1);
    const snapshotPath=join(dir,snapshots[0]!);
    assert.equal(statSync(snapshotPath).mode&0o777,0o600);
    const snapshot=new Database(snapshotPath,{readonly:true});
    try {
      assert.equal(snapshot.prepare('SELECT MAX(version) FROM schema_migration').pluck().get(),1);
      assert.equal(snapshot.prepare('SELECT COUNT(*) FROM profile_grant').pluck().get(),2);
    } finally {snapshot.close();}
  } finally {hub?.close();rmSync(dir,{recursive:true,force:true});}
});

test('audit pruning caps owner and system separately and bounds all other principals together',()=>{
  const dir = mkdtempSync(join(tmpdir(), 'hub-core-'));
  const config = loadConfig({ HUB_DATA_DIR: dir });
  const hub = new Hub(':memory:', randomBytes(32), config);
  try {
    const now = Date.now();
    const insert = hub.db.prepare('INSERT INTO audit_event(id,ts,principal,action,resource,outcome,detail) VALUES(?,?,?,?,?,?,?)');
    const count = (sql: string) => hub.db.prepare(sql).pluck().get() as number;
    hub.db.transaction(() => {
      insert.run('owner-login', now - 600_000, 'owner', 'auth.login', '', 'ok', '');
      insert.run('system-event', now - 600_000, 'system', 'setup.claim', '', 'ok', '');
      // Many distinct client principals: together they exceed the shared cap and must be trimmed to it.
      for (let c = 0; c < 1000; c++) for (let i = 0; i < 110; i++) insert.run(`client-${c}-${i}`, now - c * 200 - i, `client-${c}`, 'tool.call', 'tool', 'deny', '');
      // Owner events beyond the owner cap are trimmed, the oldest first.
      for (let i = 0; i < 100_010; i++) insert.run(`owner-${i}`, now - 1000 - i, 'owner', 'auth.login', '', 'ok', '');
      // A delegated manager floods its own bucket; the owner's and the clients' buckets are untouched by it.
      for (let i = 0; i < 100_010; i++) insert.run(`manager-${i}`, now - 2000 - i, 'management:manager-1', 'tool.call', 'tool', 'deny', '');
    })();
    hub.prune();
    assert.equal(count("SELECT count(*) FROM audit_event WHERE principal LIKE 'client-%'"), 100_000);
    assert.equal(count("SELECT count(*) FROM audit_event WHERE principal='owner'"), 100_000);
    assert.equal(count("SELECT count(*) FROM audit_event WHERE id='owner-login'"), 0, 'the oldest owner row is trimmed by the owner cap');
    assert.equal(count("SELECT count(*) FROM audit_event WHERE id='system-event'"), 1, 'system events survive a client flood');
    assert.equal(count("SELECT count(*) FROM audit_event WHERE principal='client-0' AND id='client-0-0'"), 1, 'the newest client row survives');
    assert.equal(count("SELECT count(*) FROM audit_event WHERE principal='management:manager-1'"), 100_000, 'a management flood is capped at its own bucket');
    assert.equal(count("SELECT count(*) FROM audit_event"), 300_001, 'total is owner + system + management + shared caps');
  } finally {hub?.close();rmSync(dir,{recursive:true,force:true});}
});
