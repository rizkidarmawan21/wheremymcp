export type Risk = "read" | "write" | "delete"
export type Scope = "read" | "write" | "delete"

export interface Server {
  id: string
  name: string
  url: string
  connection_id: string | null
  status: string
  allowed_private_ips: string[]
  timeout_ms: number
  created_at: number
  write_policy: "approve" | "deletes_only" | "allow"
  chat_confirm: boolean
  /** True after management changed its URL or account: its tools need a grant from the owner again. */
  grant_required?: boolean
  /** Why the owner must review it: a change by management, or an import. */
  grant_reason?: 'management' | 'import'
  /** What management changed, with the value before the change. */
  managed_changes?: { field: string; from: string; at: number }[]
  /** Set for a server that the gateway starts itself. `env` lists names; values never leave the gateway. */
  launch?: { command: string; args: string[]; env: string[] }
}
/** What reaches the server: its URL, or the command that starts it. */
export const serverAddress = ({ url, launch }: Server) => (launch ? [launch.command, ...launch.args].join(" ") : url)
export interface Tool {
  id: string
  upstream_id: string
  upstream_name: string
  upstream_status: string
  connection_id: string | null
  name: string
  gateway_name: string
  description: string
  input_schema: unknown
  annotations: Record<string, unknown>
  fingerprint: string
  approved_fingerprint: string | null
  previous_metadata: unknown
  // Set by the tools list without paging: the owner reviewed this version, so a write runs at once under deletes only.
  reviewed?: boolean
  risk: Risk | "unreviewed"
  enabled: number
}
export interface Connection {
  id: string
  provider: string
  alias: string
  status: string
  identity: string
  scopes: string[]
  config: Record<string, unknown>
  expires_at: number | null
}
export interface Profile {
  id: string
  name: string
  /** Servers that management changed and the owner must grant again. Set by the profile list. */
  review?: { id: string; name: string; reason?: 'management' | 'import' }[]
  slug: string
  is_default: number
}
export interface Grant {
  tool_id: string
  connection_id: string | null
  action_class: Risk
}
export interface Client {
  id: string
  name: string
  kind: string
  profile_id: string
  status: string
  expires_at: number | null
  last_used: number | null
  management_scopes: Scope[]
}
export interface ClientConfig {
  snippet: string
  path: string | null
  instructions: string
  command: { setToken: string; persist: string; run: string; runNote: string | null; check: string; checkNote: string | null; reload: string } | null
  noCommand: string | null
}
export interface LegacyManager {
  id: string
  name: string
  scopes: Scope[]
  status: string
  expires_at: number
  last_used: number | null
}
export interface AuditEvent {
  id: string
  ts: number
  principal: string
  action: string
  resource: string
  outcome: string
  detail: string
  latency_ms: number | null
  profile_id?: string | null
  account_id?: string | null
  account_alias?: string | null
}
export interface PendingCall {
  id: string
  client: string
  server: string
  tool: string
  risk: Risk
  /** JSON text, with credential-looking values already replaced by the gateway. */
  arguments: string
  redacted: boolean
  /** A delete with hidden values can only be approved through the form. */
  by_hand: boolean
  created_at: number
  expires_at: number
}
export interface Overview {
  counts: Record<string, number>
  emergency_stop: boolean
  recent_events: AuditEvent[]
  /** Time of the last alert that failed after every try. Stays until Dismiss or a successful test message. Not sent to management. */
  alerts_failed_at?: number | null
}

export const serverReady = (tool: Tool) =>
  !!tool.enabled &&
  tool.risk !== "unreviewed" &&
  tool.upstream_status === "active" &&
  tool.approved_fingerprint === tool.fingerprint
export const drifted = (tool: Tool) => !!tool.approved_fingerprint && tool.approved_fingerprint !== tool.fingerprint
export const usable = (connection: Connection) => ["active", "connected"].includes(connection.status)
