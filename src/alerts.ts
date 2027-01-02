import { AsyncLocalStorage } from 'node:async_hooks';
import { isIP } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { type AuditInput, type Hub, httpError, type OwnerGuard } from './core.js';
import { verifyOwnerStepUp } from './management.js';
import { safeFetch, type FetchPolicy } from './gateway/network.js';

type Fetcher = (input: string | URL | Request, init?: RequestInit, policy?: FetchPolicy) => Promise<Response>;

// The address of the request being handled, so an alert can name it. app.ts sets it for every route.
export const requestIp = new AsyncLocalStorage<string | undefined>();

// Telegram is the only channel. The host is fixed: the bot token is the only part of the URL that changes.
const telegramApi = 'https://api.telegram.org';
const maxTries = 3;
const retryDelayMs = 2_000;
const queueLimit = 50;
const flushEveryMs = 60_000;
const summaryGapMs = 10 * 60_000;
const minuteMs = 60_000, hourMs = 3_600_000;
const perKindPerHour = 20;
const maxMessage = 3800;          // Telegram allows 4096 characters; the rest is room for the header
const maxSummaries = 3;           // messages sent per summary; the rest wait for the next one
const rowsPerTitle = 200;
const maxRetryAfterSeconds = 60;

const titles = {
  'client.created': 'Client created',
  'client.rotated': 'Client token rotated',
  'client.revoked': 'Client revoked',
  'client.management_changed': 'Management access changed',
  'client.ip_new': 'Token used from a new address',
  'client.ip_refused': 'Token refused from a blocked address',
  'policy.write_policy': 'Write policy changed',
  'policy.endpoint': 'Server address or account changed',
  'policy.server_disabled': 'Server disabled',
  'policy.server_enabled': 'Server enabled',
  'policy.tool_changed': 'Tool class or enable changed',
  'policy.tools_enabled': 'Tools enabled in bulk',
  'policy.profile_access': 'Profile access changed',
  'policy.emergency_stop': 'Emergency stop changed',
  'policy.alerts_changed': 'Alert settings changed',
  'client.addresses_changed': 'Allowed addresses changed',
  'policy.account_rotated': 'Account secret replaced',
  'policy.chat_confirm_on': 'Chat confirmation turned on',
  'delete.run': 'Delete ran',
  'delete.management': 'Management deleted an item',
} as const;
type Kind = keyof typeof titles;
const writePolicyNames: Record<string, string> = { allow: 'Run everything', deletes_only: 'Ask for deletes only' };

interface Alert { kind: Kind; title?: string; client?: string; server?: string; tool?: string; item?: string; ip?: string }
interface Target { token: string; chat_id: string }

/**
 * Removes what a reader could mistake for layout or a second message: control, format (bidi, zero-width) and
 * separator characters. Names are chosen by whoever created the client or server, so they are capped and plain.
 */
export function clean(value: string, max: number): string {
  const text = value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').replace(/\s+/g, ' ').trim();
  return [...text].slice(0, max).join('');
}

const ipFrom = (detail?: string): string | undefined => (detail?.startsWith('ip:') ? detail.slice(3) : undefined);

