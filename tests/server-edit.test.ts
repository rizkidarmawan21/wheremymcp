import assert from 'node:assert/strict';
import {test} from 'node:test';
import {accessPlan, editEffect, grantCoverage, sendsWritePolicy} from '../web/src/lib/server-edit.js';

const remote = {id: 's1', name: 'Remote', url: 'https://mcp.example.test/mcp', connection_id: 'acc1', status: 'active', allowed_private_ips: [], timeout_ms: 15000, created_at: 1, write_policy: 'allow' as const, chat_confirm: false};
const command = {...remote, url: 'stdio://s2', connection_id: null, launch: {command: 'npx', args: ['-y', 'pkg'], env: ['TOKEN']}};
const remoteValues = {url: remote.url, connection_id: 'acc1', allowed_private_ips: ''};
const tool = (id: string, risk: 'read' | 'write' | 'delete' | 'unreviewed', connection_id: string | null = null) => ({id, risk, connection_id, upstream_id: 's1'}) as any;

test('an unchanged remote edit neither pauses nor resets write approval', () => {
  assert.deepEqual(editEffect(remote, remoteValues), {pauses: false, rebound: false, resetsWrites: false, clearsChat: false});
});

test('a new URL or account pauses, and resets only a server that runs writes directly', () => {
  assert.deepEqual(editEffect(remote, {...remoteValues, url: 'https://other.example.test/mcp'}), {pauses: true, rebound: true, resetsWrites: true, clearsChat: false});
  assert.deepEqual(editEffect(remote, {...remoteValues, connection_id: ''}), {pauses: true, rebound: true, resetsWrites: true, clearsChat: false});
  const approve = {...remote, write_policy: 'approve' as const};
  assert.deepEqual(editEffect(approve, {...remoteValues, url: 'https://other.example.test/mcp'}), {pauses: true, rebound: true, resetsWrites: false, clearsChat: false});
});

test('a new private address pauses but keeps the write policy, as the gateway does', () => {
  assert.deepEqual(editEffect(remote, {...remoteValues, allowed_private_ips: '127.0.0.1'}), {pauses: true, rebound: false, resetsWrites: false, clearsChat: false});
});

test('a command server ignores URL and account fields that a JSON draft can add', () => {
  const draft = {url: '', connection_id: '', command: 'npx', args: '-y\npkg', env: 'TOKEN'};
  assert.deepEqual(editEffect(command, draft), {pauses: false, rebound: false, resetsWrites: false, clearsChat: false});
  assert.deepEqual(editEffect(command, {...draft, command: 'node'}), {pauses: true, rebound: true, resetsWrites: true, clearsChat: false});
});

test('grant coverage counts only grants that still match the tool', () => {
  const tools = [tool('a', 'read'), tool('b', 'write', 'acc1'), tool('c', 'delete')];
  const grants = [
    {tool_id: 'a', connection_id: null, action_class: 'read'},
    {tool_id: 'b', connection_id: 'acc1', action_class: 'read'},
    {tool_id: 'c', connection_id: null, action_class: 'delete'},
  ];
  assert.deepEqual(grantCoverage(tools, grants), {granted: 2, total: 3});
  assert.deepEqual(grantCoverage([tool('u', 'unreviewed')], [{tool_id: 'u', connection_id: null, action_class: 'read'}]), {granted: 0, total: 1});
});

test('a pause also turns off Confirm deletes in chat when the server had it on', () => {
  const chat = {...remote, chat_confirm: true};
  assert.deepEqual(editEffect(chat, {...remoteValues, connection_id: ''}), {pauses: true, rebound: true, resetsWrites: true, clearsChat: true});
  assert.deepEqual(editEffect(chat, {...remoteValues, allowed_private_ips: '127.0.0.1'}), {pauses: true, rebound: false, resetsWrites: false, clearsChat: true});
  assert.equal(editEffect(chat, remoteValues).clearsChat, false);
});

test('the save sends write_policy only when the owner changed the switch or the save moved the server', () => {
  assert.equal(sendsWritePolicy(remote, 'allow', false), false, 'a stale form with allow must not restore or repeat a policy');
  assert.equal(sendsWritePolicy(remote, 'approve', false), true, 'changing the policy is an owner change');
  assert.equal(sendsWritePolicy(remote, 'allow', true), true, 'a moved server sends the policy it shows');
  assert.equal(sendsWritePolicy({...remote, write_policy: 'approve'}, 'approve', false), false);
  assert.equal(sendsWritePolicy({...remote, write_policy: 'approve'}, 'deletes_only', false), true, 'ask for deletes only is a change too');
});

test('the enable dialog always starts the switch off and says what turning it on adds', () => {
  assert.deepEqual(accessPlan({kind: 'none'}), {show: false, hint: ''});
  const failed = accessPlan({kind: 'failed'});
  assert.equal(failed.show, true);
  assert.match(failed.hint, /Could not read/);
  assert.match(failed.hint, /adds or reclassifies/);
  const none = accessPlan({kind: 'read', granted: 0, total: 0, empty: 1});
  assert.equal(none.show, true, 'a server without tools still gets the switch');
  assert.match(none.hint, /No tools are listed yet/);
  assert.match(none.hint, /adds or reclassifies/);
  const complete = accessPlan({kind: 'read', granted: 3, total: 3, empty: 0});
  assert.match(complete.hint, /already has access to the 3 tools listed now/);
  assert.match(complete.hint, /While this is off, tools that keep their read, write or delete class stay accessible/, 'complete access is kept while the switch is off');
  assert.doesNotMatch(complete.hint, /added later|include/, 'the claim covers this read only');
  const none3 = accessPlan({kind: 'read', granted: 0, total: 3, empty: 0});
  assert.equal(none3.show, true);
  assert.doesNotMatch(none3.hint, /While this is off/, 'nothing granted yet, so nothing is kept');
  const partial = accessPlan({kind: 'read', granted: 1, total: 3, empty: 0});
  assert.match(partial.hint, /access to 1 of 3 tools listed now/);
  assert.match(partial.hint, /While this is off, tools that keep their read, write or delete class stay accessible/);
});

test('a server without tools gets its own sentence, never the "of" count or "the rest"', () => {
  const plan = accessPlan({kind: 'read', granted: 3, total: 3, empty: 1});
  assert.match(plan.hint, /already has access to the 3 tools listed now/);
  assert.match(plan.hint, /1 selected server has no tools listed yet\./);
  assert.doesNotMatch(plan.hint, / of | the rest/);
  const two = accessPlan({kind: 'read', granted: 3, total: 3, empty: 2});
  assert.match(two.hint, /2 selected servers have no tools listed yet\./);
});
