import assert from 'node:assert/strict';
import {test} from 'node:test';
import {credentialArgs, draftOf, draftToJson, parseServerJson, savedPlaceholder} from '../web/src/lib/server-json.js';

const canary = 'json-value-canary-123';
const parsed = (text: string, options = {}) => {
  const result = parseServerJson(text, options);
  assert.equal(result.ok, true, result.ok ? '' : result.error);
  return result as Extract<typeof result, {ok: true}>;
};
const failed = (text: string, options = {}) => {
  const result = parseServerJson(text, options);
  assert.equal(result.ok, false, 'Expected an error');
  const message = (result as {error: string}).error;
  assert.equal(message.includes(canary), false, 'Errors never echo the pasted values');
  return message;
};

test('reads an mcpServers entry, the servers wrapper, a bare name map, and a single server', () => {
  const stdio = parsed('{"mcpServers":{"dokploy-mcp":{"command":"npx","args":["-y","@dokploy/mcp"],"env":{"A":"b"}}}}');
  assert.deepEqual(stdio.spec, {name: 'dokploy-mcp', transport: 'stdio', command: 'npx', args: ['-y', '@dokploy/mcp'], env: ['A=b']});
  assert.deepEqual([stdio.ignored, stdio.removed], [[], []]);
  assert.equal(parsed('{"servers":{"notes":{"url":"https://example.com/mcp"}}}').spec.url, 'https://example.com/mcp');
  assert.deepEqual(parsed('{"notes":{"command":"node"}}').spec, {name: 'notes', transport: 'stdio', command: 'node', args: [], env: []});
  assert.deepEqual(parsed('{"command":"node","args":["x.js"]}', {name: 'Typed name'}).spec, {name: 'Typed name', transport: 'stdio', command: 'node', args: ['x.js'], env: []});
  assert.deepEqual(parsed('{"url":"https://example.com/mcp"}', {name: 'Remote'}).spec, {name: 'Remote', transport: 'streamable_http', url: 'https://example.com/mcp'});
});

test('a single server without a key needs a name from the Name field', () => {
  assert.match(failed('{"command":"node"}'), /Name the server in the Name field/);
});

test('invalid JSON, several servers and non-object input are refused with a message', () => {
  assert.match(failed(`{"mcpServers": {"a": ${canary}`), /not valid/);
  assert.match(failed('[1,2]'), /Paste a JSON object/);
  assert.match(failed('{"mcpServers":{"a":{"command":"x"},"b":{"command":"y"}}}'), /This paste has 2 servers\. Paste one at a time\./);
  assert.match(failed('{"mcpServers":{}}'), /No server found/);
  assert.match(failed('{"mcpServers":{"a":{"command":"x"}},"servers":{}}'), /not both/);
  assert.match(failed('{"a":{"command":"x"},"b":"text"}'), /Paste one server/);
});

test('unknown fields are listed as ignored and never sent', () => {
  const result = parsed('{"mcpServers":{"n":{"command":"node","type":"stdio","cwd":"/tmp"}},"extra":true}');
  assert.deepEqual(result.ignored.sort(), ['cwd', 'extra', 'type']);
  assert.equal('cwd' in result.spec, false);
});

test('headers, command with url, and missing transport are refused', () => {
  assert.match(failed('{"mcpServers":{"n":{"url":"https://example.com/mcp","headers":{"Authorization":"Bearer x"}}}}'), /Headers are not supported\. Add the token under Accounts/);
  assert.match(failed('{"mcpServers":{"n":{"command":"node","url":"https://example.com/mcp"}}}'), /Use either command or url, not both/);
  assert.match(failed('{"mcpServers":{"n":{"args":["x"]}}}'), /Set command for a server that runs a command/);
  assert.match(failed('{"mcpServers":{"n":{"url":"not a url"}}}'), /not a valid URL/);
});

test('non-text command, args and env values are refused with their position or name', () => {
  assert.match(failed('{"mcpServers":{"n":{"command":"node","args":["a",2]}}}'), /Argument 2 must be text/);
  assert.match(failed('{"mcpServers":{"n":{"command":"node","args":"x"}}}'), /args must be a list/);
  assert.match(failed(`{"mcpServers":{"n":{"command":"node","env":{"A":${JSON.stringify(canary)},"B":7}}}}`), /The value of B must be text/);
  assert.match(failed('{"mcpServers":{"n":{"command":"node","env":["A=b"]}}}'), /env must be an object/);
  assert.match(failed('{"mcpServers":{"n":{"command":"node","args":[""]}}}'), /Argument 1 is empty/);
  assert.match(failed('{"mcpServers":{"n":{"command":"node","args":["a\\nb"]}}}'), /Argument 1 cannot contain a line break/);
});