// Maps an audit row to an alert. Only rows that name a change of trust or a deletion are alerts; the rest stay audit only.
function classify(hub: Hub, event: AuditInput): Alert | undefined {
  const principal = event.principal ?? 'system';
  const actor = principal.startsWith('management:') ? principal.slice('management:'.length) : principal;
  const resource = event.resource, detail = event.detail;
  const clientName = (id?: string) => (id ? (hub.db.prepare('SELECT name FROM client WHERE id=? UNION ALL SELECT name FROM management_client WHERE id=?').pluck().get(id, id) as string | undefined) : undefined);
  const serverName = (id?: string) => (id ? (hub.db.prepare('SELECT name FROM upstream WHERE id=?').pluck().get(id) as string | undefined) : undefined);
  const toolOf = (id?: string) => (id ? (hub.db.prepare('SELECT t.name AS tool,t.risk,u.name AS server FROM tool t JOIN upstream u ON u.id=t.upstream_id WHERE t.id=?').get(id) as { tool: string; risk: string; server: string } | undefined) : undefined);
  const ip = ipFrom(detail) ?? requestIp.getStore();
  switch (event.action) {
    case 'client.create': case 'management.client.create':
      return { kind: 'client.created', client: clientName(resource), ip };
    case 'client.rotate': case 'management.client.rotate':
      return { kind: 'client.rotated', client: clientName(resource), ip };
    case 'client.revoke': case 'client.revoke_management_issued': case 'management.client.revoke':
      return { kind: 'client.revoked', client: clientName(resource), ip };
    case 'client.management.update':
      return { kind: 'client.management_changed', client: clientName(resource), ip };
    case 'client.ip_new':
      return { kind: 'client.ip_new', client: clientName(resource), ip: ipFrom(detail) };
    case 'client.ip_refused':
      return { kind: 'client.ip_refused', client: clientName(resource), ip: ipFrom(detail) };
    case 'upstream.write_policy': {
      if (detail !== 'allow' && detail !== 'deletes_only') return undefined;
      return { kind: 'policy.write_policy', title: `Write policy changed to ${writePolicyNames[detail]}`, server: serverName(resource) ?? event.label, ip };
    }
    case 'upstream.update':
      if (detail !== 'endpoint_or_account') return undefined;
      return { kind: 'policy.endpoint', server: serverName(resource), ip };
    case 'upstream.disable':
      return { kind: 'policy.server_disabled', server: serverName(resource), ip };
    case 'upstream.approve':
      return { kind: 'policy.server_enabled', server: serverName(resource), ip };
    case 'upstream.tools.auto_approve':
      return { kind: 'policy.tools_enabled', server: serverName(resource), ip };
    case 'client.addresses_update':
      return { kind: 'client.addresses_changed', client: clientName(resource), ip };
    case 'connection.rotate': {
      const alias = hub.db.prepare('SELECT alias FROM connection WHERE id=?').pluck().get(resource) as string | undefined;
      return { kind: 'policy.account_rotated', item: alias, ip };
    }
    case 'upstream.chat_confirm':
      if (detail !== 'on') return undefined;
      return { kind: 'policy.chat_confirm_on', server: serverName(resource), ip };
    case 'tool.approve': {
      // The bulk enable audits each tool with this detail; the one "Tools enabled in bulk" alert covers the whole action.
      if (detail === 'trusted_server_annotations') return undefined;
      const tool = toolOf(resource);
      return { kind: 'policy.tool_changed', client: clientName(actor), server: tool?.server, tool: tool?.tool, ip };
    }
    case 'profile.grants.update':
      return { kind: 'policy.profile_access', ip };
    case 'emergency_stop.update':
      return { kind: 'policy.emergency_stop', title: `Emergency stop ${detail === 'enabled' ? 'turned on' : 'turned off'}`, ip };
    case 'alerts.update':
      return { kind: 'policy.alerts_changed', ip };
    case 'tool.run_direct': {
      const tool = toolOf(resource);
      return { kind: 'delete.run', client: clientName(actor), server: tool?.server, tool: tool?.tool, ip };
    }
    case 'approval.use': {
      const tool = toolOf(resource);
      if (tool?.risk !== 'delete') return undefined;
      return { kind: 'delete.run', client: clientName(actor), server: tool.server, tool: tool.tool, ip };
    }
    case 'upstream.delete': case 'profile.delete': case 'connection.delete':
      // The owner's own deletes are not alerts; the item's name was passed in as label, since the row is already gone.
      if (!principal.startsWith('management:')) return undefined;
      return { kind: 'delete.management', client: clientName(actor), item: event.label, ip };
    default:
      return undefined;
  }
}

