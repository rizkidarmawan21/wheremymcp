import assert from 'node:assert/strict';
import {test} from 'node:test';
import {editEffect, grantCoverage} from '../web/src/lib/server-edit.js';

const remote = {id: 's1', name: 'Remote', url: 'https://mcp.example.test/mcp', connection_id: 'acc1', status: 'active', allowed_private_ips: [], timeout_ms: 15000, created_at: 1, write_policy: 'allow' as const, chat_confirm: false};
const command = {...remote, url: 'stdio://s2', connection_id: null, launch: {command: 'npx', args: ['-y', 'pkg'], env: ['TOKEN']}};
const remoteValues = {url: remote.url, connection_id: 'acc1', allowed_private_ips: ''};
const tool = (id: string, risk: 'read' | 'write' | 'delete' | 'unreviewed', connection_id: string | null = null) => ({id, risk, connection_id, upstream_id: 's1'}) as any;

test('an unchanged remote edit neither pauses nor resets write approval', () => {
  assert.deepEqual(editEffect(remote, remoteValues), {pauses: false, resetsWrites: false});
});

test('a new URL or account pauses, and resets only a server that runs writes directly', () => {
  assert.deepEqual(editEffect(remote, {...remoteValues, url: 'https://other.example.test/mcp'}), {pauses: true, resetsWrites: true});
  assert.deepEqual(editEffect(remote, {...remoteValues, connection_id: ''}), {pauses: true, resetsWrites: true});
  const approve = {...remote, write_policy: 'approve' as const};
  assert.deepEqual(editEffect(approve, {...remoteValues, url: 'https://other.example.test/mcp'}), {pauses: true, resetsWrites: false});
});

test('a new private address pauses but keeps the write policy, as the gateway does', () => {
  assert.deepEqual(editEffect(remote, {...remoteValues, allowed_private_ips: '127.0.0.1'}), {pauses: true, resetsWrites: false});
});

test('a command server ignores URL and account fields that a JSON draft can add', () => {
  const draft = {url: '', connection_id: '', command: 'npx', args: '-y\npkg', env: 'TOKEN'};
  assert.deepEqual(editEffect(command, draft), {pauses: false, resetsWrites: false});
  assert.deepEqual(editEffect(command, {...draft, command: 'node'}), {pauses: true, resetsWrites: true});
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
