/**
 * Reads and writes the JSON form of an MCP server. Pure: no React and no network, so the tests run in Node.
 * The dashboard only sends the result through the existing API; nothing here stores or logs a value.
 */

export type Transport = "stdio" | "streamable_http"

/** What the dashboard form reads: `args` and `env` are one entry per line, as the Form's lines fields hold them. */
export interface ServerSpec {
  name?: string
  transport: Transport
  command?: string
  args?: string[]
  /** NAME=value, or a bare NAME to keep the saved value of a variable. */
  env?: string[]
  url?: string
}

/** The Form's own values for the server fields. */
export interface Draft {
  name: string
  transport: Transport
  command: string
  /** One argument per line. */
  args: string
  /** One NAME=value per line; a bare NAME keeps the saved value. */
  env: string
  url: string
}

export type ParsedServer = { ok: true; spec: ServerSpec; ignored: string[]; removed: string[] } | { ok: false; error: string }

/** Shown in place of a saved variable's value. The API keeps the stored value for it; it is never a real value. Keep equal to `savedValue` in src/gateway/stdio.ts. */
export const savedPlaceholder = "<saved value>"

const envName = /^[A-Za-z_][A-Za-z0-9_]*$/
const secretReference = /\$\{\s*secret\s*:/i
const credentialName = /(token|secret|passw|pwd|key|auth|credential)/i
const opaqueWord = /^[A-Za-z0-9_+-]{32,}$/
const userinfo = /^[a-z][a-z0-9+.-]*:\/\/[^/@\s]+@/i
const bearer = /\b(?:Bearer|Basic|Token)\s+\S+/i
const lineBreak = /[\r\n]/

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)
const fail = (error: string): ParsedServer => ({ ok: false, error })

export interface ParseOptions {
  /** The Name field. Used when the JSON is one server without a name. */
  name?: string
  /** Variables the saved server already has. Only these may keep their value through the placeholder. */
  stored?: string[]
  /** An edit of a command server: its URL cannot be set here. */
  expect?: "stdio"
}