// The fields of one alert, in message order. A held alert is listed as one line made of the same fields.
function fields(alert: Alert, now: number): string[] {
  const out: string[] = [];
  if (alert.client) out.push(`Client: ${clean(alert.client, 80)}`);
  if (alert.server) out.push(`Server: ${clean(alert.server, 120)}`);
  if (alert.tool) out.push(`Tool: ${clean(alert.tool, 120)}`);
  if (alert.item) out.push(`Item: ${clean(alert.item, 120)}`);
  out.push(`Time: ${new Date(now).toISOString()}`);
  out.push(`IP: ${alert.ip && isIP(alert.ip) ? alert.ip : 'unknown'}`);
  return out;
}

function render(alert: Alert, now: number): string {
  return [`wheremymcp: ${alert.title ?? titles[alert.kind]}`, ...fields(alert, now)].join('\n');
}

export function readTarget(hub: Hub): Target | undefined {
  const sealed = hub.setting('alerts:target');
  if (!sealed) return undefined;
  try { return JSON.parse(hub.open(sealed, 'alerts:telegram')) as Target; } catch { return undefined; }
}

const enabled = (hub: Hub) => hub.setting('alerts:enabled') === 'true';
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

interface Row { title: string; key: string; line: string; count: number; at: number }
// A queued message. A summary records the rows and event counts it reported, so they leave the list only once it is sent.
interface Job { text: string; taken?: Array<[Row, number]>; overflow?: Array<[string, number]> }

/**
 * Sends alerts after the action has been audited, never in its path. Each kind may send once a minute and twenty
 * times an hour. A held alert waits in a summary, sent at most every ten minutes and never while an earlier one is
 * still queued. Repeats of the same client, server, tool and item share one line with a count. The summary gives each
 * title its newest lines in turn, so a flood of one kind cannot push out another. Each title keeps 200 lines and
 * counts the rest in the summary. The queue is in memory, so a restart
 * loses what is not yet sent.
 */
export class AlertChannel {
  private queue: Job[] = [];
  private draining = false;
  private sent = new Map<Kind, number[]>();
  private rows = new Map<string, Row>();
  private overflow = new Map<string, number>();
  private lastSummary = 0;
  private timer: NodeJS.Timeout;

  constructor(private readonly hub: Hub, private readonly fetcher: Fetcher = safeFetch, private readonly delayMs = retryDelayMs) {
    this.timer = setInterval(() => {
      try { this.flushSummary(Date.now()); } catch { /* the next tick tries again */ }
    }, flushEveryMs);
    this.timer.unref();
  }

  observe(event: AuditInput): void {
    if (!enabled(this.hub)) return;
    const alert = classify(this.hub, event);
    if (!alert) return;
    const now = Date.now();
    const title = alert.title ?? titles[alert.kind];
    const times = (this.sent.get(alert.kind) ?? []).filter(time => now - time < hourMs);
    this.sent.set(alert.kind, times);
    const last = times.at(-1);
    if ((last === undefined || now - last >= minuteMs) && times.length < perKindPerHour && this.queue.length < queueLimit) {
      times.push(now);
      this.queue.push({ text: render(alert, now) });
      this.start();
      return;
    }
    this.hold(alert, title, now, event.resource);
  }

  /** The test message goes once, without the queue. It answers whether the stored target accepts messages. */
  async sendTest(): Promise<boolean> {
    const target = readTarget(this.hub);
    if (!target) return false;
    const text = `wheremymcp: test alert\nTime: ${new Date().toISOString()}\nIf you can read this, alerts reach this chat.`;
    const result = await this.post(target, text);
    // A working test is the owner's evidence that the channel is back, so the warning goes.
    if (result.ok) this.clearFailure();
    return result.ok;
  }

