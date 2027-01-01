import type { Grant, Server, Tool } from "./types"

/** Command, arguments and variables as the edit form reads them. The password prompt and the reset follow this. */
export const launchChanged =
  ({ launch }: Server) =>
  (values: Record<string, unknown>) =>
    !!launch && (values.command !== launch.command || values.args !== launch.args.join("\n") || values.env !== launch.env.join("\n"))

const lines = (value: unknown) =>
  String(value ?? "")
    .split(/[\n,]/)
    .map((item) => item.trim())
    .filter(Boolean)

/**
 * What saving an edit does, as the gateway decides it (`rebound` and `allowedChanged` in src/gateway/index.ts).
 * A new URL, account or command pauses the server, and without an explicit write policy it goes back to approve.
 * A new private address pauses it and keeps the write policy.
 */
export function editEffect(server: Server, values: Record<string, unknown>) {
  const url = !server.launch && "url" in values && String(values.url) !== server.url
  const account = !server.launch && "connection_id" in values && (String(values.connection_id ?? "") || null) !== (server.connection_id ?? null)
  const command = launchChanged(server)(values)
  const allowed = !server.launch && "allowed_private_ips" in values && JSON.stringify(lines(values.allowed_private_ips)) !== JSON.stringify(server.allowed_private_ips)
  const rebound = url || account || command
  return { pauses: rebound || allowed, resetsWrites: rebound && server.write_policy === "allow" }
}

/** How many of the tools have a grant that still matches them (same action class and account), as the grant writes it. */
export function grantCoverage(tools: Tool[], grants: Grant[]) {
  const held = new Set(grants.map((grant) => `${grant.tool_id}|${grant.connection_id ?? ""}|${grant.action_class}`))
  const granted = tools.filter((tool) => held.has(`${tool.id}|${tool.connection_id ?? ""}|${tool.risk}`)).length
  return { granted, total: tools.length }
}
