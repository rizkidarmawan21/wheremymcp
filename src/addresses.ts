import { BlockList, isIP } from 'node:net';
import type { Hub } from './core.js';
import { normalize } from './gateway/network.js';

/** Client address allowlists and the history of addresses that used each client token. Kept in settings. */
export const maxAllowedAddresses = 32;
const maxSeenAddresses = 20;
const seenWriteIntervalMs = 60_000;
const refusalAuditWindowMs = 10 * 60_000;
const refusalAudited = new Map<string, number>();

export interface AddressRange { family: 4 | 6; base: string; prefix: number }
export interface SeenAddress { ip: string; first_seen: number; last_seen: number }

const badRequest = (message: string) => Object.assign(new Error(message), { statusCode: 400 });
const invalidEntry = 'Each entry must be an IPv4 or IPv6 address, or a range such as 203.0.113.0/24.';

/** Canonical text of a client address, or undefined when it is not an address. IPv4-mapped IPv6 becomes IPv4. */
export function canonicalAddress(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  try { return normalize(value); } catch { return undefined; }
}

/** A plain address or a CIDR range. IPv4-mapped IPv6 ranges (with a prefix of at least 96) become IPv4 ranges. */
export function parseRange(entry: string): AddressRange {
  const match = /^([^/]+)(?:\/(\d{1,3}))?$/.exec(entry.trim());
  const base = match ? canonicalAddress(match[1]) : undefined;
  if (!match || base === undefined) throw badRequest(invalidEntry);
  const written = match[2] === undefined ? undefined : Number(match[2]);
  const family = isIP(base) as 4 | 6;
  let prefix = written ?? (isIP(match[1]!) === 6 ? 128 : 32);
  if (isIP(match[1]!) === 6 && family === 4) {
    if (prefix < 96) throw badRequest(invalidEntry);
    prefix -= 96;
  }
  if (prefix < 0 || prefix > (family === 4 ? 32 : 128)) throw badRequest(invalidEntry);
  return { family, base, prefix };
}

export function rangeText({ family, base, prefix }: AddressRange): string {
  return prefix === (family === 4 ? 32 : 128) ? base : `${base}/${prefix}`;
}

/** An IPv6 range never matches an IPv4 address, and the reverse. Client addresses are canonical, so mapped ones are IPv4. */
function covers(range: AddressRange, address: string): boolean {
  const family = isIP(address);
  if (family !== range.family) return false;
  const list = new BlockList();
  list.addSubnet(range.base, range.prefix, range.family === 4 ? 'ipv4' : 'ipv6');
  return list.check(address, family === 4 ? 'ipv4' : 'ipv6');
}

function contains(outer: AddressRange, inner: AddressRange): boolean {
  return outer.family === inner.family && outer.prefix <= inner.prefix && covers(outer, inner.base);
}

/** Checks a list from the owner and returns it in canonical text. Refuses /0 and any range that overlaps a trusted proxy. */
export function validateAllowedAddresses(entries: string[], trustedProxies: string[]): string[] {
  if (entries.length > maxAllowedAddresses) throw badRequest(`At most ${maxAllowedAddresses} addresses can be allowed.`);
  const trusted = trustedProxies.map(parseRange);
  // An IPv6 range that covers the IPv4-mapped form of a trusted proxy would also cover the proxy, so it is refused too.
  trusted.push(...trusted.filter(proxy => proxy.family === 4).map(proxy => ({ family: 6 as const, base: `::ffff:${proxy.base}`, prefix: proxy.prefix + 96 })));
  const texts = entries.map(entry => {
    const range = parseRange(entry);
    if (range.prefix === 0) throw badRequest('A range of /0 would allow every address. List the addresses you use.');
    if (trusted.some(proxy => contains(proxy, range) || contains(range, proxy)))
      throw badRequest('This address or range is a trusted proxy, or overlaps one, so it cannot be allowed.');
    return rangeText(range);
  });
  if (new Set(texts).size !== texts.length) throw badRequest('Each address can be listed once.');
  return texts;
}

const parseList = <T>(value: string | undefined): T[] => {
  try { const parsed = JSON.parse(value ?? '[]'); return Array.isArray(parsed) ? parsed : []; } catch { return []; }
};

export function readAllowedAddresses(hub: Hub, id: string): string[] {
  return parseList<string>(hub.setting(`client_ips:${id}`));
}

/** An empty list means any address, so the setting is removed rather than stored empty. */
export function writeAllowedAddresses(hub: Hub, id: string, entries: string[]): void {
  if (entries.length) hub.setSetting(`client_ips:${id}`, JSON.stringify(entries));
  else hub.db.prepare('DELETE FROM settings WHERE key=?').run(`client_ips:${id}`);
}

export function readSeenAddresses(hub: Hub, id: string): SeenAddress[] {
  return parseList<SeenAddress>(hub.setting(`client_seen:${id}`));
}

function recordSeen(hub: Hub, id: string, ip: string, now: number): void {
  const seen = readSeenAddresses(hub, id);
  const known = seen.find(entry => entry.ip === ip);
  if (known) {
    if (now - known.last_seen < seenWriteIntervalMs) return;
    known.last_seen = now;
  } else {
    seen.push({ ip, first_seen: now, last_seen: now });
    // Audited for the Telegram alerts, which report an address the token was not used from before.
    hub.audit({ principal: id, action: 'client.ip_new', resource: id, outcome: 'success', detail: `ip:${ip}` });
  }
  seen.sort((a, b) => b.last_seen - a.last_seen);
  hub.setSetting(`client_seen:${id}`, JSON.stringify(seen.slice(0, maxSeenAddresses)));
}

/**
 * Call after the token is known to be valid. Refused requests get the same answer as a bad token, so the caller
 * throws that. A refusal is audited at most once per client in a window; the audit detail carries the address.
 */
export function admitAddress(hub: Hub, id: string, ip: string | undefined): boolean {
  const allowed = readAllowedAddresses(hub, id);
  const address = canonicalAddress(ip);
  const ok = allowed.length === 0 || (address !== undefined && allowed.some(entry => covers(parseRange(entry), address)));
  if (!ok) {
    const now = Date.now(), last = refusalAudited.get(id);
    if (last === undefined || now - last >= refusalAuditWindowMs) {
      refusalAudited.set(id, now);
      hub.audit({ principal: id, action: 'client.ip_refused', resource: id, outcome: 'deny', detail: `ip:${address ?? 'unknown'}` });
    }
    return false;
  }
  if (address !== undefined) recordSeen(hub, id, address, Date.now());
  return true;
}