  /** One try to the chat being retired, so it learns it no longer gets alerts. A refusal is audited; nothing else changes. */
  async retire(target: Target, reason: string): Promise<void> {
    const result = await this.post(target, `wheremymcp: ${reason}\nTime: ${new Date().toISOString()}`);
    if (!result.ok) this.hub.withAuditPrincipal('system', () => this.hub.audit({ action: 'alert.failed', outcome: 'failure', detail: `notice_${result.code}` }));
  }

  close(): void {
    clearInterval(this.timer);
    this.queue = [];
    this.rows.clear();
    this.overflow.clear();
  }

  private pending(): number {
    return [...this.rows.values()].reduce((sum, row) => sum + row.count, 0) + [...this.overflow.values()].reduce((sum, count) => sum + count, 0);
  }

  private hold(alert: Alert, title: string, now: number, resource?: string): void {
    const line = fields(alert, now).join(', ');
    // Repeats share a line only from the same resource and address; another address or resource keeps its own line.
    const key = [title, resource, alert.ip, alert.client, alert.server, alert.tool, alert.item].map(part => clean(part ?? '', 200)).join('\u0000');
    const row = this.rows.get(key);
    if (row) { row.count++; row.line = line; row.at = now; return; }
    // A full title keeps its oldest and newest lines: the middle one is dropped and its count moved to the overflow,
    // so the pending total stays right and one flood cannot grow the list without limit.
    const sameTitle = [...this.rows.values()].filter(entry => entry.title === title).sort((a, b) => a.at - b.at);
    if (sameTitle.length >= rowsPerTitle) {
      const middle = sameTitle[Math.floor(sameTitle.length / 2)]!;
      this.rows.delete(middle.key);
      this.adjustOverflow(title, middle.count);
    }
    this.rows.set(key, { title, key, line, count: 1, at: now });
  }

  private flushSummary(now: number): void {
    if (this.rows.size === 0 && this.overflow.size === 0) return;
    if (!enabled(this.hub)) { this.rows.clear(); this.overflow.clear(); return; }
    // An earlier summary still queued would report the same rows, so wait for it.
    if (now - this.lastSummary < summaryGapMs || this.queue.length >= queueLimit || this.queue.length > 0) return;
    this.lastSummary = now;
    const header = `wheremymcp: alerts held back by the flood limit. Pending in total: ${this.pending()}.\nTime: ${new Date(now).toISOString()}`;
    const titles = [...new Set([...this.rows.values()].map(row => row.title))];
    // Within a title, the order alternates newest and oldest, so a summary shows both ends of a long run.
    const alternate = (list: Row[]): Row[] => {
      const out: Row[] = [];
      for (let low = 0, high = list.length - 1; low <= high; ) {
        out.push(list[low++]!);
        if (low <= high) out.push(list[high--]!);
      }
      return out;
    };
    const newest = new Map(titles.map(title => [title, alternate([...this.rows.values()].filter(row => row.title === title).sort((a, b) => b.at - a.at))]));
    // Round robin: each title's next row in turn, so every kind appears before any kind repeats.
    const order: Row[] = [];
    for (let depth = 0; ; depth++) {
      let any = false;
      for (const title of titles) {
        const list = newest.get(title)!;
        if (depth < list.length) { order.push(list[depth]!); any = true; }
      }
      if (!any) break;
    }
    const heading = (title: string) => {
      const listed = (newest.get(title) ?? []).reduce((sum, row) => sum + row.count, 0);
      const more = this.overflow.get(title) ?? 0;
      return `${clean(title, 120)}: ${listed + more} pending${more ? `, ${more} not listed` : ''}`;
    };
    type Message = { lines: string[]; taken: Array<[Row, number]>; overflow: Array<[string, number]>; size: number; headed: Set<string> };
    const fresh = (): Message => ({ lines: [], taken: [], overflow: [], size: header.length, headed: new Set() });
    const messages: Message[] = [];
    const reported = new Set<string>();
    let current = fresh();
    for (const row of order) {
      const text = `- ${row.line}${row.count > 1 ? ` (${row.count} times, newest shown)` : ''}`;
      const needsHeading = !current.headed.has(row.title);
      const need = text.length + 1 + (needsHeading ? heading(row.title).length + 1 : 0);
      if (current.size + need > maxMessage && current.lines.length) {
        // The last message is the one left; when the limit is reached, the rest waits for the next summary.
        if (messages.length + 1 >= maxSummaries) break;
        messages.push(current);
        current = fresh();
      }
      if (!current.headed.has(row.title)) {
        // Every message that carries a title repeats its heading, so a reader of one message sees what it is about.
        const line = heading(row.title);
        current.headed.add(row.title);
        current.lines.push(line);
        current.size += line.length + 1;
        const more = this.overflow.get(row.title) ?? 0;
        if (more && !reported.has(row.title)) { reported.add(row.title); current.overflow.push([row.title, more]); }
      }
      current.lines.push(text);
      current.size += text.length + 1;
      current.taken.push([row, row.count]);
    }
    if (current.lines.length) messages.push(current);
    for (const message of messages) this.queue.push({ text: [header, ...message.lines].join('\n'), taken: message.taken, overflow: message.overflow });
    this.start();
  }

