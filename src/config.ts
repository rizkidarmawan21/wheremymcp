import { resolve } from 'node:path';
import { BlockList, isIP } from 'node:net';

export interface HubConfig {
  dataDir: string; masterKeyFile: string; bootstrapTokenFile: string;
  host: string; port: number; origin: string; publicMode: boolean;
  trustedProxies: string[]; sessionTtlMs: number; sessionIdleMs: number;
  bootstrapTtlMs: number; maxBodyBytes: number; auditRetentionDays: number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): HubConfig {
  const dataDir = resolve(env.HUB_DATA_DIR || 'data');
  const port = integer(env.HUB_PORT, 8080, 1, 65535);
  const host = env.HUB_HOST || '127.0.0.1';
  const publicMode = env.HUB_PUBLIC_MODE === 'true';
  const origin = env.HUB_ORIGIN || `http://127.0.0.1:${port}`;
  const url = new URL(origin);
  if (url.origin !== origin || url.username || url.password) throw new Error('HUB_ORIGIN must be an exact origin without a path or credentials');
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('HUB_ORIGIN requires HTTP or HTTPS');
  const trustedProxies = (env.HUB_TRUSTED_PROXIES || '').split(',').map(s => s.trim()).filter(Boolean);
  if (trustedProxies.some(p => !isIP(p) && !isPrivateRange(p))) throw new Error('Trusted proxies must be explicit IP addresses, or private IPv4 ranges such as 100.64.0.0/16');
  if (!['127.0.0.1', '::1', 'localhost'].includes(host) && env.HUB_CONTAINER_MODE !== 'true' && !publicMode) {
    throw new Error('Direct installs must bind loopback; container binding requires HUB_CONTAINER_MODE=true');
  }
  // Plain HTTP beyond this machine is only for a network that encrypts traffic itself, such as WireGuard.
  const privateNetwork = env.HUB_PRIVATE_NETWORK === 'true';
  if (privateNetwork && publicMode) throw new Error('HUB_PRIVATE_NETWORK cannot be combined with public mode');
  if (!publicMode && !['localhost','127.0.0.1','[::1]'].includes(url.hostname) && !(privateNetwork && isPrivateAddress(url.hostname))) {
    throw new Error('Local mode requires a loopback origin, or HUB_PRIVATE_NETWORK=true with a private IP address');
  }
  if (publicMode && url.protocol !== 'https:') throw new Error('Public mode requires HTTPS');
  if (publicMode && trustedProxies.length === 0) throw new Error('Public mode requires explicit trusted proxies');
  return {
    dataDir, masterKeyFile: resolve(env.HUB_MASTER_KEY_FILE || `${dataDir}/master.key`),
    bootstrapTokenFile: resolve(env.HUB_BOOTSTRAP_TOKEN_FILE || `${dataDir}/bootstrap.token`),
    host, port, origin, publicMode, trustedProxies,
    sessionTtlMs: integer(env.HUB_SESSION_TTL_MS, 12*3600_000, 60_000, 7*86400_000),
    sessionIdleMs: integer(env.HUB_SESSION_IDLE_MS, 30*60_000, 60_000, 86400_000),
    bootstrapTtlMs: integer(env.HUB_BOOTSTRAP_TTL_MS, 30*60_000, 60_000, 86400_000),
    maxBodyBytes: integer(env.HUB_MAX_BODY_BYTES, 1024*1024, 1024, 8*1024*1024),
    auditRetentionDays: integer(env.HUB_AUDIT_RETENTION_DAYS, 30, 1, 365),
  };
}

const privateRanges = [['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['100.64.0.0', 10]] as const;
const privateAddresses = blockList(privateRanges.map(range => range.join('/')));
const isPrivateAddress = (hostname: string) => isIP(hostname) === 4 && privateAddresses.check(hostname);
function isPrivateRange(value: string) {
  const [, address = '', prefix] = /^([\d.]+)\/(\d{1,2})$/.exec(value) || [];
  return isIP(address) === 4 && Number(prefix) <= 32 && privateRanges.some(([base, min]) => Number(prefix) >= min && blockList([`${base}/${min}`]).check(address));
}

/** Matches the addresses and IPv4 ranges of a list such as HUB_TRUSTED_PROXIES. */
export function blockList(entries: string[]) {
  const list = new BlockList();
  for (const entry of entries) {
    const [address, prefix] = entry.split('/') as [string, string?];
    if (prefix === undefined) list.addAddress(address, isIP(address) === 6 ? 'ipv6' : 'ipv4');
    else list.addSubnet(address, Number(prefix), 'ipv4');
  }
  return list;
}

function integer(value: string | undefined, fallback: number, min: number, max: number): number {
  const n = value === undefined ? fallback : Number(value);
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error(`Invalid integer configuration, expected ${min}..${max}`);
  return n;
}
