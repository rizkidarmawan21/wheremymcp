import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile, readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {credential, pages, password, ready, startDashboard, type PageName} from './fixtures/dashboard.js';

const web = new URL('../web/src/', import.meta.url);

test('dashboard source keeps metadata out of HTML sinks and secrets out of storage', async () => {
  const files = (await readdir(web, {recursive: true})).filter(file => /\.tsx?$/.test(file));
  assert(files.length > 20);
  for (const file of files) {
    const source = await readFile(new URL(file, web), 'utf8');
    assert.doesNotMatch(source, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|<style/i, file);
    assert.doesNotMatch(source, /sessionStorage|indexedDB/, file);
    if (file !== 'lib/theme.ts') assert.doesNotMatch(source, /localStorage/, `${file} must not persist anything; only the theme is stored`);
  }
});

test('built dashboard loads only same-origin files', async () => {
  const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.doesNotMatch(html, /(?:src|href)="(?:https?:)?\/\//);
  assert.doesNotMatch(html, /<script(?![^>]*\ssrc=)/, 'Inline scripts are blocked by the Content-Security-Policy');
  assert.match(html, /<html lang="en"/);
});

test('owner manages accounts, servers, tools, access and clients through the real app', {timeout: 120_000}, async () => {
  const app = await startDashboard([{name: 'append', description: 'Append a reviewed note', inputSchema: {type: 'object', properties: {text: {type: 'string'}}, required: ['text'], additionalProperties: false}}]);
  const {page, hub, row, count, view, menu, confirm} = app;
  const dialog = page.getByRole('dialog');
  const button = (name: string) => dialog.getByRole('button', {name, exact: true});
  const closed = () => dialog.waitFor({state: 'hidden'});
  const token = async () => (await dialog.locator('pre').first().innerText()).trim();
  try {
    await app.claim();
    assert.equal(count('SELECT count(*) FROM recovery_code'), 10);
    await page.getByRole('heading', {name: 'Finish setting up'}).waitFor();
    await page.reload();
    await page.getByRole('heading', {name: 'Finish setting up'}).waitFor();

    await view('connections');
    await page.getByRole('button', {name: 'Add account'}).first().click();
    await dialog.getByLabel('Name', {exact: true}).fill('browser-account');
    await dialog.getByLabel('Secret', {exact: true}).fill(credential);
    await button('Add account').click();
    await closed();
    const connection = row('SELECT id,credential FROM connection WHERE alias=?', 'browser-account');
    assert(!connection.credential.includes(credential));
    assert(!(await page.locator('body').innerText()).includes(credential));
    await menu('browser-account', 'Edit');
    await dialog.getByLabel('Account', {exact: true}).fill('owner@example.test');
    await button('Save changes').click();
    await closed();
    assert.equal(row('SELECT identity FROM connection WHERE id=?', connection.id).identity, 'owner@example.test');
    assert.equal(row('SELECT credential FROM connection WHERE id=?', connection.id).credential.includes(credential), false);

    // Registering without trust leaves every tool off.
    await view('servers');
    await page.getByRole('button', {name: 'Add server'}).first().click();
    await dialog.getByLabel('Name', {exact: true}).fill('Local notes');
    await dialog.getByLabel('MCP URL').fill(app.upstreamUrl);
    await dialog.getByLabel('Account', {exact: true}).selectOption(connection.id);
    await dialog.getByLabel('Private IP addresses to allow').fill('10.0.0.0/8');
    await dialog.getByLabel('I trust this server: enable its tools now').click();
    assert.equal(await dialog.getByLabel('Write policy', {exact: true}).count(), 0);
    await button('Add server').click();
    await dialog.getByRole('alert').waitFor();
    assert.equal(count('SELECT count(*) FROM upstream'), 0, 'An IP range must be refused');
    await dialog.getByLabel('Private IP addresses to allow').fill('127.0.0.1');
    await button('Add server').click();
    await closed();
    const server = row('SELECT * FROM upstream WHERE name=?', 'Local notes');
    assert.equal(server.write_policy, 'approve');
    await menu('Local notes', 'Edit');
    await dialog.getByLabel('Timeout (milliseconds)').fill('20000');
    await button('Save changes').click();
    await closed();
    assert.equal(row('SELECT timeout_ms FROM upstream WHERE id=?', server.id).timeout_ms, 20000);
    await menu('Local notes', 'Refresh tool list');
    await page.getByText('Tool list refreshed.').waitFor();
    await menu('Local notes', 'Activate');
    await page.getByText('Local notes is active.').waitFor();
    await page.getByRole('row').filter({hasText: 'Local notes'}).getByText('Active', {exact: true}).waitFor();
    await menu('Local notes', 'Disable');
    await confirm('Disable server');
    assert.equal(row('SELECT status FROM upstream WHERE id=?', server.id).status, 'disabled');
    await menu('Local notes', 'Activate');
    await page.getByRole('cell', {name: 'Active', exact: true}).waitFor();
    const tool = row('SELECT id,name,gateway_name,enabled FROM tool WHERE upstream_id=?', server.id);
    assert.equal(tool.enabled, 0);

    // A tool is enabled only after an explicit choice of what it does.
    await view('tools');
    await page.getByRole('button', {name: 'Review append'}).click();
    const risk = dialog.getByLabel('What this tool does');
    assert.equal(await risk.evaluate((input: HTMLSelectElement) => input.validity.valueMissing), true);
    await risk.selectOption('write');
    await button('Enable tool').click();
    await closed();
    assert.equal(row('SELECT enabled FROM tool WHERE id=?', tool.id).enabled, 1);

    await view('profiles');
    await page.getByRole('button', {name: 'Edit tools'}).click();
    await dialog.getByRole('checkbox', {name: /^append/}).check();
    await button('Save access').click();
    await closed();
    assert.equal(row('SELECT connection_id FROM profile_grant WHERE tool_id=?', tool.id).connection_id, connection.id);
    await page.getByRole('button', {name: 'Copy', exact: true}).click();
    await dialog.getByLabel('Name', {exact: true}).fill('Copied access');
    await button('Create copy').click();
    await closed();
    assert.equal(count('SELECT count(*) FROM profile_grant'), 2);

    await view('clients');
    await page.getByRole('button', {name: 'Connect an agent'}).first().click();
    await dialog.getByLabel('Agent', {exact: true}).selectOption('codex');
    await dialog.getByLabel('Name', {exact: true}).fill('Scoped client');
    await button('Create token').click();
    await dialog.getByRole('heading', {name: 'Save this token'}).waitFor();
    const issued = await token();
    assert.match(issued, /^umcp_/);
    await page.keyboard.press('Escape');
    assert.equal(await dialog.isVisible(), true, 'A stray key must not discard a token that is shown once');
    await button('I saved it').click();
    await closed();
    assert(!(await page.content()).includes(issued));
    const client = row('SELECT id FROM client WHERE name=?', 'Scoped client');
    const sdk = await app.connect(issued);
    assert.equal((await sdk.listTools()).tools.length, 1);
    const call = {name: tool.gateway_name, arguments: {text: 'reviewed content'}};
    await assert.rejects(sdk.callTool(call), 'Writes need approval until the owner allows them');

    await view('approvals');
    await dialog.waitFor({state: 'hidden'});
    // The blocked call is already on the page; approving it lets the same call run once, without an ID.
    const waiting = page.getByRole('group', {name: /^Scoped client: /});
    await waiting.getByText('"text": "reviewed content"').waitFor();
    await waiting.getByRole('button', {name: 'Approve', exact: true}).click();
    await waiting.getByText('Approved. Ask the agent to repeat').waitFor();
    assert.match(JSON.stringify(await sdk.callTool(call)), /reviewed content/);
    await assert.rejects(sdk.callTool(call), 'An approval works once');
    // A new request appears without reloading the page.
    const second = page.getByRole('group', {name: /^Scoped client: /}).filter({has: page.getByRole('button', {name: 'Reject'})});
    await second.getByRole('button', {name: 'Reject'}).click();
    await page.getByText('Rejected.', {exact: true}).waitFor();
    await assert.rejects(sdk.callTool(call), /rejected/);
    await app.capture('approvals');
    await app.assertNoOverflow('Approvals');
    await page.getByText('Approve a call by hand').click();
    await page.getByLabel('Client', {exact: true}).selectOption(client.id);
    await page.getByLabel('Tool', {exact: true}).selectOption(tool.id);
    await page.getByLabel('Arguments (JSON)').fill('{"text":"reviewed content"}');
    await page.getByRole('button', {name: 'Approve this call'}).click();
    const approved = {...call, _meta: {wheremymcp_approval_id: await token()}};
    assert.match(JSON.stringify(await sdk.callTool(approved)), /reviewed content/);
    await assert.rejects(sdk.callTool(approved), 'An approval works once');
    await button('I saved it').click();

    await view('servers');
    await menu('Local notes', 'Edit');
    await dialog.getByLabel('Write policy', {exact: true}).selectOption('allow');
    await button('Save changes').click();
    await closed();
    assert.equal(row('SELECT write_policy FROM upstream WHERE id=?', server.id).write_policy, 'allow');
    assert.match(JSON.stringify(await sdk.callTool(call)), /reviewed content/, 'The write policy lets writes run directly');

    await view('clients');
    await menu('Scoped client', 'Show configuration');
    for (const kind of ['claude', 'cursor', 'gemini', 'hermes', 'opencode', 'pi', 'other', 'codex']) {
      const response = page.waitForResponse(item => item.url().endsWith(`/config?kind=${kind}`));
      await dialog.getByLabel('Configuration for').selectOption(kind);
      await response;
      const shownFor = async () => {
        await dialog.locator('pre').first().waitFor();
        const text = (await dialog.locator('pre').allInnerTexts()).join('\n');
        assert(text.includes('WHEREMYMCP') && !text.includes(issued), `${kind} must read the token from the environment`);
        return text;
      };
      if (kind === 'cursor' || kind === 'other') {
        await dialog.getByText(/command/).first().waitFor();
        assert.equal(await dialog.getByRole('tab').count(), 0, `${kind} has no command`);
        await shownFor();
        continue;
      }
      assert.match(await shownFor(), new RegExp(`${kind} mcp add `), `${kind} shows its command first`);
      await dialog.getByRole('button', {name: 'Copy command', exact: true}).waitFor();
      await dialog.getByRole('button', {name: 'Copy check command', exact: true}).waitFor();
      await dialog.getByRole('tab', {name: 'Config file'}).click();
      assert.doesNotMatch(await shownFor(), /mcp add/);
    }
    for (const [width, height, label] of [[1280, 900, 'desktop'], [360, 740, 'phone']] as const) {
      await page.setViewportSize({width, height});
      for (const kind of ['claude', 'cursor']) {
        await dialog.getByLabel('Configuration for').selectOption(kind);
        await dialog.locator('pre').first().waitFor();
        await app.capture(`client-${kind}-${label}`);
        await app.assertNoOverflow(`${kind} setup at ${width}px`);
        assert.equal(await dialog.evaluate(element => [...element.querySelectorAll('*')].filter(node => node.tagName === 'PRE').every(node => node.scrollWidth <= node.clientWidth)), true, `${kind} commands must wrap at ${width}px`);
      }
    }
    await page.setViewportSize({width: 1280, height: 900});
    await page.keyboard.press('Escape');
    await closed();
    await menu('Scoped client', 'Replace token');
    await page.getByRole('alertdialog').getByRole('button', {name: 'Replace token'}).click();
    await dialog.getByRole('heading', {name: 'Save this token'}).waitFor();
    const replacement = await token();
    assert.notEqual(replacement, issued);
    await assert.rejects(sdk.listTools(), 'The old token stops working at once');
    const rotated = await app.connect(replacement);
    assert.equal((await rotated.listTools()).tools.length, 1);
    await button('I saved it').click();
    await closed();

    // Management access needs the owner password and can be withdrawn.
    await menu('Scoped client', 'Management access');
    assert.equal(await dialog.getByLabel('Owner password').count(), 0);
    await dialog.getByLabel('Manage this gateway').selectOption('read,write');
    await dialog.getByLabel('Owner password').fill(password);
    await button('Save').click();
    await closed();
    assert.equal((await rotated.listTools()).tools.length, 22);
    const created = await rotated.callTool({name: 'wheremymcp_manage_profile_create', arguments: {name: 'Agent made'}});
    assert.notEqual(created.isError, true);
    await menu('Scoped client', 'Replace token');
    await dialog.getByLabel('Owner password').fill('Wrong-browser-password-123');
    await button('Replace token').click();
    await dialog.getByRole('alert').waitFor();
    assert.equal((await rotated.listTools()).tools.length, 22, 'A refused step-up must not rotate the token');
    await page.keyboard.press('Escape');
    await closed();
    await menu('Scoped client', 'Management access');
    await dialog.getByLabel('Manage this gateway').selectOption('');
    await button('Save').click();
    await closed();
    assert.equal((await rotated.listTools()).tools.length, 1);
    await menu('Scoped client', 'Revoke');
    await confirm('Revoke client');
    await assert.rejects(rotated.listTools());

    // Deleting a profile that is in use moves its clients.
    const fallback = row('SELECT id FROM profile WHERE is_default=1').id, copy = row('SELECT id FROM profile WHERE name=?', 'Copied access').id;
    hub.db.prepare('UPDATE client SET profile_id=? WHERE id=?').run(copy, client.id);
    await view('profiles');
    const card = (name: string) => page.locator('[data-slot=card]').filter({has: page.getByRole('heading', {name, exact: true})});
    assert.equal(await card('Default').getByRole('button', {name: 'Delete'}).count(), 0);
    await card('Copied access').getByRole('button', {name: 'Delete'}).click();
    await dialog.getByLabel('Move clients to').selectOption(fallback);
    await button('Move clients and delete').click();
    await closed();
    assert.equal(row('SELECT id FROM profile WHERE id=?', copy), undefined);
    assert.equal(row('SELECT profile_id FROM client WHERE id=?', client.id).profile_id, fallback);
    await card('Agent made').getByRole('button', {name: 'Delete'}).click();
    await confirm('Delete profile');
    assert.equal(count('SELECT count(*) FROM profile'), 1);

    // An account that a server uses cannot be deleted.
    await view('connections');
    await menu('browser-account', 'Delete');
    await page.getByRole('alertdialog').getByRole('button', {name: 'Delete account'}).click();
    await page.getByRole('alertdialog').getByRole('alert').filter({hasText: 'bound to an MCP server'}).waitFor();
    await page.getByRole('alertdialog').getByRole('button', {name: 'Cancel'}).click();
    await menu('browser-account', 'Revoke');
    await confirm('Revoke account');
    assert.equal(row('SELECT status FROM connection WHERE id=?', connection.id).status, 'revoked');
    await view('servers');
    await menu('Local notes', 'Delete');
    await confirm('Delete server');
    assert.equal(count('SELECT count(*) FROM tool'), 0);
    assert.equal(count('SELECT count(*) FROM profile_grant'), 0);
    await view('connections');
    await menu('browser-account', 'Delete');
    await confirm('Delete account');
    assert.equal(count('SELECT count(*) FROM connection'), 0);

    await page.getByRole('button', {name: 'Add account'}).first().click();
    await dialog.getByLabel('Type').selectOption('remote_oauth');
    await dialog.getByLabel('Name', {exact: true}).fill('remote-public');
    await dialog.getByLabel('OAuth issuer').fill('https://auth.example.test');
    await dialog.getByLabel('MCP server URL').fill('https://mcp.example.test/mcp');
    await dialog.getByLabel('OAuth client ID').fill('public-client');
    await button('Add account').click();
    await closed();
    assert.deepEqual(JSON.parse(row('SELECT config FROM connection WHERE alias=?', 'remote-public').config), {issuer: 'https://auth.example.test', resource: 'https://mcp.example.test/mcp', client_id: 'public-client', allowed_origin: 'https://mcp.example.test'});
    await page.getByRole('button', {name: 'Add account'}).first().click();
    await dialog.getByLabel('Type').selectOption('github');
    await dialog.getByLabel('Name', {exact: true}).fill('github-login');
    await dialog.getByLabel('OAuth client ID').fill('github-client');
    await dialog.getByLabel('Secret', {exact: true}).fill('github-client-secret');
    await button('Add account').click();
    await closed();
    await menu('github-login', 'Log in with OAuth');
    assert.match(await dialog.getByRole('link', {name: 'Continue'}).getAttribute('href') ?? '', /^https:\/\/github\.com\/login\/oauth\/authorize/);

    assert.deepEqual(app.errors, []);
    assert.deepEqual(app.problems, []);
  } finally { await app.stop(); }
});

test('owner uses skills, audit, backups, settings, security and logout through the real app', {timeout: 120_000}, async () => {
  const app = await startDashboard([]);
  const {page, hub, row, count, view, confirm} = app;
  const dialog = page.getByRole('dialog');
  const button = (name: string) => dialog.getByRole('button', {name, exact: true});
  const closed = () => dialog.waitFor({state: 'hidden'});
  try {
    await app.claim();
    await view('skills');
    await page.getByRole('button', {name: 'Import skill'}).first().click();
    await dialog.getByLabel('Name', {exact: true}).fill('Release notes');
    await dialog.getByLabel('Source').fill('local-fixture');
    await dialog.getByLabel('Files (JSON)').fill(JSON.stringify({'SKILL.md': '# Release notes\nAsk before writing.'}));
    await button('Preview files').click();
    await dialog.getByText('Ask before writing.').waitFor();
    assert.equal(count('SELECT count(*) FROM skill'), 0, 'A preview stores nothing');
    await button('Import skill').click();
    await closed();
    assert.equal(row('SELECT approved FROM skill').approved, 0);
    await page.getByRole('button', {name: 'Review files'}).click();
    await button('Approve these files').click();
    await closed();
    assert.equal(row('SELECT approved FROM skill').approved, 1);
    await page.getByRole('button', {name: 'Delete', exact: true}).click();
    await confirm('Delete skill');
    assert.equal(count('SELECT count(*) FROM skill'), 0);

    await view('settings');
    await page.getByLabel('Keep events for (days)').fill('45');
    await page.getByRole('button', {name: 'Save', exact: true}).click();
    await page.getByText('Settings saved.').waitFor();
    assert.equal(hub.setting('audit_retention_days'), '45');

    await view('backups');
    await page.getByRole('button', {name: 'Create backup'}).first().click();
    await dialog.getByLabel('Owner password').fill('Wrong-browser-password-123');
    await button('Create backup').click();
    await dialog.getByRole('alert').filter({hasText: 'Password and MFA verification required'}).waitFor();
    await dialog.getByLabel('Owner password').fill(password);
    await button('Create backup').click();
    await closed();
    const exported = page.waitForEvent('download');
    await page.getByRole('button', {name: 'Export'}).click();
    assert.equal((await exported).suggestedFilename(), 'wheremymcp-config.json');
    const encrypted = page.waitForEvent('download');
    await page.getByRole('button', {name: /^Download the backup of/}).click();
    await dialog.getByLabel('Owner password').fill(password);
    await button('Download').click();
    const backup = await encrypted;
    assert.match(backup.suggestedFilename(), /\.umcp$/);
    assert.equal((await readFile(await backup.path())).subarray(0, 8).toString('latin1'), 'UMCPBK02');
    await closed();
    const imported = randomUUID();
    await page.getByRole('button', {name: 'Import', exact: true}).click();
    await dialog.getByLabel('Exported file').setInputFiles({name: 'config.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({format: 2, profiles: [{id: imported, name: 'Imported', slug: 'imported', is_default: 0}], connections: [], upstreams: [], tools: [], grants: [], skills: []}))});
    await dialog.getByText(imported).waitFor();
    assert.equal(row('SELECT id FROM profile WHERE id=?', imported), undefined, 'Reading the file changes nothing');
    await dialog.getByLabel('Owner password').fill(password);
    await button('Import configuration').click();
    await dialog.getByRole('heading', {name: 'Configuration imported'}).waitFor();
    assert(row('SELECT id FROM profile WHERE id=?', imported));

    const historicalProfile = randomUUID(), insert = hub.db.prepare('INSERT INTO audit_event(id,ts,principal,action,resource,outcome,detail,latency_ms,profile_id,account_alias) VALUES(?,?,?,?,?,?,?,?,?,?)');
    for (let i = 0; i < 60; i++) insert.run(randomUUID(), 1_700_000_000_000 + (i ? 1000 : 0), 'removed-client', 'tool.call', 'removed-tool', 'denied', i ? 'approval_required' : 'oldest_event', 5, historicalProfile, 'old-account');
    await view('audit');
    await page.getByRole('button', {name: 'Filter'}).click();
    await dialog.getByLabel('Result').selectOption('denied');
    await dialog.getByLabel('Client ID').fill('removed-client');
    await dialog.getByLabel('Profile ID').fill(historicalProfile);
    await dialog.getByLabel('Account name').fill('old-account');
    await button('Apply').click();
    await closed();
    await page.getByText('approval_required, old-account').first().waitFor();
    assert.equal(await page.getByRole('row').count(), 51);
    await page.getByRole('button', {name: 'Load older events'}).click();
    await page.getByText('oldest_event, old-account').waitFor();
    assert.equal(await page.getByRole('row').count(), 61);

    await view('security');
    await page.getByRole('main').getByRole('listitem').getByRole('button', {name: 'Stop gateway'}).click();
    await confirm('Stop gateway');
    assert.equal(hub.setting('emergency_stop'), 'true');
    await view('overview');
    await page.getByText('The gateway is stopped').waitFor();
    await page.getByRole('banner').getByRole('button', {name: 'Resume gateway'}).click();
    await confirm('Resume gateway');
    assert.equal(hub.setting('emergency_stop'), 'false');

    await view('security');
    await page.getByRole('button', {name: 'New codes'}).click();
    await dialog.getByLabel('Owner password').fill(password);
    await button('Create new codes').click();
    await dialog.getByRole('heading', {name: 'Save your recovery codes'}).waitFor();
    const recovery = (await dialog.locator('pre').innerText()).split('\n');
    assert.equal(recovery.length, 10);
    await button('I saved it').click();
    await page.getByRole('button', {name: 'Change password'}).click();
    await dialog.getByLabel('Owner password').fill(password);
    await dialog.getByLabel('New password').fill('Changed-browser-password-456');
    await button('Change password').click();
    await app.login('Changed-browser-password-456');
    await view('security');
    await page.getByRole('button', {name: 'Set up'}).click();
    await dialog.getByLabel('Owner password').fill('Changed-browser-password-456');
    await button('Continue').click();
    await dialog.getByRole('img', {name: /QR code/}).waitFor();
    assert.equal(await dialog.getByRole('img', {name: /QR code/}).evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth > 0), true);
    await dialog.getByText('Enter the key by hand').click();
    const {TOTP, Secret} = await import('otpauth');
    const totp = new TOTP({secret: Secret.fromBase32((await dialog.locator('pre').innerText()).trim())});
    await dialog.getByLabel('Authenticator code').fill(totp.generate());
    await button('Turn on').click();
    await closed();
    assert.equal(row('SELECT mfa_enabled FROM owner').mfa_enabled, 1);

    // The second step accepts a recovery code when the authenticator is lost.
    await page.getByRole('button', {name: 'Log out'}).click();
    await page.getByLabel('Owner password').fill('Changed-browser-password-456');
    await page.getByLabel('Second step').selectOption('recovery');
    await page.getByLabel('Recovery code', {exact: true}).fill(recovery[0]!);
    await page.getByRole('button', {name: 'Log in', exact: true}).click();
    await page.getByRole('button', {name: 'Turn off'}).click();
    await dialog.getByLabel('Owner password').fill('Changed-browser-password-456');
    await dialog.getByLabel('Authenticator code').fill(totp.generate({timestamp: Date.now() + 30_000}));
    await button('Turn off').click();
    await app.login('Changed-browser-password-456');
    assert.equal(row('SELECT mfa_enabled FROM owner').mfa_enabled, 0);

    // An expired session returns to the login form, and one-time secrets left the page.
    await view('backups');
    await page.getByRole('button', {name: 'Create backup'}).first().click();
    await dialog.getByLabel('Owner password').fill('Changed-browser-password-456');
    hub.db.prepare('UPDATE session SET expires_at=0').run();
    await button('Create backup').click();
    await closed();
    await app.login('Changed-browser-password-456');
    assert.deepEqual(await page.evaluate(() => Object.keys(localStorage)), []);
    assert.equal(recovery.some(code => hub.db.serialize().includes(code)), false);
    await page.getByRole('button', {name: 'Log out'}).click();
    await page.getByRole('heading', {name: 'Log in'}).waitFor();
    assert.deepEqual(app.errors, []);
    assert.deepEqual(app.problems, []);
  } finally { await app.stop(); }
});

test('a new owner can take the tour and open every page from the guide', {timeout: 60_000}, async () => {
  const app = await startDashboard([]);
  const {page, view} = app;
  const tour = page.getByRole('region', {name: 'Tour'});
  const heading = (name: string) => page.getByRole('heading', {name, exact: true, level: 1}).waitFor();
  try {
    await app.claim();
    assert.equal(await tour.count(), 0, 'The tour must not start by itself');
    await page.getByRole('button', {name: 'Take the tour'}).click();
    for (const [index, name] of ['MCP servers', 'Accounts', 'Profiles', 'Agent clients', 'Approvals', 'Audit log'].entries()) {
      await heading(name);
      await tour.getByText(`Step ${index + 1} of 6`).waitFor();
      await page.waitForFunction(() => !!document.activeElement?.closest('[data-tour]'));
      await page.keyboard.press('Enter');
    }
    await heading('Overview');
    assert.equal(await tour.count(), 0);

    await view('guide');
    await page.getByRole('main').getByRole('button', {name: 'Take the tour'}).click();
    await tour.getByRole('button', {name: 'Next'}).click();
    await tour.getByRole('button', {name: 'Back'}).click();
    await heading('MCP servers');
    await tour.getByRole('button', {name: 'Next'}).focus();
    await page.keyboard.press('Escape');
    await tour.waitFor({state: 'detached'});

    await view('guide');
    const links = await page.getByRole('main').getByRole('link').evaluateAll(items => items.map(item => item.getAttribute('href')!.slice(1)));
    const reachable = Object.keys(pages).filter(name => !['overview', 'guide'].includes(name));
    assert.deepEqual([...new Set(links)].sort(), reachable.sort());
    assert.deepEqual(app.problems, []);
  } finally { await app.stop(); }
});

test('copy buttons work over plain HTTP, where browsers hide the clipboard API', {timeout: 60_000}, async () => {
  const app = await startDashboard([]);
  const {page} = app;
  try {
    await page.addInitScript(() => Object.defineProperty(Navigator.prototype, 'clipboard', {value: undefined}));
    await page.goto(app.config.origin);
    await page.getByLabel('Setup token').fill('local-browser-claim');
    await page.getByLabel('Owner password').fill(password);
    await page.getByRole('button', {name: 'Create owner account'}).click();
    const codes = (await page.getByRole('dialog').locator('pre').first().innerText()).trim();
    assert.equal(codes.split('\n').length, 10);
    await page.getByRole('button', {name: 'Copy codes'}).click();
    await page.getByRole('button', {name: 'Copied'}).waitFor();
    await page.getByRole('button', {name: 'I saved it'}).click();
    await page.getByLabel('Owner password').focus();
    await page.keyboard.press('ControlOrMeta+V');
    assert.equal(await page.getByLabel('Owner password').inputValue(), codes.replaceAll('\n', ' '));
  } finally { await app.stop(); }
});

test('owner adds a command server, and controls are large enough to touch and easy to read', {timeout: 120_000}, async () => {
  const app = await startDashboard([]);
  const {page, hub, row, count, view, menu} = app;
  const dialog = page.getByRole('dialog');
  const button = (name: string) => dialog.getByRole('button', {name, exact: true});
  const closed = () => dialog.waitFor({state: 'hidden'});
  const script = fileURLToPath(new URL('./fixtures/stdio-server.mjs', import.meta.url));
  const launch = () => { const {id, launch} = row('SELECT id,launch FROM upstream'); return JSON.parse(hub.open(launch, `launch:${id}`)); };
  try {
    await app.claim();
    await view('servers');
    await page.getByRole('button', {name: 'Add server'}).first().click();
    await dialog.getByLabel('Name', {exact: true}).fill('Local');
    await dialog.getByLabel('How the gateway reaches it').selectOption('stdio');
    assert.equal(await dialog.getByLabel('MCP URL').count(), 0);
    await dialog.getByLabel('Command', {exact: true}).fill(process.execPath);
    await dialog.getByLabel('Arguments').fill(`${script}\n--label=a, b`);
    await dialog.getByLabel('Environment variables').fill('API_TOKEN');
    await dialog.getByLabel('Owner password').fill('Wrong-password-123!');
    await button('Add server').click();
    await dialog.getByText('Write the environment variable API_TOKEN as API_TOKEN=value.').waitFor();
    await dialog.getByLabel('Environment variables').fill('API_TOKEN=stdio=canary\nMODE=x');
    await button('Add server').click();
    await dialog.getByRole('alert').filter({hasText: 'password'}).waitFor();
    assert.equal(count('SELECT count(*) FROM upstream'), 0);
    await dialog.getByLabel('Owner password').fill(password);
    await button('Add server').click();
    await closed();
    await page.getByText('Local added with 3 tools.').waitFor();
    assert.deepEqual(launch(), {command: process.execPath, args: [script, '--label=a, b'], env: {API_TOKEN: 'stdio=canary', MODE: 'x'}});
    assert(!(await page.content()).includes('stdio=canary'));

    await menu('Local', 'Edit');
    assert.equal(await dialog.getByLabel('Owner password').count(), 0, 'Other changes need no password');
    await dialog.getByLabel('Timeout (milliseconds)').fill('20000');
    await button('Save changes').click();
    await closed();
    assert.deepEqual(hub.db.prepare('SELECT status,timeout_ms FROM upstream').get(), {status: 'active', timeout_ms: 20000});
    await menu('Local', 'Edit');
    await dialog.getByLabel('Environment variables').fill('API_TOKEN\nMODE=y');
    await dialog.getByLabel('Owner password').fill(password);
    await button('Save changes').click();
    await closed();
    assert.deepEqual(launch().env, {API_TOKEN: 'stdio=canary', MODE: 'y'});
    assert.equal(row('SELECT status FROM upstream').status, 'registered', 'A changed command must be trusted again');

    // Text contrast in both themes, measured on the colors that the browser paints.
    for (const theme of ['light', 'dark'] as const) {
      await app.theme(theme);
      for (const name of ['overview', 'servers', 'tools', 'clients', 'audit', 'backups', 'security', 'settings'] as const) {
        await view(name);
        assert.deepEqual(await page.evaluate(lowContrast), [], `${name} in ${theme}`);
      }
    }

    const touch = await page.context().browser()!.newContext({viewport: {width: 390, height: 844}, hasTouch: true, isMobile: true, storageState: await page.context().storageState()});
    try {
      const phone = await touch.newPage();
      for (const name of ['overview', 'servers', 'tools', 'security'] as const) {
        await phone.goto(`${app.config.origin}/#${name}`);
        await phone.getByRole('heading', {name: pages[name], exact: true, level: 1}).waitFor();
        await phone.getByRole('status', {name: 'Loading'}).waitFor({state: 'detached'});
        const small = await phone.evaluate(() => [...document.querySelectorAll<HTMLElement>('button:not([role=checkbox]),select,input:not([type=hidden])')].filter(item => item.offsetParent && item.getBoundingClientRect().height < 44 && !item.closest('[data-slot=input-group]')).map(item => item.outerHTML.slice(0, 120)));
        assert.deepEqual(small, [], name);
        assert(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${name} must not scroll sideways`);
      }
    } finally { await touch.close(); }
    assert.deepEqual(app.errors, []);
    assert.deepEqual(app.problems, []);
  } finally { await app.stop(); }
});

/** Runs in the page: visible text below the WCAG AA ratio, with disabled controls left out. */
function lowContrast(): string[] {
  const context = Object.assign(document.createElement('canvas'), {width: 1, height: 1}).getContext('2d', {willReadFrequently: true})!;
  const found = new Set<string>();
  for (const item of document.querySelectorAll<HTMLElement>('body *')) {
    if (![...item.childNodes].some(node => node.nodeType === 3 && node.textContent!.trim()) || !item.offsetParent || item.closest(':disabled,.sr-only,svg')) continue;
    const behind: string[] = [];
    for (let node: HTMLElement | null = item; node; node = node.parentElement) behind.unshift(getComputedStyle(node).backgroundColor);
    const style = getComputedStyle(item), size = parseFloat(style.fontSize), large = size >= 24 || (size >= 18.66 && Number(style.fontWeight) >= 700);
    // Inline, because named helpers do not survive the trip into the page.
    const [low, high] = [behind, [...behind, style.color]].map(colors => {
      context.fillStyle = '#fff';
      context.fillRect(0, 0, 1, 1);
      for (const color of colors) { context.fillStyle = color; context.fillRect(0, 0, 1, 1); }
      const [r, g, b] = [...context.getImageData(0, 0, 1, 1).data].map(value => value <= 10 ? value / 255 / 12.92 : ((value / 255 + 0.055) / 1.055) ** 2.4);
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    }).sort((a, b) => a - b);
    const ratio = (high! + 0.05) / (low! + 0.05);
    if (ratio < (large ? 3 : 4.5)) found.add(`${ratio.toFixed(2)} ${item.textContent!.trim().slice(0, 40)}`);
  }
  return [...found];
}

test('untrusted metadata stays text, failures can be retried, and every page fits both themes', {timeout: 120_000}, async () => {
  const app = await startDashboard([]);
  const {page, hub, view} = app;
  const dialog = page.getByRole('dialog');
  const hostile = '<img src=x onerror=window.pwned=true>';
  try {
    await app.claim();
    const server = randomUUID(), profile = randomUUID();
    hub.db.prepare('INSERT INTO upstream(id,name,url,status,created_at) VALUES(?,?,?,?,?)').run(server, `Notes ${hostile}`, 'https://example.com/mcp', 'active', Date.now());
    hub.db.prepare('INSERT INTO profile VALUES(?,?,?,?,?)').run(profile, `Research ${hostile}`, 'research', 0, Date.now());
    hub.db.prepare('INSERT INTO client(id,name,kind,profile_id,token_hash,created_at) VALUES(?,?,?,?,?,?)').run(randomUUID(), `Agent ${hostile}`, 'codex', profile, randomUUID(), Date.now());
    const add = hub.db.prepare('INSERT INTO tool(id,upstream_id,name,gateway_name,description,input_schema,fingerprint,approved_fingerprint,previous_metadata,risk,enabled) VALUES(?,?,?,?,?,?,?,?,?,?,?)');
    const long = `lookup_${'long_project_name_'.repeat(12)}`;
    add.run(randomUUID(), server, 'search_projects', 'notes__search', `Search project records. Filters narrow results. ${hostile}<examples>search(query='x')</examples>`, '{"type":"object"}', 'a', 'a', null, 'read', 1);
    add.run(randomUUID(), server, long, 'notes__long', hostile, '{"type":"object"}', 'b', 'b', null, 'read', 1);
    add.run(randomUUID(), server, 'changed_tool', 'notes__changed', hostile, '{"type":"object"}', 'new', 'old', JSON.stringify({description: `Before ${hostile}`}), 'write', 1);
    add.run(randomUUID(), server, 'new_tool', 'notes__new', '', '{"type":"object"}', 'c', null, null, 'unreviewed', 0);

    await page.route('**/api/v1/tools', route => route.fulfill({status: 503, contentType: 'application/json', body: '{"message":"Temporarily unavailable"}'}), {times: 1});
    await page.goto(`${app.config.origin}/#tools`);
    await page.getByText('Temporarily unavailable').waitFor();
    await page.getByRole('button', {name: 'Retry'}).click();
    const search = page.getByRole('row').filter({hasText: 'search_projects'});
    await search.getByText('Search project records.', {exact: true}).waitFor();

    await page.getByRole('button', {name: 'Review changed_tool'}).click();
    await dialog.getByText('This tool changed after you enabled it').waitFor();
    assert.match(await dialog.innerText(), /Before <img src=x/);
    assert.equal(await dialog.locator('img').count(), 0);
    await page.keyboard.press('Escape');

    for (const [width, theme] of [[1280, 'light'], [768, 'dark'], [360, 'light'], [360, 'dark']] as const) {
      await page.setViewportSize({width, height: 900});
      await app.theme(theme);
      for (const name of Object.keys(pages) as PageName[]) {
        await view(name);
        assert.equal(await page.getByText('This page could not load').count(), 0, name);
        assert.equal(await page.getByRole('main').locator('img').count(), 0, name);
        await app.assertNoOverflow(`${name} at ${width}px in ${theme}`);
        await app.capture(`${name}-${width}-${theme}`);
      }
      await view('profiles');
      await page.getByRole('button', {name: 'Edit tools'}).last().click();
      await dialog.getByRole('checkbox', {name: /^new_tool/}).waitFor();
      assert.equal(await dialog.getByRole('checkbox', {name: /^new_tool/}).isDisabled(), true, 'Tools that are not enabled cannot be granted');
      assert.equal(await dialog.getByRole('checkbox', {name: /^changed_tool/}).isDisabled(), true);
      assert.equal(await dialog.evaluate(node => [node, ...node.querySelectorAll('div')].every(item => item.scrollWidth <= item.clientWidth || getComputedStyle(item).display === 'inline')), true, 'Long names must wrap');
      const save = await dialog.getByRole('button', {name: 'Save access'}).boundingBox();
      assert(save && save.y + save.height <= 900 && save.x + save.width <= width, 'Save must stay on screen');
      await page.keyboard.press('Escape');
    }
    for (const name of ['overview', 'servers', 'tools'] as const) {
      await view(name);
      await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
      await app.assertNoOverflow(`${name} with 200% text`);
    }
    await page.evaluate(() => { document.documentElement.style.fontSize = ''; });
    await page.getByRole('button', {name: 'Toggle Sidebar'}).first().click();
    await dialog.getByRole('link', {name: 'MCP servers'}).click();
    await page.getByRole('heading', {name: 'MCP servers', level: 1}).waitFor();
    await dialog.waitFor({state: 'hidden'});
    await page.setViewportSize({width: 1280, height: 900});
    for (const title of Object.values(pages)) {
      await page.getByRole('navigation').getByRole('link', {name: title, exact: true}).click();
      await page.getByRole('heading', {name: title, exact: true, level: 1}).waitFor();
    }
    // Links from the previous dashboard keep working.
    await page.goto(`${app.config.origin}/#upstreams`);
    await page.getByRole('heading', {name: 'MCP servers', level: 1}).waitFor();
    assert.equal(await page.evaluate(() => (window as any).pwned), undefined);
    assert.deepEqual(await page.evaluate(() => Object.keys(localStorage)), ['wheremymcp-theme']);
    assert.deepEqual(app.errors, []);
    assert.deepEqual(app.problems, []);
  } finally { await app.stop(); }
});

test('owner adds a command server from pasted JSON, switches modes without losing input, and edits it without seeing its values', {timeout: 120_000}, async () => {
  const app = await startDashboard([]);
  const {page, hub, row, count, view, menu} = app;
  const dialog = page.getByRole('dialog');
  const button = (name: string) => dialog.getByRole('button', {name, exact: true});
  const closed = () => dialog.waitFor({state: 'hidden'});
  const script = fileURLToPath(new URL('./fixtures/stdio-server.mjs', import.meta.url));
  const value = 'json-canary-value-123';
  const launch = () => { const {id, launch} = row('SELECT id,launch FROM upstream'); return JSON.parse(hub.open(launch, `launch:${id}`)); };
  const json = () => dialog.getByLabel('Server JSON', {exact: true});
  const mode = (name: 'Form' | 'JSON') => dialog.getByRole('radio', {name, exact: true});
  try {
    await app.claim();
    await view('servers');
    await page.getByRole('button', {name: 'Add server'}).first().click();
    await dialog.getByLabel('Name', {exact: true}).fill('Pasted');
    // An unchanged draft switches back without parsing, even when the draft is not yet a valid server.
    await dialog.getByLabel('How the gateway reaches it').selectOption('stdio');
    await mode('JSON').click();
    await mode('Form').click();
    assert.equal(await dialog.getByRole('alert').count(), 0, 'Switching never refuses');
    assert.equal(await dialog.getByLabel('Command', {exact: true}).count(), 1);
    await mode('JSON').click();
    await json().fill('{"mcpServers":');
    await dialog.getByLabel('Owner password').fill('Wrong-password-123!');
    await button('Add server').click();
    await dialog.getByRole('alert').filter({hasText: 'not valid'}).waitFor();
    await mode('Form').click();
    await dialog.getByText('The Form keeps its values until the JSON is valid.').waitFor();
    await mode('JSON').click();
    assert.equal(await json().inputValue(), '{"mcpServers":', 'An invalid paste keeps its text');

    await json().fill(JSON.stringify({mcpServers: {pasted: {command: process.execPath, args: [script], env: {API_TOKEN: value}, type: 'stdio'}}}));
    await dialog.getByText('Ignored: type. They are not sent.').waitFor();
    await mode('Form').click();
    assert.equal(await dialog.getByLabel('Command', {exact: true}).inputValue(), process.execPath);
    assert.equal(await dialog.getByLabel('Environment variables').inputValue(), `API_TOKEN=${value}`);
    await mode('JSON').click();
    assert.match(await json().inputValue(), new RegExp(value), 'Switching back keeps the input');

    await json().fill('{"mcpServers":{"pasted":{"command":"node","env":{"A":"${secret:TOKEN}"}}}}');
    await dialog.getByLabel('Owner password').fill('Wrong-password-123!');
    await button('Add server').click();
    await dialog.getByRole('alert').filter({hasText: 'Secret references'}).waitFor();
    assert.equal(count('SELECT count(*) FROM upstream'), 0, 'A secret reference is refused, not stored');

    await json().fill(JSON.stringify({mcpServers: {pasted: {command: process.execPath, args: [script], env: {API_TOKEN: value}}}}));
    await dialog.getByLabel('Owner password').fill('Wrong-password-123!');
    await button('Add server').click();
    await dialog.getByRole('alert').filter({hasText: 'password'}).waitFor();
    assert.equal(count('SELECT count(*) FROM upstream'), 0);
    await dialog.getByLabel('Owner password').fill(password);
    await button('Add server').click();
    await closed();
    await page.getByText('pasted added with 3 tools.').waitFor();
    assert.deepEqual(launch(), {command: process.execPath, args: [script], env: {API_TOKEN: value}});
    assert(!(await page.content()).includes(value));

    await menu('pasted', 'Edit');
    await mode('JSON').click();
    const shown = await json().inputValue();
    assert.match(shown, /"API_TOKEN": "<saved value>"/, 'A saved variable shows the placeholder');
    assert.equal(shown.includes(value), false, 'The saved value is never shown');
    await button('Save changes').click();
    await closed();
    assert.deepEqual(launch(), {command: process.execPath, args: [script], env: {API_TOKEN: value}}, 'Leaving the placeholder keeps the stored value');
  } finally { await app.stop(); }
});

test('a paused server says so, an edit that ends direct runs shows it before saving, and Default access shows its real state', {timeout: 120_000}, async () => {
  const app = await startDashboard([{name: 'append', description: 'Append a reviewed note', inputSchema: {type: 'object', properties: {text: {type: 'string'}}, required: ['text'], additionalProperties: false}}]);
  const {page, hub, row, count, view, menu} = app;
  const dialog = page.getByRole('dialog');
  const button = (name: string) => dialog.getByRole('button', {name, exact: true});
  const closed = () => dialog.waitFor({state: 'hidden'});
  const writes = () => dialog.getByLabel('Write policy', {exact: true});
  const grantSwitch = () => dialog.getByLabel('Give the Default profile access', {exact: true});
  const policy = () => row('SELECT write_policy,status FROM upstream WHERE name=?', 'Notes');
  const account = () => dialog.getByLabel('Account', {exact: true});
  const chat = () => dialog.getByLabel('Confirm deletes in chat', {exact: true});
  // Screenshots at a phone width are written only when WHEREMYMCP_UX3_SHOTS names a folder.
  const shots = process.env.WHEREMYMCP_UX3_SHOTS;
  const shot = async (name: string) => { if (shots) await page.screenshot({path: join(shots, `ux3-${name}.png`)}); };
  try {
    await app.claim();
    await view('connections');
    await page.getByRole('button', {name: 'Add account'}).first().click();
    await dialog.getByLabel('Name', {exact: true}).fill('browser-account');
    await dialog.getByLabel('Secret', {exact: true}).fill(credential);
    await button('Add account').click();
    await closed();
    const connection = row('SELECT id FROM connection WHERE alias=?', 'browser-account');

    await view('servers');
    await page.setViewportSize({width: 390, height: 844});
    await page.getByRole('button', {name: 'Add server'}).first().click();
    await dialog.getByLabel('Name', {exact: true}).fill('Notes');
    await dialog.getByLabel('MCP URL').fill(app.upstreamUrl);
    await account().selectOption(connection.id);
    await dialog.getByLabel('Private IP addresses to allow').fill('127.0.0.1');
    await button('Add server').click();
    await closed();
    await page.getByText('Notes added with').waitFor();
    const id = row('SELECT id FROM upstream WHERE name=?', 'Notes').id;
    assert.ok(count('SELECT count(*) FROM profile_grant') > 0, 'Adding with trust and the Default switch on gives the Default profile the tools');

    // Every tool is granted: the switch is off and the dialog says what that covers. Nothing is granted by saving untouched.
    await menu('Notes', 'Enable tools');
    await dialog.getByText(/already has access to the 1 tool listed now/).waitFor();
    await dialog.getByText('While this is off, tools that keep their read, write or delete class stay accessible.').waitFor();
    assert.equal(await grantSwitch().isChecked(), false, 'The switch starts off; only the owner grants');
    await shot('3-default-access');
    await page.keyboard.press('Escape');
    await closed();

    // Direct runs on.
    await menu('Notes', 'Edit');
    await writes().selectOption('allow');
    await button('Save changes').click();
    await closed();
    assert.equal(policy().write_policy, 'allow');

    // Typing a change and reverting it leaves the switch on, nothing pauses, and saving keeps allow.
    await menu('Notes', 'Edit');
    await account().selectOption('');
    await dialog.getByText('Saving pauses this server').waitFor();
    await account().selectOption(connection.id);
    assert.equal(await dialog.getByText('Saving pauses this server').count(), 0, 'A reverted edit pauses nothing');
    assert.equal(await writes().inputValue(), 'allow', 'A reverted edit keeps the policy on');
    await button('Save changes').click();
    await closed();
    assert.deepEqual({...policy()}, {write_policy: 'allow', status: 'active'});

    // A form opened before someone else removed allow does not restore it on an unrelated save.
    await menu('Notes', 'Edit');
    hub.db.prepare('UPDATE upstream SET write_policy=? WHERE id=?').run('approve', id);
    await button('Save changes').click();
    await closed();
    assert.equal(policy().write_policy, 'approve', 'A stale form must not restore allow');
    hub.db.prepare('UPDATE upstream SET write_policy=? WHERE id=?').run('allow', id);
    // A hash change alone does not refetch the list, so the page is reloaded.
    await page.reload();
    await ready(page, 'servers');

    // An account change pauses the server and resets direct runs; the form says so before the save. An earlier switch
    // of this dialog (off, then on again) does not carry allow to the new account.
    await menu('Notes', 'Edit');
    await writes().selectOption('allow');
    assert.equal(await writes().inputValue(), 'allow');
    await account().selectOption('');
    await dialog.getByText('This edit resets the write policy to "Ask for writes and deletes". After you enable its tools again, they need approval.').waitFor();
    await dialog.getByText('Saving pauses this server').waitFor();
    assert.equal(await writes().inputValue(), 'approve', 'The policy must not look allow while the save ends it');
    await shot('2-edit-resets-writes');
    await button('Save changes').click();
    await closed();
    assert.deepEqual({...policy()}, {write_policy: 'approve', status: 'registered'});
    await page.getByText('Write and delete tools need approval again.').waitFor();

    // The table names the cause in plain words, never the old status.
    await page.getByText('Paused, enable its tools', {exact: true}).waitFor();
    assert.equal(await page.getByText('Needs approval', {exact: true}).count(), 0);
    await shot('1-paused-status');
    // At phone widths the status wraps, and the row's Actions button stays on screen.
    const onScreen = async (name: string) => {
      const box = await page.getByRole('button', {name, exact: true}).boundingBox();
      assert.ok(box && box.x >= 0 && box.x + box.width <= (page.viewportSize()?.width ?? 0), `${name} must stay on screen`);
    };
    await onScreen('Actions for Notes');
    await page.setViewportSize({width: 360, height: 800});
    await onScreen('Actions for Notes');
    await page.getByText('Paused, enable its tools', {exact: true}).waitFor();
    await shot('1b-paused-status-360');
    await view('overview');
    await page.getByText('Paused, enable its tools', {exact: true}).waitFor();
    await app.assertNoOverflow('overview at 360 px');
    await page.getByText('Paused, enable its tools', {exact: true}).scrollIntoViewIfNeeded();
    await shot('1c-overview-360');
    await page.setViewportSize({width: 390, height: 844});
    await view('servers');

    // The account changed, so the grants made for the old account no longer match: the dialog offers the switch, off.
    const before = count('SELECT count(*) FROM profile_grant');
    await menu('Notes', 'Enable tools');
    await dialog.getByText('The Default profile has no access to these tools yet.').waitFor();
    assert.equal(await grantSwitch().isChecked(), false);
    await page.keyboard.press('Escape');
    await closed();
    assert.equal(count('SELECT count(*) FROM profile_grant'), before, 'Closing the dialog changes no access');

    // Confirm deletes in chat is on; an account change turns it off, and the form says so before the save.
    hub.setSetting(`chat_confirm:${id}`, 'true');
    await page.reload();
    await ready(page, 'servers');
    await menu('Notes', 'Edit');
    assert.equal(await chat().isChecked(), true);
    await account().selectOption(connection.id);
    await dialog.getByText('This edit also turns off Confirm deletes in chat, so deletes wait on the Approvals page. Turn it on again after saving.').waitFor();
    assert.equal(await chat().isChecked(), false, 'The chat switch must not look on while the save turns it off');
    assert.equal(await chat().isDisabled(), true, 'The chat switch is locked while the save pauses the server');
    await chat().dispatchEvent('click');
    assert.equal(await chat().isChecked(), false, 'Turning it on during a pausing edit does nothing');
    await button('Save changes').click();
    await closed();
    assert.notEqual(row('SELECT value FROM settings WHERE key=?', `chat_confirm:${id}`)?.value, 'true', 'The pause turns chat confirmation off');

    // A disabled server stays disabled through a save. The dialog does not say it pauses the server, but the save still
    // resets direct runs and chat confirmation, and the toast reports it.
    hub.db.prepare("UPDATE upstream SET status='disabled', write_policy='allow' WHERE id=?").run(id);
    await page.reload();
    await ready(page, 'servers');
    await menu('Notes', 'Edit');
    assert.equal(await dialog.getByText('pauses the server').count(), 0, 'A disabled server is not said to be paused');
    assert.equal(await writes().inputValue(), 'allow');
    await account().selectOption('');
    await writes().waitFor({state: 'visible'});
    assert.equal(await writes().inputValue(), 'approve', 'The reset shows the approve policy before the save');
    assert.equal(await dialog.getByText('Saving pauses this server').count(), 0, 'A disabled server is not paused by a save');
    assert.equal(await chat().isDisabled(), true, 'Chat confirmation is locked while the save pauses it; it was already off');
    await button('Save changes').click();
    await closed();
    assert.deepEqual({...policy()}, {write_policy: 'approve', status: 'disabled'});
    await page.getByText('Server saved. It stays disabled. Write and delete tools need approval again.').waitFor();
  } finally { await app.stop(); }
});

test('a server added without trust gets the Default switch, off, and enabling it with the switch on gives Default access', {timeout: 120_000}, async () => {
  const app = await startDashboard([{name: 'append', description: 'Append a reviewed note', inputSchema: {type: 'object', properties: {text: {type: 'string'}}, required: ['text'], additionalProperties: false}}]);
  const {page, row, count, view, menu} = app;
  const dialog = page.getByRole('dialog');
  const button = (name: string) => dialog.getByRole('button', {name, exact: true});
  const closed = () => dialog.waitFor({state: 'hidden'});
  const grantSwitch = () => dialog.getByLabel('Give the Default profile access', {exact: true});
  try {
    await app.claim();
    await view('connections');
    await page.getByRole('button', {name: 'Add account'}).first().click();
    await dialog.getByLabel('Name', {exact: true}).fill('browser-account');
    await dialog.getByLabel('Secret', {exact: true}).fill(credential);
    await button('Add account').click();
    await closed();
    const connection = row('SELECT id FROM connection WHERE alias=?', 'browser-account');
    await view('servers');
    await page.getByRole('button', {name: 'Add server'}).first().click();
    await dialog.getByLabel('Name', {exact: true}).fill('Later');
    await dialog.getByLabel('MCP URL').fill(app.upstreamUrl);
    await dialog.getByLabel('Account', {exact: true}).selectOption(connection.id);
    await dialog.getByLabel('Private IP addresses to allow').fill('127.0.0.1');
    await dialog.getByLabel('I trust this server: enable its tools now').click();
    await button('Add server').click();
    await closed();
    await page.getByText('Later added. Enable its tools when you are ready.').waitFor();
    assert.equal(count('SELECT count(*) FROM profile_grant'), 0, 'Without trust nothing is granted');

    // The dialog reads the access first, then shows the switch off: the server has no access yet.
    await menu('Later', 'Enable tools');
    await grantSwitch().waitFor();
    assert.equal(await grantSwitch().isChecked(), false);
    await dialog.getByLabel('I trust this server', {exact: true}).click();
    await grantSwitch().click();
    await button('Enable tools').click();
    await closed();
    await page.getByText(/tools? enabled\./).waitFor();
    assert.ok(count('SELECT count(*) FROM profile_grant') > 0, 'Turning the switch on grants the Default profile the enabled tools');
  } finally { await app.stop(); }
});

test('Enable tools starts from the server policy, and a write that was not reviewed asks until the owner marks it', {timeout: 120_000}, async () => {
  const app = await startDashboard([{name: 'append', description: 'Append a reviewed note', inputSchema: {type: 'object', properties: {text: {type: 'string'}}, required: ['text'], additionalProperties: false}}]);
  const {page, hub, row, view, menu} = app;
  const dialog = page.getByRole('dialog');
  const button = (name: string) => dialog.getByRole('button', {name, exact: true});
  const closed = () => dialog.waitFor({state: 'hidden'});
  const writes = () => dialog.getByLabel('Write policy', {exact: true});
  try {
    await app.claim();
    await view('connections');
    await page.getByRole('button', {name: 'Add account'}).first().click();
    await dialog.getByLabel('Name', {exact: true}).fill('browser-account');
    await dialog.getByLabel('Secret', {exact: true}).fill(credential);
    await button('Add account').click();
    await closed();
    const connection = row('SELECT id FROM connection WHERE alias=?', 'browser-account');
    await view('servers');
    await page.getByRole('button', {name: 'Add server'}).first().click();
    await dialog.getByLabel('Name', {exact: true}).fill('Notes');
    await dialog.getByLabel('MCP URL').fill(app.upstreamUrl);
    await dialog.getByLabel('Account', {exact: true}).selectOption(connection.id);
    await dialog.getByLabel('Private IP addresses to allow').fill('127.0.0.1');
    await button('Add server').click();
    await closed();
    const id = row('SELECT id FROM upstream WHERE name=?', 'Notes').id;

    await page.getByText('Notes added with').waitFor();

    // The owner sets deletes only in the edit dialog, which lists the write tools with their state.
    await menu('Notes', 'Edit');
    await writes().selectOption('deletes_only');
    await dialog.getByText('Runs after saving', {exact: true}).waitFor();
    await dialog.getByText('Saving marks all of these write tools as reviewed. They run at once after saving.').waitFor();
    await button('Save changes').click();
    await closed();
    assert.equal(hub.setting('writes_direct:' + id), 'true');

    // Enable tools starts from the policy the server has now, not from the default.
    await menu('Notes', 'Enable tools');
    assert.equal(await writes().inputValue(), 'deletes_only');
    await page.keyboard.press('Escape');
    await closed();

    // A write enabled later by management asks again. Marking it reviewed makes it run at once; the mark is stored for that version.
    hub.db.prepare("DELETE FROM settings WHERE key LIKE 'reviewed_tool:%'").run();
    await menu('Notes', 'Edit');
    await dialog.getByText('Asks', {exact: true}).waitFor();
    await button('Mark reviewed').click();
    await dialog.getByText('Runs at once', {exact: true}).waitFor();
    assert.equal(hub.db.prepare("SELECT count(*) FROM settings WHERE key LIKE 'reviewed_tool:%'").pluck().get(), 1);
  } finally { await app.stop(); }
});

test('bulk Enable on servers with different policies keeps each one unless the owner picks a policy', {timeout: 120_000}, async () => {
  const app = await startDashboard([{name: 'append', description: 'Append a reviewed note', inputSchema: {type: 'object', properties: {text: {type: 'string'}}, required: ['text'], additionalProperties: false}}]);
  const {page, hub, row, view, menu} = app;
  const dialog = page.getByRole('dialog');
  const button = (name: string) => dialog.getByRole('button', {name, exact: true});
  const closed = () => dialog.waitFor({state: 'hidden'});
  const writes = () => dialog.getByLabel('Write policy', {exact: true});
  // Deletes only is stored as write_policy approve plus the writes_direct setting, so the effective policy is read from both.
  const policies = () => Object.fromEntries((row('SELECT group_concat(id||\':\'||name||\':\'||write_policy) AS v FROM upstream') as {v: string}).v.split(',').map((entry) => { const [id, name, stored] = entry.split(':'); return [name, stored === 'allow' ? 'allow' : hub.setting('writes_direct:' + id) === 'true' ? 'deletes_only' : 'approve']; }));
  try {
    await app.claim();
    await view('connections');
    await page.getByRole('button', {name: 'Add account'}).first().click();
    await dialog.getByLabel('Name', {exact: true}).fill('browser-account');
    await dialog.getByLabel('Secret', {exact: true}).fill(credential);
    await button('Add account').click();
    await closed();
    const connection = row('SELECT id FROM connection WHERE alias=?', 'browser-account');
    await view('servers');
    for (const name of ['Notes', 'Other']) {
      await page.getByRole('button', {name: 'Add server'}).first().click();
      await dialog.getByLabel('Name', {exact: true}).fill(name);
      await dialog.getByLabel('MCP URL').fill(app.upstreamUrl);
      await dialog.getByLabel('Account', {exact: true}).selectOption(connection.id);
      await dialog.getByLabel('Private IP addresses to allow').fill('127.0.0.1');
      await button('Add server').click();
      await closed();
      await page.getByText(`${name} added with`).waitFor();
    }
    // Other runs everything; Notes keeps the default.
    await menu('Other', 'Edit');
    await writes().selectOption('allow');
    await button('Save changes').click();
    await closed();
    assert.equal(policies().Other, 'allow');

    // Two servers on different policies: the dialog starts on keep, and submitting it changes neither.
    await page.getByLabel('Select Notes', {exact: true}).click();
    await page.getByLabel('Select Other', {exact: true}).click();
    await page.getByRole('button', {name: 'Enable tools', exact: true}).first().click();
    assert.equal(await writes().inputValue(), 'keep');
    await dialog.getByLabel('I trust these servers', {exact: true}).click();
    await button('Enable tools').click();
    await closed();
    assert.equal(policies().Notes, 'approve', 'keep leaves the server on its policy');
    assert.equal(policies().Other, 'allow', 'keep never loosens or tightens a server');

    // An explicit choice is sent to every selected server.
    await page.getByLabel('Select Notes', {exact: true}).click();
    await page.getByLabel('Select Other', {exact: true}).click();
    await page.getByRole('button', {name: 'Enable tools', exact: true}).first().click();
    await writes().selectOption('deletes_only');
    await dialog.getByLabel('I trust these servers', {exact: true}).click();
    await button('Enable tools').click();
    await closed();
    assert.equal(policies().Notes, 'deletes_only');
    assert.equal(policies().Other, 'deletes_only');
  } finally { await app.stop(); }
});

test('the deletes only hint says writes ask until reviewed, and an account change saved with it does not claim to mark anything', {timeout: 120_000}, async () => {
  const app = await startDashboard([{name: 'append', description: 'Append a reviewed note', inputSchema: {type: 'object', properties: {text: {type: 'string'}}, required: ['text'], additionalProperties: false}}]);
  const {page, hub, row, view, menu} = app;
  const dialog = page.getByRole('dialog');
  const button = (name: string) => dialog.getByRole('button', {name, exact: true});
  const closed = () => dialog.waitFor({state: 'hidden'});
  const writes = () => dialog.getByLabel('Write policy', {exact: true});
  const hintText = 'Under deletes only, a write asks until you review it under Edit.';
  try {
    await app.claim();
    await view('connections');
    for (const alias of ['first-account', 'second-account']) {
      await page.getByRole('button', {name: 'Add account'}).first().click();
      await dialog.getByLabel('Name', {exact: true}).fill(alias);
      await dialog.getByLabel('Secret', {exact: true}).fill(credential);
      await button('Add account').click();
      await closed();
    }
    const first = row('SELECT id FROM connection WHERE alias=?', 'first-account');
    const second = row('SELECT id FROM connection WHERE alias=?', 'second-account');
    await view('servers');
    await page.getByRole('button', {name: 'Add server'}).first().click();
    await dialog.getByLabel('Name', {exact: true}).fill('Notes');
    await dialog.getByLabel('MCP URL').fill(app.upstreamUrl);
    await dialog.getByLabel('Account', {exact: true}).selectOption(first.id);
    await dialog.getByLabel('Private IP addresses to allow').fill('127.0.0.1');
    // The Add dialog shows the hint only for deletes only.
    await writes().selectOption('deletes_only');
    await dialog.getByText(hintText).waitFor();
    await button('Add server').click();
    await closed();
    await page.getByText('Notes added with').waitFor();
    const id = row('SELECT id FROM upstream WHERE name=?', 'Notes').id;
    assert.equal(hub.setting('writes_direct:' + id), 'true');

    // Moving the server to another account is saved with deletes only: nothing is marked, so no warning is shown.
    await menu('Notes', 'Edit');
    await dialog.getByLabel('Account', {exact: true}).selectOption(second.id);
    await dialog.getByText('Saving pauses this server').waitFor();
    // The moved save resets the switch to approve until the owner picks deletes only again.
    await writes().selectOption('deletes_only');
    await dialog.getByText('Asks', {exact: true}).waitFor();
    assert.equal(await dialog.getByText('Saving marks all of these write tools as reviewed.', {exact: false}).count(), 0, 'no warning while the save moves the server');
    await button('Save changes').click();
    await closed();
    assert.equal(hub.setting('writes_direct:' + id), 'true', 'deletes only kept');
    assert.equal(hub.db.prepare("SELECT count(*) FROM settings WHERE key LIKE 'reviewed_tool:%'").pluck().get(), 0, 'nothing marked by the moving save');
  } finally { await app.stop(); }
});