  private adjustOverflow(title: string, delta: number): void {
    const left = (this.overflow.get(title) ?? 0) + delta;
    if (left > 0) this.overflow.set(title, left);
    else this.overflow.delete(title);
  }

  private consume(job: Job): void {
    for (const [row, count] of job.taken ?? []) {
      // A row dropped from the middle after this summary took it had its count moved to the overflow already.
      if (this.rows.get(row.key) !== row) { this.adjustOverflow(row.title, -count); continue; }
      row.count -= count;
      if (row.count <= 0) this.rows.delete(row.key);
    }
    for (const [title, count] of job.overflow ?? []) this.adjustOverflow(title, -count);
  }

  private start(): void {
    void this.drain().catch(() => { /* a failed drain leaves the queue for the next send */ });
  }

  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.queue.length) {
        const job = this.queue.shift()!;
        try { await this.deliver(job); } catch { /* this job is dropped; the next one still goes */ }
      }
    } finally { this.draining = false; }
  }

  private async deliver(job: Job): Promise<void> {
    const target = readTarget(this.hub);
    if (!target || !enabled(this.hub)) return;
    let code = 'not_sent';
    for (let attempt = 1; attempt <= maxTries; attempt++) {
      const result = await this.post(target, job.text);
      if (result.ok) { this.consume(job); return; }
      code = result.code;
      if (attempt < maxTries) await sleep(Math.max(this.delayMs, result.waitMs));
    }
    this.hub.withAuditPrincipal('system', () => this.hub.audit({ action: 'alert.failed', outcome: 'failure', detail: code }));
    this.hub.setSetting('alerts:failed_at', String(Date.now()));
  }

  private async post(target: Target, text: string): Promise<{ ok: true } | { ok: false; code: string; waitMs: number }> {
    try {
      const response = await this.send(target, text);
      if (response.ok) return { ok: true };
      // Telegram says how long to wait on a 429, in parameters.retry_after seconds. Capped, so a bad value cannot stall the queue.
      let waitMs = 0;
      if (response.status === 429) {
        const body = (await response.json().catch(() => undefined)) as { parameters?: { retry_after?: unknown } } | undefined;
        const seconds = Number(body?.parameters?.retry_after);
        if (Number.isFinite(seconds) && seconds > 0) waitMs = Math.min(seconds, maxRetryAfterSeconds) * 1000;
      }
      return { ok: false, code: `http_${response.status}`, waitMs };
    } catch {
      // The thrown message of safeFetch is fixed, but the URL carries the bot token, so only a code is kept.
      return { ok: false, code: 'request_rejected', waitMs: 0 };
    }
  }

  private send(target: Target, text: string): Promise<Response> {
    return this.fetcher(`${telegramApi}/bot${target.token}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: target.chat_id, text, disable_web_page_preview: true }),
    }, { timeoutMs: 10_000, maxResponseBytes: 65_536 });
  }

  /** The warning stays until the owner dismisses it or a test message gets through. */
  clearFailure(): void {
    this.hub.db.prepare("DELETE FROM settings WHERE key='alerts:failed_at'").run();
  }
}

const channels = new WeakMap<Hub, AlertChannel>();
/** Creates the channel for a hub on first use, or replaces it, and hooks it to the audit log. */
export function attachAlerts(hub: Hub, channel: AlertChannel): AlertChannel {
  channels.get(hub)?.close();
  channels.set(hub, channel);
  hub.auditSink = event => channel.observe(event);
  return channel;
}
export function alertsFor(hub: Hub): AlertChannel {
  return channels.get(hub) ?? attachAlerts(hub, new AlertChannel(hub));
}

const telegramInput = z.object({
  token: z.string().regex(/^\d{5,20}:[A-Za-z0-9_-]{20,100}$/),
  chat_id: z.string().regex(/^-?\d{1,20}$/),
}).strict();
const updateInput = z.object({
  enabled: z.boolean(),
  telegram: telegramInput.nullable().optional(),
  password: z.string().min(1).max(1024),
  totp: z.string().max(10).optional(),
}).strict();
const stepUpLimit = { rateLimit: { max: 8, timeWindow: '1 minute' } };

/** Owner only. Management is refused here: it has no owner session, and no alert route is a management operation. */
export async function registerAlerts(app: FastifyInstance, hub: Hub, owner: OwnerGuard): Promise<void> {
  const channel = alertsFor(hub);
  const status = () => ({
    enabled: enabled(hub),
    channel: 'telegram',
    configured: hub.setting('alerts:target') !== undefined,
  });
  app.get('/api/v1/alerts', { preHandler: owner }, async () => status());
  app.put('/api/v1/alerts', { preHandler: owner, config: stepUpLimit }, async request => {
    const body = updateInput.parse(request.body);
    await verifyOwnerStepUp(hub, request, body);
    const replacing = body.telegram !== undefined;
    const current = readTarget(hub);
    if (body.enabled && !(replacing ? body.telegram : current)) throw httpError(400, 'Set a bot token and chat ID before turning alerts on');
    // The chat that loses alerts, by switching off or by a new target, is told first, so it does not stay silent without a reason.
    const next = body.telegram === undefined ? current : body.telegram ?? undefined;
    const retired = enabled(hub) && current !== undefined && (!body.enabled || next === undefined || next.token !== current.token || next.chat_id !== current.chat_id);
    if (retired && current) await channel.retire(current, body.enabled ? 'this chat no longer receives alerts from this instance.' : 'alerts turned off. This chat gets no more alerts until they are turned on again.');
    if (body.telegram === null) hub.db.prepare("DELETE FROM settings WHERE key='alerts:target'").run();
    else if (body.telegram) hub.setSetting('alerts:target', hub.seal(JSON.stringify(body.telegram), 'alerts:telegram'));
    hub.setSetting('alerts:enabled', String(body.enabled));
    hub.audit({ principal: 'owner', action: 'alerts.update', detail: `enabled=${body.enabled}${replacing ? `,target=${body.telegram ? 'set' : 'removed'}` : ''}` });
    return status();
  });
  app.post('/api/v1/alerts/failure/dismiss', { preHandler: owner }, async () => {
    channel.clearFailure();
    return { ok: true };
  });
  app.post('/api/v1/alerts/test', { preHandler: owner, config: stepUpLimit }, async (request, reply) => {
    const ok = await channel.sendTest();
    hub.audit({ principal: 'owner', action: 'alerts.test', outcome: ok ? 'success' : 'failure' });
    if (!ok) return reply.code(502).send({ error: 'alert_send_failed', message: 'Telegram did not accept the message. Check the bot token and chat ID.', request_id: request.id });
    return { ok: true };
  });
}
