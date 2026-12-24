import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium, type Page} from '@playwright/test';
import {Server, createMcpHandler} from '@modelcontextprotocol/server';
import {toNodeHandler} from '@modelcontextprotocol/node';
import {Client, StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {createApp} from '../../src/app.js';
import {loadConfig} from '../../src/config.js';
import {Hub} from '../../src/core.js';

export const password = 'Local-browser-password-123';
export const credential = 'credential-canary-browser';
export const pages = {
  overview: 'Overview', servers: 'MCP servers', tools: 'Tools', connections: 'Accounts', skills: 'Skills', clients: 'Agent clients',
  profiles: 'Profiles', approvals: 'Approvals', audit: 'Audit log', backups: 'Backups', security: 'Security', guide: 'Guide', settings: 'Settings',
} as const;
export type PageName = keyof typeof pages;
export interface FixtureTool {name: string; description?: string; annotations?: Record<string, unknown>; inputSchema: {type: 'object'; [key: string]: unknown}}

async function freePort() {
  const server = createServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  await new Promise<void>(resolve => server.close(() => resolve()));
  return address.port;
}

/** The real app, a real authenticated MCP server behind it, and a browser on the dashboard. */
export async function startDashboard(tools: FixtureTool[]) {
  const dir = await mkdtemp(join(tmpdir(), 'wheremymcp-dashboard-'));
  const config = loadConfig({HUB_DATA_DIR: dir, HUB_PORT: String(await freePort())});
  const key = randomBytes(32);
  await writeFile(config.masterKeyFile, key, {mode: 0o600});
  await writeFile(config.bootstrapTokenFile, 'local-browser-claim', {mode: 0o600});
  const hub = new Hub(join(dir, 'hub.sqlite'), key, config);
  const app = await createApp(hub);
  const manifest = {tools};
  const handler = createMcpHandler(() => {
    const server = new Server({name: 'browser-fixture', version: '1'}, {capabilities: {tools: {}}});
    server.setRequestHandler('tools/list', () => ({tools: manifest.tools}));
    server.setRequestHandler('tools/call', request => ({content: [{type: 'text', text: String(request.params.arguments?.text)}]}));
    return server;
  });
  const nodeHandler = toNodeHandler(handler);
  const upstream = createServer((request, response) => {
    if (request.headers.authorization !== `Bearer ${credential}`) { response.writeHead(401); response.end(); return; }
    void nodeHandler(request, response);
  });
  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const address = upstream.address();
  assert(address && typeof address !== 'string');
  await app.listen({host: '127.0.0.1', port: config.port});
  const browser = await chromium.launch({headless: true});
  const page = await browser.newPage({viewport: {width: 1280, height: 900}, colorScheme: 'light'});
  page.setDefaultTimeout(10_000);
  const errors: string[] = [];
  const problems: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  // Chromium reports blocked styles and scripts only on the console.
  page.on('console', message => { if (/content security policy/i.test(message.text())) problems.push(message.text()); });
  const sdkClients: Client[] = [];

  return {
    hub, config, page, manifest, errors, problems,
    upstreamUrl: `http://127.0.0.1:${address.port}/mcp`,
    row: (sql: string, ...values: unknown[]) => hub.db.prepare(sql).get(...values) as any,
    count: (sql: string, ...values: unknown[]) => hub.db.prepare(sql).pluck().get(...values) as number,
    async connect(token: string) {
      const client = new Client({name: 'browser-test', version: '1'});
      sdkClients.push(client);
      await client.connect(new StreamableHTTPClientTransport(new URL(`${config.origin}/mcp`), {requestInit: {headers: {authorization: `Bearer ${token}`}}}));
      return client;
    },
    async view(name: PageName) {
      await page.goto(`${config.origin}/#${name}`);
      await ready(page, name);
    },
    async claim() {
      await page.goto(config.origin);
      await page.getByLabel('Setup token').fill('local-browser-claim');
      await page.getByLabel('Owner password').fill(password);
      await page.getByRole('button', {name: 'Create owner account'}).click();
      await page.getByRole('heading', {name: 'Save your recovery codes'}).waitFor();
      await page.getByRole('button', {name: 'I saved it'}).click();
      await this.login(password);
    },
    async login(secret: string) {
      await page.getByRole('heading', {name: 'Log in'}).waitFor();
      await page.getByLabel('Owner password').fill(secret);
      await page.getByRole('button', {name: 'Log in', exact: true}).click();
      await page.getByRole('button', {name: 'Stop gateway'}).or(page.getByRole('button', {name: 'Resume gateway'})).first().waitFor();
    },
    /** Opens the actions menu of a table row and chooses an item. */
    async menu(row: string, item: string) {
      await page.getByRole('menu').waitFor({state: 'detached'});
      await page.getByRole('button', {name: `Actions for ${row}`, exact: true}).click();
      await page.getByRole('menuitem', {name: item, exact: true}).click();
    },
    /** Answers the open confirmation and waits until it is gone. */
    async confirm(action: string) {
      const dialog = page.getByRole('alertdialog');
      await dialog.getByRole('button', {name: action, exact: true}).click();
      await dialog.waitFor({state: 'hidden'});
    },
    async theme(name: 'light' | 'dark') {
      await page.evaluate(value => localStorage.setItem('wheremymcp-theme', value), name);
      await page.reload();
      assert.equal(await page.evaluate(() => document.documentElement.classList.contains('dark')), name === 'dark');
    },
    async assertNoOverflow(label: string) {
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `${label} must not scroll sideways`);
    },
    /** Saves a screenshot in the ignored evidence folder when HUB_CAPTURE_DASHBOARD=true. */
    async capture(name: string) {
      if (process.env.HUB_CAPTURE_DASHBOARD !== 'true') return;
      const folder = fileURLToPath(new URL('../../docs/evidence/', import.meta.url));
      await mkdir(folder, {recursive: true});
      await page.screenshot({path: join(folder, `${name}.png`)});
    },
    async stop() {
      await Promise.all(sdkClients.map(client => client.close().catch(() => {})));
      await browser.close();
      await app.close();
      await handler.close();
      upstream.closeAllConnections();
      await new Promise<void>(resolve => upstream.close(() => resolve()));
      hub.close();
      await rm(dir, {recursive: true, force: true});
    },
  };
}
export type Dashboard = Awaited<ReturnType<typeof startDashboard>>;

export async function ready(page: Page, name: PageName) {
  await page.getByRole('heading', {name: pages[name], exact: true, level: 1}).waitFor();
  await page.getByRole('status', {name: 'Loading'}).waitFor({state: 'detached'});
}
