import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {credential, startDashboard} from './fixtures/dashboard.js';

test('owner enables and grants 2,500 tools of 50 servers in bulk', {timeout: 170_000}, async () => {
  const app = await startDashboard(Array.from({length: 50}, (_, i) => ({
    name: `workspace_tool_${i}`, description: 'Workspace action supplied by the trusted test server.',
    inputSchema: {type: 'object', properties: {text: {type: 'string'}}, required: ['text']},
    annotations: i % 3 === 0 ? {readOnlyHint: true} : i % 3 === 2 ? {destructiveHint: true} : {},
  })));
  const {page, hub, count, view} = app;
  const dialog = page.getByRole('dialog');
  try {
    await app.claim();
    const headers = {'x-csrf-token': (await (await page.request.get(`${app.config.origin}/auth/session`)).json()).csrf_token};
    const post = async (path: string, data: unknown) => {
      const send = () => page.request.post(`${app.config.origin}/api/v1/${path}`, {headers, data});
      let response = await send();
      if (response.status() === 429) {
        await new Promise(resolve => setTimeout(resolve, Math.min(60_000, Number(response.headers()['retry-after']) * 1000 + 100)));
        response = await send();
      }
      assert(response.ok(), `${path}: ${response.status()} ${await response.text()}`);
      return response.json();
    };
    const {connection} = await post('connections', {provider: 'bearer', alias: 'scale', secret: credential});
    for (let i = 1; i <= 50; i++) await post('upstreams', {name: `Scale ${String(i).padStart(2, '0')}`, url: app.upstreamUrl, allowed_private_ips: ['127.0.0.1'], connection_id: connection.id});

    // One server without a working account must not stop the others.
    const broken = randomUUID();
    hub.db.prepare('INSERT INTO upstream(id,name,url,status,allowed_private_ips,created_at) VALUES(?,?,?,?,?,?)').run(broken, 'No account', app.upstreamUrl, 'registered', '["127.0.0.1"]', Date.now());
    await view('servers');
    await page.getByRole('checkbox', {name: 'Select all servers'}).click();
    await page.getByText('51 servers selected').waitFor();
    await page.getByRole('button', {name: 'Enable tools'}).click();
    await dialog.getByRole('checkbox', {name: 'I trust these servers'}).click();
    await dialog.getByRole('button', {name: 'Enable tools'}).click();
    const failure = dialog.getByRole('alert');
    await failure.waitFor({timeout: 100_000});
    assert.match(await failure.innerText(), /^2,500 tools enabled\. No account: /);
    assert.equal(count('SELECT count(*) FROM tool WHERE enabled=1'), 2500);
    assert.equal(count('SELECT count(*) FROM profile_grant'), 0, 'Enabling tools grants nothing unless asked');
    assert.equal(count("SELECT count(*) FROM upstream WHERE write_policy='allow'"), 0, 'Writes keep needing approval unless allowed');
    assert.deepEqual(hub.db.prepare('SELECT risk,count(*) AS n FROM tool GROUP BY risk ORDER BY risk').all(), [{risk: 'delete', n: 800}, {risk: 'read', n: 850}, {risk: 'write', n: 850}]);
    await page.keyboard.press('Escape');

    await view('profiles');
    await page.getByRole('button', {name: 'Edit tools'}).click();
    assert.equal(await dialog.locator('details').count(), 50);
    assert.equal(await dialog.locator('details[open]').count(), 0, 'Many servers start collapsed');
    await dialog.getByRole('checkbox', {name: 'All tools of Scale 01'}).click();
    await dialog.getByText('50 tools selected').waitFor();
    await dialog.getByRole('button', {name: 'Select all'}).click();
    await dialog.getByText('2,500 tools selected').waitFor();
    await dialog.getByRole('button', {name: 'Save access'}).click();
    await dialog.waitFor({state: 'hidden'});
    assert.equal(count('SELECT count(*) FROM profile_grant'), 2500);

    const {token} = await post('clients', {name: 'Scale agent', kind: 'codex', profile_id: hub.db.prepare('SELECT id FROM profile').pluck().get()});
    assert.equal((await (await app.connect(token)).listTools()).tools.length, 2500);

    await view('tools');
    assert.equal(await page.getByRole('row').count(), 51);
    await page.getByRole('button', {name: 'Show 50 more'}).click();
    assert.equal(await page.getByRole('row').count(), 101);
    await page.getByLabel('Server', {exact: true}).selectOption({label: 'Scale 01'});
    assert.equal(await page.getByRole('row').count(), 51);
    assert.equal(await page.getByRole('button', {name: /^Show \d+ more/}).count(), 0);
    assert.deepEqual(app.errors, []);
    assert.deepEqual(app.problems, []);
  } finally { await app.stop(); }
});
