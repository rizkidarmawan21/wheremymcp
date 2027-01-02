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
    case 'tool.approve': {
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

function render(alert: Alert, now: number): string {
  const lines = [`wheremymcp: ${alert.title ?? titles[alert.kind]}`];
  if (alert.client) lines.push(`Client: ${clean(alert.client, 80)}`);
  if (alert.server) lines.push(`Server: ${clean(alert.server, 120)}`);
  if (alert.tool) lines.push(`Tool: ${clean(alert.tool, 120)}`);
  if (alert.item) lines.push(`Item: ${clean(alert.item, 120)}`);
  lines.push(`Time: ${new Date(now).toISOString()}`);
  lines.push(`IP: ${alert.ip && isIP(alert.ip) ? alert.ip : 'unknown'}`);
  return lines.join('\n');
}

export function readTarget(hub: Hub): Target | undefined {
  const sealed = hub.setting('alerts:target');
  if (!sealed) return undefined;
  try { return JSON.parse(hub.open(sealed, 'alerts:telegram')) as Target; } catch { return undefined; }
}

const enabled = (hub: Hub) => hub.setting('alerts:enabled') === 'true';
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/**
 * Sends alerts after the action has been audited, never in its path. Each kind may send once a minute and twenty
 * times an hour. A held alert is not dropped: it goes into a summary that names its kind and client, at most every
 * ten minutes. The queue is in memory, so a restart loses what is not yet sent.
 */
export class AlertChannel {
  private queue: string[] = [];
  private draining = false;
  private sent = new Map<Kind, number[]>();
  private held = new Map<string, { title: string; count: number; clients: Set<string> }>();
  private lastSummary = 0;
  private timer: NodeJS.Timeout;

  constructor(private readonly hub: Hub, private readonly fetcher: Fetcher = safeFetch, private readonly delayMs = retryDelayMs) {
    this.timer = setInterval(() => this.flushSummary(Date.now()), flushEveryMs);
    this.timer.unref();
  }

  observe(event: AuditInput): void {
    if (!enabled(this.hub)) return;
    const alert = classify(this.hub, event);
    if (!alert) return;
    const now = Date.now();
    const times = (this.sent.get(alert.kind) ?? []).filter(time => now - time < hourMs);
    this.sent.set(alert.kind, times);
    const last = times.at(-1);
    if ((last === undefined || now - last >= minuteMs) && times.length < perKindPerHour && this.queue.length < queueLimit) {
      times.push(now);
      this.queue.push(render(alert, now));
      void this.drain();
      return;
    }
    this.hold(alert);
  }

  /** The test message goes once, without the queue. It answers whether the stored target accepts messages. */
  async sendTest(): Promise<boolean> {
    const target = readTarget(this.hub);
    if (!target) return false;
    const text = `wheremymcp: test alert\nTime: ${new Date().toISOString()}\nIf you can read this, alerts reach this chat.`;
    try {
      const response = await this.send(target, text);
      if (response.ok) this.clearFailure();
      return response.ok;
    } catch { return false; }
  }

  close(): void {
    clearInterval(this.timer);
    this.queue = [];
    this.held.clear();
  }

  private hold(alert: Alert): void {
    const key = alert.kind;
    const entry = this.held.get(key) ?? { title: alert.title ?? titles[alert.kind], count: 0, clients: new Set<string>() };
    entry.count++;
    const name = alert.client ?? alert.server ?? alert.item;
    if (name && entry.clients.size < 10) entry.clients.add(clean(name, 80));
    this.held.set(key, entry);
  }

  private flushSummary(now: number): void {
    if (this.held.size === 0) return;
    if (!enabled(this.hub)) { this.held.clear(); return; }
    if (now - this.lastSummary < summaryGapMs || this.queue.length >= queueLimit) return;
    const lines = ['wheremymcp: alerts held back by the flood limit'];
    for (const entry of this.held.values()) lines.push(`${clean(entry.title, 120)}: ${entry.count} (clients: ${[...entry.clients].join(', ') || 'none named'})`);
    lines.push(`Time: ${new Date(now).toISOString()}`);
    this.queue.push(lines.join('\n'));
    this.lastSummary = now;
    this.held.clear();
    void this.drain();
  }

  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.queue.length) {
        const text = this.queue.shift()!;
        await this.deliver(text);
      }
    } finally { this.draining = false; }
  }

  private async deliver(text: string): Promise<void> {
    const target = readTarget(this.hub);
    if (!target || !enabled(this.hub)) return;
    let code = 'not_sent';
    for (let attempt = 1; attempt <= maxTries; attempt++) {
      try {
        const response = await this.send(target, text);
        if (response.ok) { this.clearFailure(); return; }
        code = `http_${response.status}`;
      } catch {
        // The thrown message of safeFetch is fixed, but the URL carries the bot token, so only a code is kept.
        code = 'request_rejected';
      }
      if (attempt < maxTries) await sleep(this.delayMs);
    }
    this.hub.withAuditPrincipal('system', () => this.hub.audit({ action: 'alert.failed', outcome: 'failure', detail: code }));
    this.hub.setSetting('alerts:failed_at', String(Date.now()));
  }

  private send(target: Target, text: string): Promise<Response> {
    return this.fetcher(`${telegramApi}/bot${target.token}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: target.chat_id, text, disable_web_page_preview: true }),
    }, { timeoutMs: 10_000, maxResponseBytes: 65_536 });
  }

  private clearFailure(): void {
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
    if (body.enabled && !(replacing ? body.telegram : hub.setting('alerts:target') !== undefined)) throw httpError(400, 'Set a bot token and chat ID before turning alerts on');
    if (body.telegram === null) hub.db.prepare("DELETE FROM settings WHERE key='alerts:target'").run();
    else if (body.telegram) hub.setSetting('alerts:target', hub.seal(JSON.stringify(body.telegram), 'alerts:telegram'));
    hub.setSetting('alerts:enabled', String(body.enabled));
    hub.audit({ principal: 'owner', action: 'alerts.update', detail: `enabled=${body.enabled}${replacing ? `,target=${body.telegram ? 'set' : 'removed'}` : ''}` });
    return status();
  });
  app.post('/api/v1/alerts/test', { preHandler: owner, config: stepUpLimit }, async (request, reply) => {
    const ok = await channel.sendTest();
    hub.audit({ principal: 'owner', action: 'alerts.test', outcome: ok ? 'success' : 'failure' });
    if (!ok) return reply.code(502).send({ error: 'alert_send_failed', message: 'Telegram did not accept the message. Check the bot token and chat ID.', request_id: request.id });
    return { ok: true };
  });
}