test('an environment name must be a valid name', () => {
  assert.match(failed('{"mcpServers":{"n":{"command":"node","env":{"BAD-NAME":"x"}}}}'), /Environment variable name "BAD-NAME" is not valid/);
  assert.match(failed('{"mcpServers":{"n":{"command":"node","env":{"1A":"x"}}}}'), /is not valid/);
});

test('a secret reference is refused anywhere in the JSON, even in an ignored field, and never sent', () => {
  assert.match(failed('{"mcpServers":{"n":{"command":"node","env":{"A":"${secret:TOKEN}"}}}}'), /Secret references such as \$\{secret:NAME\} are not supported yet/);
  assert.match(failed('{"mcpServers":{"n":{"command":"node","note":"${ secret : X }"}}}'), /not supported yet/);
});

test('the saved-value placeholder keeps a stored variable; elsewhere it and empty values are refused', () => {
  const kept = parsed(`{"mcpServers":{"n":{"command":"node","env":{"A":"${savedPlaceholder}","B":"new"}}}}`, {stored: ['A']});
  assert.deepEqual(kept.spec.env, ['A', 'B=new']);
  assert.deepEqual(kept.removed, []);
  assert.match(failed(`{"mcpServers":{"n":{"command":"node","env":{"A":"${savedPlaceholder}"}}}}`), /There is no saved value to keep/);
  assert.match(failed('{"mcpServers":{"n":{"command":"node","env":{"A":""}}}}'), /Write a value for A/);
  assert.match(failed('{"mcpServers":{"n":{"command":"node","env":{"A":"x\\ny"}}}}'), /cannot contain a line break/);
});

test('saved variables left out of the JSON are reported as removed', () => {
  const result = parsed('{"mcpServers":{"n":{"command":"node","env":{"A":"x"}}}}', {stored: ['A', 'B']});
  assert.deepEqual(result.removed, ['B']);
});

test('an edit of a command server refuses a URL', () => {
  assert.match(failed('{"mcpServers":{"n":{"url":"https://example.com/mcp"}}}', {expect: 'stdio'}), /Its URL cannot be set here/);
});

test('the JSON written from the Form keeps names but never a saved value, and reads back', () => {
  const draft = {name: 'dokploy-mcp', transport: 'stdio' as const, command: ' npx ', args: '-y\n@dokploy/mcp', env: 'API=b=c\nSAVED', url: ''};
  const text = draftToJson(draft);
  assert.deepEqual(JSON.parse(text), {mcpServers: {'dokploy-mcp': {command: 'npx', args: ['-y', '@dokploy/mcp'], env: {API: 'b=c', SAVED: savedPlaceholder}}}});
  const back = parsed(text, {stored: ['SAVED']});
  assert.deepEqual(back.spec.env, ['API=b=c', 'SAVED']);
  assert.equal(text.includes('[saved'), false);
  const url = JSON.parse(draftToJson({...draft, name: '', transport: 'streamable_http', url: ' https://example.com/mcp '}));
  assert.deepEqual(url, {url: 'https://example.com/mcp'});
});

test('credential-looking arguments are found by position', () => {
  assert.deepEqual(credentialArgs(['-y', '--token=abc', '--password', 'x', '--path=/tmp', 'a'.repeat(40)]), [2, 3, 6]);
  assert.deepEqual(credentialArgs(['-y', '@dokploy/mcp']), []);
});

test('URL userinfo and bearer values count as credentials; the Form takes only the transport it parsed', () => {
  assert.deepEqual(credentialArgs(['https://user:pw@example.test/mcp', 'Bearer abc-token', 'plain']), [1, 2]);
  assert.deepEqual(draftOf({name: 'a', transport: 'stdio', command: 'node', args: ['x'], env: ['A=b']}), {transport: 'stdio', command: 'node', args: 'x', env: 'A=b'});
  assert.deepEqual(draftOf({name: 'a', transport: 'streamable_http', url: 'https://example.test/mcp'}), {transport: 'streamable_http', url: 'https://example.test/mcp'});
  assert.match(failed(`{"mcpServers":{"n":{"command":"${savedPlaceholder}"}}}`), /cannot be the saved-value placeholder/);
  assert.match(failed(`{"mcpServers":{"n":{"command":"node","args":["${savedPlaceholder}"]}}}`), /cannot be the saved-value placeholder/);
});