/** Parses one server from pasted text. Every problem is reported with a message; the text itself is never echoed back. */
export function parseServerJson(text: string, options: ParseOptions = {}): ParsedServer {
  // Checked on the raw text, so a reference in any field, even an ignored one, is refused.
  if (secretReference.test(text)) return fail("Secret references such as ${secret:NAME} are not supported yet. Write the value in Environment variables, or add the token under Accounts.")
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    return fail("The JSON is not valid. Check quotes, commas and braces. Your text is kept.")
  }
  if (!isObject(data)) return fail('Paste a JSON object, such as {"mcpServers": {...}}.')

  const wrappers = ["mcpServers", "servers"].filter((key) => key in data)
  if (wrappers.length > 1) return fail("Use either mcpServers or servers, not both.")
  const ignored: string[] = []
  let entries: [string | undefined, unknown][]
  if (wrappers.length === 1) {
    const map = data[wrappers[0]!]
    if (!isObject(map)) return fail(`${wrappers[0]} must be an object that maps server names to their settings.`)
    entries = Object.entries(map)
    ignored.push(...Object.keys(data).filter((key) => key !== wrappers[0]))
  } else if ("command" in data || "url" in data) {
    entries = [[undefined, data]]
  } else {
    entries = Object.entries(data)
    if (entries.some(([, value]) => !isObject(value)))
      return fail('Paste one server: {"mcpServers": {...}}, a name with its settings, or the settings alone.')
  }
  if (!entries.length) return fail("No server found in the JSON.")
  if (entries.length > 1) return fail(`This paste has ${entries.length} servers. Paste one at a time.`)

  const [key, raw] = entries[0]!
  const name = key?.trim() || options.name?.trim() || ""
  if (!name) return fail("Name the server in the Name field, or use its name as the key in the JSON.")
  if (name.length > 120) return fail("Server names can be at most 120 characters.")
  if (!isObject(raw)) return fail("The server settings must be an object.")
  if ("headers" in raw) return fail("Headers are not supported. Add the token under Accounts instead.")
  if ("command" in raw && "url" in raw) return fail("Use either command or url, not both.")
  if (!("command" in raw) && !("url" in raw)) return fail("Set command for a server that runs a command, or url for a server at a URL.")
  const stdio = "command" in raw
  if (options.expect === "stdio" && !stdio) return fail("This server runs a command. Its URL cannot be set here.")
  ignored.push(...Object.keys(raw).filter((field) => !(stdio ? ["command", "args", "env"] : ["url"]).includes(field)))
  const unignored = [...new Set(ignored)]

  if (!stdio) {
    if (typeof raw.url !== "string" || !raw.url.trim()) return fail(typeof raw.url === "string" ? "The url is empty." : "url must be text, such as https://example.com/mcp.")
    try {
      void new URL(raw.url.trim())
    } catch {
      return fail("The url is not a valid URL.")
    }
    return { ok: true, spec: { name, transport: "streamable_http", url: raw.url.trim() }, ignored: unignored, removed: [] }
  }

  if (typeof raw.command !== "string") return fail("command must be text, such as npx.")
  if (!raw.command.trim()) return fail("The command is empty.")
  const args: string[] = []
  if (raw.args !== undefined) {
    if (!Array.isArray(raw.args)) return fail("args must be a list of text values.")
    for (const [index, arg] of raw.args.entries()) {
      const position = index + 1
      if (typeof arg !== "string") return fail(`Argument ${position} must be text.`)
      if (!arg.trim()) return fail(`Argument ${position} is empty.`)
      if (lineBreak.test(arg)) return fail(`Argument ${position} cannot contain a line break.`)
      args.push(arg)
    }
  }
  if (raw.command === savedPlaceholder || args.includes(savedPlaceholder)) return fail("A command or argument cannot be the saved-value placeholder.")
  const stored = options.stored ?? []
  const env: string[] = []
  if (raw.env !== undefined) {
    if (!isObject(raw.env)) return fail("env must be an object of NAME and value pairs.")
    for (const [variable, value] of Object.entries(raw.env)) {
      if (!envName.test(variable))
        return fail(`Environment variable name "${variable}" is not valid. Use letters, digits and underscores, and do not start with a digit.`)
      if (typeof value !== "string") return fail(`The value of ${variable} must be text.`)
      if (value === savedPlaceholder) {
        if (!stored.includes(variable)) return fail(`Write a value for ${variable}. There is no saved value to keep.`)
        env.push(variable)
        continue
      }
      if (!value) return fail(`Write a value for ${variable}. To keep its saved value, leave it as "${savedPlaceholder}".`)
      if (lineBreak.test(value)) return fail(`The value of ${variable} cannot contain a line break.`)
      env.push(`${variable}=${value}`)
    }
  }
  const named = Object.keys(raw.env && isObject(raw.env) ? raw.env : {})
  const removed = stored.filter((variable) => !named.includes(variable))
  return { ok: true, spec: { name, transport: "stdio", command: raw.command.trim(), args, env }, ignored: unignored, removed }
}

/** The Form's values that a parsed server sets: only the fields of its own transport, so the other transport's input stays. */
export function draftOf(spec: ServerSpec): Partial<Pick<Draft, "transport" | "command" | "args" | "env" | "url">> {
  if (spec.transport === "stdio") return { transport: "stdio", command: spec.command ?? "", args: (spec.args ?? []).join("\n"), env: (spec.env ?? []).join("\n") }
  return { transport: "streamable_http", url: spec.url ?? "" }
}

/** The JSON for the Form's values. Saved variables are written with the placeholder, never with a value. */
export function draftToJson(draft: Draft): string {
  const lines = (text: string) => text.split("\n").filter((line) => line.trim())
  let body: Record<string, unknown>
  if (draft.transport === "stdio") {
    const env: Record<string, string> = {}
    for (const line of lines(draft.env)) {
      const split = line.indexOf("=")
      if (split < 0) env[line.trim()] = savedPlaceholder
      else env[line.slice(0, split).trim()] = line.slice(split + 1)
    }
    const args = lines(draft.args)
    body = { command: draft.command.trim(), ...(args.length ? { args } : {}), ...(Object.keys(env).length ? { env } : {}) }
  } else {
    body = { url: draft.url.trim() }
  }
  const name = draft.name.trim()
  return JSON.stringify(name ? { mcpServers: { [name]: body } } : body, null, 2)
}

/** Positions (from 1) of arguments that look like credentials. Same rules as `secretArgs` in the gateway. */
export function credentialArgs(args: string[]): number[] {
  return args.flatMap((arg, index) => {
    const split = arg.indexOf("=")
    const flagged =
      (split >= 0 && credentialName.test(arg.slice(0, split))) ||
      (arg.startsWith("-") && !arg.includes("=") && credentialName.test(arg) && index + 1 < args.length) ||
      opaqueWord.test(arg) ||
      userinfo.test(arg) ||
      bearer.test(arg)
    return flagged ? [index + 1] : []
  })
}
