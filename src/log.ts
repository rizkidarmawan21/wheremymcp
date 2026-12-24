import { AsyncLocalStorage } from 'node:async_hooks';
import { SdkError, SdkErrorCode } from '@modelcontextprotocol/client';

// Container logs, one JSON line per event. Fastify's own logger stays off, since it records URLs.
// Never pass bodies, headers, query strings, env values, arguments, tokens, child output or error messages.
export type Sink = (line: string, error: boolean) => void;
export type Log = (fields: Record<string, unknown>, error?: boolean) => void;
export const requestId = new AsyncLocalStorage<string>();
export function createLog(sink?: Sink): Log {
  if (!sink) return () => {};
  return (fields, error = false) => sink(JSON.stringify({ time: new Date().toISOString(), request_id: requestId.getStore(), ...fields }) + '\n', error);
}

const reasons = new Set(['too_many_tools','invalid_tool','invalid_schema','schema_too_complex','unsafe_schema_pattern','invalid_pagination','payload_too_large','payload_too_deep','upstream_connect_failure','upstream_cancelled','upstream_changed_during_discovery','too_many_processes','connection_unavailable','invalid_connection','invalid_credential_header','credential_origin_mismatch','invalid_address','dns_timeout','invalid_private_exception','invalid_target','blocked_target','https_required','outbound_timeout','redirect_forbidden','response_too_large','too_many_events']);
// A fixed code for why an outbound call failed; upstream text never passes through.
export function safeReason(error: unknown, signal?: AbortSignal): string {
  if (signal?.aborted) return 'timeout';
  const top = error as { message?: string; cause?: { cause?: unknown } } | undefined;
  // The nearest cause says more than a wrapper such as upstream_connect_failure.
  for (const item of [top?.cause?.cause, top?.cause, top]) {
    if (!item) continue;
    if (SdkError.isInstance(item)) return item.code === SdkErrorCode.RequestTimeout ? 'timeout' : 'sdk_' + item.code;
    const { message, code } = item as { message?: string; code?: unknown };
    if (typeof code === 'string' && /^E[A-Z_]{2,30}$/.test(code)) return code;
    if (message && reasons.has(message)) return message;
  }
  return 'unclassified';
}
