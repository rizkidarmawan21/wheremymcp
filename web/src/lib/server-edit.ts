import { plural } from "./format"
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
 * A new private address pauses it and keeps the write policy. Either pause also turns off Confirm deletes in chat.
 */
export function editEffect(server: Server, values: Record<string, unknown>) {
  const url = !server.launch && "url" in values && String(values.url) !== server.url
  const account = !server.launch && "connection_id" in values && (String(values.connection_id ?? "") || null) !== (server.connection_id ?? null)
  const command = launchChanged(server)(values)
  const allowed = !server.launch && "allowed_private_ips" in values && JSON.stringify(lines(values.allowed_private_ips)) !== JSON.stringify(server.allowed_private_ips)
  const rebound = url || account || command
  const pauses = rebound || allowed
  return { pauses, rebound, resetsWrites: rebound && server.write_policy !== "approve", clearsChat: pauses && server.chat_confirm }
}

/**
 * Whether the save sends write_policy. A save that moves the server always sends it, so a reset is explicit. Otherwise
 * it is sent only when the owner changed the switch from the value the form opened with, so a stale form cannot
 * restore "allow" that someone else removed.
 */
export const sendsWritePolicy = (server: Server, policy: Server["write_policy"], moved: boolean) => moved || policy !== server.write_policy

/** How many tools have a grant that still matches them (same action class and account), as the grant writes it. */
export function grantCoverage(tools: Tool[], grants: Grant[]) {
  const held = new Set(grants.map((grant) => `${grant.tool_id}|${grant.connection_id ?? ""}|${grant.action_class}`))
  const granted = tools.filter((tool) => held.has(`${tool.id}|${tool.connection_id ?? ""}|${tool.risk}`)).length
  return { granted, total: tools.length }
}

/** What the enable dialog read about the Default profile: no profile, a failed read, or the counts of the selected servers. */
export type AccessRead = { kind: "none" } | { kind: "failed" } | { kind: "read"; granted: number; total: number; empty: number }

/**
 * Whether the enable dialog offers the Default-access switch, and its hint. The switch always starts off: only the
 * owner's click grants access. Turning it on also grants the tools that this read adds or reclassifies.
 */
export function accessPlan(read: AccessRead): { show: boolean; hint: string } {
  if (read.kind === "none") return { show: false, hint: "" }
  const adds = "Turning this on also gives the Default profile the tools this read adds or reclassifies."
  if (read.kind === "failed") return { show: true, hint: `Could not read the Default profile's access. ${adds}` }
  const { granted, total, empty } = read
  const sentences: string[] = []
  if (total === 0) sentences.push("No tools are listed yet.", adds)
  else if (granted === total) sentences.push(`The Default profile already has access to the ${plural(total, "tool")} listed now.`, "While this is off, tools that keep their read, write or delete class stay accessible.", adds)
  else if (granted === 0) sentences.push("The Default profile has no access to these tools yet.", adds)
  else sentences.push(`The Default profile has access to ${granted} of ${plural(total, "tool")} listed now.`, "While this is off, tools that keep their read, write or delete class stay accessible.", adds)
  // A server without tools is named on its own sentence: its tools are not covered by the listed ones.
  if (total > 0 && empty > 0) sentences.push(`${empty} selected ${empty === 1 ? "server has" : "servers have"} no tools listed yet.`)
  return { show: true, hint: sentences.join(" ") }
}
