import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {test} from 'node:test';
import {clientConfig, clientKinds, shellWord} from '../src/clients.js';

const url = 'http://127.0.0.1:8080/mcp';

test('each client with a suitable CLI gets its own command', () => {
  const commands = Object.fromEntries(clientKinds.map(kind => [kind, clientConfig(kind, url).command?.run ?? null]));
  assert.deepEqual(commands, {
    codex: `codex mcp add wheremymcp --url ${url} --bearer-token-env-var WHEREMYMCP_TOKEN`,
    claude: `claude mcp add --transport http --scope user wheremymcp ${url} --header 'Authorization: Bearer \${WHEREMYMCP_TOKEN}'`,
    cursor: null,
    gemini: `gemini mcp add --scope user --transport http --header 'Authorization: Bearer \${WHEREMYMCP_TOKEN}' wheremymcp ${url}`,
    hermes: `: "\${MCP_WHEREMYMCP_API_KEY:?set the token first}" && hermes mcp add wheremymcp --url ${url} --auth header`,
    opencode: `opencode mcp add wheremymcp --url ${url} --header 'Authorization=Bearer {env:WHEREMYMCP_TOKEN}'`,
    pi: `pi mcp add wheremymcp --url ${url} --bearer-token-env-var WHEREMYMCP_TOKEN`,
    other: null,
  });
});

test('a client has a command or says why not, and reads the token from one variable', () => {
  for (const kind of clientKinds) {
    const {command, noCommand, snippet} = clientConfig(kind, url);
    assert.notEqual(command === null, noCommand === null, kind);
    if (!command) continue;
    const variable = kind === 'hermes' ? 'MCP_WHEREMYMCP_API_KEY' : 'WHEREMYMCP_TOKEN';
    assert.equal(command.setToken, `read -rs ${variable} && export ${variable}`);
    assert(snippet.includes(variable), kind);
    assert(command.check.startsWith(`${kind} mcp `), kind);
  }
});

test('only Gemini CLI warns that it can write the token, in both views', () => {
  for (const kind of clientKinds) {
    const {command, instructions} = clientConfig(kind, url);
    for (const text of [instructions, command?.runNote ?? ''])
      assert.equal(/writes the token itself.*every new shell/.test(text), kind === 'gemini', kind);
  }
});

test('bash reads every quoted word back unchanged', () => {
  for (const value of [url, 'http://[::1]:8080/mcp', "a'b c", '$HOME `id` $(id); & | * ~ "x" \\ \n end', ''])
    assert.equal(execFileSync('bash', ['-c', `printf %s ${shellWord(value)}`], {encoding: 'utf8'}), value);
  assert.equal(shellWord('http://[::1]:8080/mcp'), "'http://[::1]:8080/mcp'");
});

test('the command passes the url and the unexpanded header as single arguments', () => {
  const address = 'http://[::1]:8080/mcp';
  const {command} = clientConfig('claude', address);
  const argv = execFileSync('bash', ['-c', `claude() { printf '%s\\n' "$@"; }; ${command!.run}`], {encoding: 'utf8', env: {PATH: process.env.PATH, WHEREMYMCP_TOKEN: 'canary'}});
  assert.deepEqual(argv.trim().split('\n'), ['mcp', 'add', '--transport', 'http', '--scope', 'user', 'wheremymcp', address, '--header', 'Authorization: Bearer ${WHEREMYMCP_TOKEN}']);
});

test('the Hermes command does not run without the token', () => {
  const run = clientConfig('hermes', url).command!.run;
  assert.throws(() => execFileSync('bash', ['-c', `hermes() { :; }; ${run}`], {env: {PATH: process.env.PATH}, stdio: 'pipe'}), /set the token first/);
});
