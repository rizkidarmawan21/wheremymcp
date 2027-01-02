import { useEffect, useRef, useState } from "react"
import { MoreHorizontalIcon, PlusIcon, ServerIcon } from "lucide-react"
import { toast } from "sonner"

import { attempt, useDialogs } from "@/components/dialogs"
import { Form, initialValues, useOwnerFields, type FieldSpec } from "@/components/form"
import { EmptyState, Load, PageHeader, ReloadButton, Status, showHidden, type Tone } from "@/components/page"
import { Button } from "@/components/ui/button"
import { ChatConfirmClients } from "@/components/chat-confirm"
import { Checkbox } from "@/components/ui/checkbox"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { FieldError } from "@/components/ui/field"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { ApiError, useQuery, v1 } from "@/lib/api"
import { plural } from "@/lib/format"
import { draftOf, draftToJson, credentialArgs, parseServerJson, savedPlaceholder, type Draft } from "@/lib/server-json"
import { accessPlan, editEffect, grantCoverage, launchChanged, sendsWritePolicy, type AccessRead } from "@/lib/server-edit"
import { serverAddress, serverReady, usable, type Connection, type Grant, type Profile, type Server, type Tool } from "@/lib/types"

const states: Record<string, [Tone, string]> = {
  active: ["good", "Active"],
  // Paused by a new server, an edit or an error refresh: its tools must be enabled again before they run.
  pending_review: ["warn", "Paused, enable its tools"],
  registered: ["warn", "Paused, enable its tools"],
  error: ["bad", "Error"],
  disabled: ["neutral", "Disabled"],
}
export const ServerStatus = ({ status }: { status: string }) => {
  const [tone, label] = states[status] ?? ["neutral", status]
  // Below sm the words wrap, so a long status does not push the row's Actions button off the screen.
  return <Status tone={tone} className="h-auto max-w-full py-0.5 whitespace-normal text-left sm:h-5.5 sm:py-0 sm:whitespace-nowrap [&>svg]:shrink-0">{label}</Status>
}

const writesField: FieldSpec = {
  name: "write_policy",
  label: "Write policy",
  type: "select",
  value: "approve",
  options: [
    { value: "approve", label: "Ask for writes and deletes" },
    { value: "deletes_only", label: "Ask for deletes only" },
    { value: "allow", label: "Run everything" },
  ],
  hint: (values) => (
    <>
      A write can also destroy: stop, redeploy or overwrite. Check each tool's class under Tools. Run everything also runs deletes at once, without the Approvals page or a chat dialog.
      {values.write_policy === "deletes_only" && " Under deletes only, a write asks until you review it under Edit."}
    </>
  ),
}

const chatField: FieldSpec = {
  name: "chat_confirm",
  label: "Confirm deletes in chat",
  type: "switch",
  value: false,
  // Off when the server runs its tools directly: a delete then does not wait for anyone.
  when: (values) => (values.write_policy ?? "approve") === "approve",
  hint: "Delete calls ask in the agent's own dialog. The gateway cannot check that a person answered: any token you issued or accepted can confirm without you, by raw HTTP or an Elicitation hook. Cancel, no answer, clients without a dialog and other tokens wait on the Approvals page.",
}

// The policy is sent only when the owner changed it, so a stale dialog cannot restore a looser one.
async function enableTools(server: Server, write_policy?: Server["write_policy"]) {
  const run = () => v1<{ approved: number }>(`upstreams/${server.id}/auto-approve-tools`, "POST", { trust_server: true, ...(write_policy ? { write_policy } : {}) })
  try {
    return await run()
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 429) throw error
    await new Promise((resolve) => setTimeout(resolve, error.retryAfterMs))
    return run()
  }
}

/** Why a server needs review, in the owner's words. */
const reviewReason = (server: Pick<Server, "grant_reason">) => (server.grant_reason === "import" ? "imported" : "changed by management")

/** Adds every enabled tool of the given servers to the default profile and keeps its other access. Returns a note for each server held back. */
async function grantToDefault(serverIds: string[]): Promise<string[]> {
  const [{ profiles }, { tools }, { upstreams }] = await Promise.all([
    v1<{ profiles: Profile[] }>("profiles"),
    v1<{ tools: Tool[] }>("tools"),
    v1<{ upstreams: Server[] }>("upstreams"),
  ])
  const profile = profiles.find((item) => item.is_default)
  if (!profile) return []
  // A server that needs review gets no new grant here until the owner confirms it under Profiles. Its other servers still do.
  const held = upstreams.filter((server) => server.grant_required && serverIds.includes(server.id))
  const notes = held.map((server) => `${server.name}: ${reviewReason(server)}. Confirm it under Profiles to grant its tools.`)
  const open = serverIds.filter((id) => !held.some((server) => server.id === id))
  if (!open.length) return notes
  const { grants } = await v1<{ grants: Grant[] }>(`profiles/${profile.id}`)
  const byId = new Map(tools.map((tool) => [tool.id, tool]))
  const next = new Map<string, Grant>()
  for (const grant of grants) {
    const tool = byId.get(grant.tool_id)
    // Grants that no longer match their tool are inert, and the API refuses to store them again.
    if (tool && tool.risk === grant.action_class && tool.connection_id === grant.connection_id)
      next.set(tool.id, { tool_id: tool.id, connection_id: tool.connection_id, action_class: grant.action_class })
  }
  for (const tool of tools)
    if (open.includes(tool.upstream_id) && serverReady(tool))
      next.set(tool.id, { tool_id: tool.id, connection_id: tool.connection_id, action_class: tool.risk as Grant["action_class"] })
  await v1(`profiles/${profile.id}/grants`, "PUT", { grants: [...next.values()] })
  return notes
}

/** What the Default profile can already reach among these servers' tools. A server without tools counts as empty. */
async function defaultAccess(servers: Server[]): Promise<AccessRead> {
  const [{ profiles }, { tools }] = await Promise.all([v1<{ profiles: Profile[] }>("profiles"), v1<{ tools: Tool[] }>("tools")])
  const profile = profiles.find((item) => item.is_default)
  if (!profile) return { kind: "none" }
  const ids = servers.map((server) => server.id)
  const listed = tools.filter((tool) => ids.includes(tool.upstream_id))
  const empty = ids.filter((id) => !listed.some((tool) => tool.upstream_id === id)).length
  const { grants } = await v1<{ grants: Grant[] }>(`profiles/${profile.id}`)
  return { kind: "read", ...grantCoverage(listed, grants), empty }
}

/** Reads NAME=value lines. While editing, a line with only a name keeps the stored value. */
function parseEnv(lines: string[], stored: string[] = []) {
  return Object.fromEntries(
    lines.map((line) => {
      const split = line.indexOf("=")
      const name = (split < 0 ? line : line.slice(0, split)).trim()
      if (split >= 0) return [name, line.slice(split + 1)]
      if (stored.includes(name)) return [name, null]
      throw new Error(`Write the environment variable ${name} as ${name}=value.`)
    })
  )
}
const isCommand = (values: Record<string, unknown>) => values.transport === "stdio"

/** The server fields that the JSON replaces. Account, timeout, trust and the owner fields stay in both modes. */
const serverFields = ["transport", "command", "args", "env", "url"]
const jsonFields = (fields: FieldSpec[]): FieldSpec[] => {
  const name = fields.find((field) => field.name === "name")
  return [
    ...(name ? [{ ...name, required: false, hint: "Used only when the JSON has no name for the server." }] : []),
    { name: "config", label: "Server JSON", type: "code", required: true, placeholder: '{\n  "mcpServers": {\n    "name": { "command": "npx", "args": ["-y", "package"] }\n  }\n}' },
    ...fields.filter((field) => field.name !== "name" && !serverFields.includes(field.name)),
  ]
}

/**
 * The Form and JSON views of one server. Both keep their input when the mode changes; a JSON submit is read into the
 * same data the Form submits, so the existing handlers do the rest.
 */
/** The write tools of a server that run without asking under "Ask for deletes only". Each can be marked as a delete. */
function WriteTools({ server, marksOnSave, onListed }: { server: Server; marksOnSave: boolean; onListed: (tools: { id: string; fingerprint: string }[]) => void }) {
  // Its own read of the tools: the list after a mark must not be the one the dialog opened with.
  const query = useQuery(async () => (await v1<{ tools: Tool[] }>("tools?include_metadata=true")).tools)
  const writes = (query.data ?? []).filter((tool) => tool.upstream_id === server.id && tool.risk === "write" && !!tool.enabled)
  // The save marks only these tools, each at the fingerprint shown here: a tool that changed since is not marked.
  useEffect(() => {
    onListed(writes.map((tool) => ({ id: tool.id, fingerprint: tool.fingerprint })))
  }, [query.data])
  // The fingerprint sent is the one shown, so a tool that changed since is refused, not marked.
  const mark = (tool: Tool, risk: "write" | "delete") => attempt(async () => {
    await v1(`tools/${tool.id}/approve`, "POST", { risk, enabled: true, fingerprint: tool.fingerprint })
    await query.reload()
  })
  if (query.loading && !query.data) return <p className="text-sm text-muted-foreground">Loading tools.</p>
  if (!writes.length) return <p className="text-sm text-muted-foreground">No write tool is enabled on this server.</p>
  return (
    <div className="grid gap-2">
      <p className="text-sm font-medium">Write tools</p>
      <p className="text-sm text-muted-foreground">A reviewed write runs at once. A write that is not reviewed asks on the Approvals page. Mark a tool as delete if it can destroy something: its deletes always ask.</p>
      {marksOnSave && <p className="text-sm text-warning">Saving marks all of these write tools as reviewed. They run at once after saving.</p>}
      <ul className="grid gap-2">
        {writes.map((tool) => (
          <li key={tool.id} className="flex flex-col gap-2 rounded-md border p-3">
            <span className="min-w-0 break-all font-mono text-sm">{tool.name}</span>
            <span className="text-sm text-muted-foreground">{tool.reviewed ? "Runs at once" : marksOnSave ? "Runs after saving" : "Asks"}</span>
            <div className="flex flex-wrap gap-2">
              {!tool.reviewed && (
                <Button type="button" variant="outline" size="sm" onClick={() => mark(tool, "write")}>
                  Mark reviewed
                </Button>
              )}
              <Button type="button" variant="outline" size="sm" onClick={() => mark(tool, "delete")}>
                Mark as delete
              </Button>
            </div>
          </li>
        ))}
      </ul>
    </div>
  )
}

function ServerForm({ fields, submit, server, onSubmit }: { fields: FieldSpec[]; submit: string; server?: Server; onSubmit: (data: any) => Promise<unknown> }) {
  const [mode, setMode] = useState<"form" | "json">("form")
  const [values, setValues] = useState<Record<string, unknown>>(() => initialValues([...fields, ...jsonFields(fields)]))
  const [notice, setNotice] = useState("")
  // `generated` is the JSON the Form last wrote; `unapplied` says the JSON in the editor is not valid and not applied.
  const [generated, setGenerated] = useState("")
  const [unapplied, setUnapplied] = useState(false)
  const stored = server?.launch?.env ?? []
  const expect = server ? "stdio" : undefined
  const parsed = mode === "json" ? parseServerJson(String(values.config ?? ""), { name: String(values.name ?? ""), stored, expect }) : undefined
  // While the JSON is valid, its values drive the fields that depend on the server, such as the owner password.
  const shownValues = mode === "json" && parsed?.ok ? { ...values, ...draftOf(parsed.spec) } : values
  const stdio = !!expect || shownValues.transport === "stdio"
  const args: string[] = mode === "json" ? (parsed?.ok ? parsed.spec.args ?? [] : []) : String(values.args ?? "").split("\n").filter((line) => line.trim())
  // A save that resets write approval shows the switch off until the owner switches it on in this edit. So the switch
  // never looks on while the save will end it off, and a revert of the URL, account or command shows it on again.
  const effect = server && editEffect(server, shownValues)
  const resets = !!effect?.resetsWrites
  const [touched, setTouched] = useState(false)
  // A reset starts a new choice: an earlier switch of this dialog does not carry to the new URL, account or command.
  useEffect(() => {
    if (resets) setTouched(false)
  }, [resets])
  // A save that pauses the server turns Confirm deletes in chat off (in src/gateway/index.ts), so its switch is locked off.
  const locksChat = !!effect?.pauses
  const formValues = {
    ...shownValues,
    ...(resets && !touched ? { write_policy: "approve" } : {}),
    ...(locksChat ? { chat_confirm: false } : {}),
  }
  const formFields = locksChat ? fields.map((field) => (field.name === "chat_confirm" ? { ...field, disabled: true } : field)) : fields
  const notes = [
    ...(mode === "json" && parsed?.ok && parsed.ignored.length ? [`Ignored: ${parsed.ignored.join(", ")}. They are not sent.`] : []),
    ...(mode === "json" && parsed?.ok && parsed.removed.length ? [`Saved variables left out are removed: ${parsed.removed.join(", ")}.`] : []),
    ...(stdio && credentialArgs(args).length ? [`Argument ${credentialArgs(args).join(", ")} looks like a credential. Put it in Environment variables instead, so it stays out of the command line.`] : []),
    // A disabled server stays disabled through a save: only its owner enables it again.
    ...(effect?.pauses && server?.status !== "disabled" ? ["Saving pauses this server. Enable its tools again after saving."] : []),
    ...(resets
      ? [
          formValues.write_policy && formValues.write_policy !== "approve"
            ? "After you enable its tools again, the write policy you chose applies."
            : 'This edit resets the write policy to "Ask for writes and deletes". After you enable its tools again, they need approval.',
        ]
      : []),
    ...(effect?.clearsChat
      ? [
          formValues.write_policy && formValues.write_policy !== "approve"
            ? "This edit also turns off Confirm deletes in chat. Turn it on again after saving."
            : "This edit also turns off Confirm deletes in chat, so deletes wait on the Approvals page. Turn it on again after saving.",
        ]
      : []),
    ...(effect?.pauses && !server?.chat_confirm && (formValues.write_policy ?? "approve") === "approve" ? ["Confirm deletes in chat stays off in this edit. Turn it on again after saving."] : []),
  ]
  const configHint = server ? `Saved variables show as ${savedPlaceholder}. Leave that text in place to keep the saved value.` : "One server. Its settings are read from here when you submit."
  const shownFields = mode === "json" ? jsonFields(formFields).map((field) => (field.name === "config" ? { ...field, hint: configHint } : field)) : formFields

  // Switching never refuses or wipes input. An unchanged generated JSON switches without parsing. A JSON that is
  // not valid switches too, and keeps its text: it is shown again on the next switch to JSON, and the Form keeps its values.
  const switchTo = (next: "form" | "json") => {
    if (next === mode) return
    setNotice("")
    if (next === "json") {
      if (!unapplied) {
        const draft: Draft = {
          name: String(values.name ?? ""),
          transport: expect || values.transport === "stdio" ? "stdio" : "streamable_http",
          command: String(values.command ?? ""),
          args: String(values.args ?? ""),
          env: String(values.env ?? ""),
          url: String(values.url ?? ""),
        }
        const text = draftToJson(draft)
        setGenerated(text)
        setValues((previous) => ({ ...previous, config: text }))
      }
      setMode("json")
      return
    }
    const text = String(values.config ?? "")
    setMode("form")
    if (!text.trim() || text === generated) return setUnapplied(false)
    const result = parseServerJson(text, { name: String(values.name ?? ""), stored, expect })
    if (!result.ok) {
      setUnapplied(true)
      return setNotice(`${result.error} The Form keeps its values until the JSON is valid.`)
    }
    setUnapplied(false)
    setValues((previous) => ({ ...previous, ...draftOf(result.spec), ...(result.spec.name ? { name: result.spec.name } : {}) }))
  }

  // The tools listed in the write tools of this form, as the owner saw them when the save was made.
  const listed = useRef<{ id: string; fingerprint: string }[]>([])
  async function submitForm(data: Record<string, unknown>) {
    if (mode === "form") return onSubmit(server && data.write_policy === "deletes_only" ? { ...data, reviewed_tools: listed.current } : data)
    const { config, ...rest } = data
    if (!String(config ?? "").trim()) throw new Error("Paste the server JSON first.")
    const result = parseServerJson(String(config), { name: String(rest.name ?? ""), stored, expect })
    if (!result.ok) throw new Error(result.error)
    const { spec } = result
    return onSubmit({ ...rest, name: spec.name, ...(spec.transport === "stdio" ? { command: spec.command, args: spec.args, env: spec.env } : { url: spec.url }) })
  }

  return (
    <div className="space-y-4">
      {!server || server.launch ? (
        <ToggleGroup type="single" variant="outline" spacing={0} value={mode} onValueChange={(value) => value && switchTo(value as "form" | "json")} aria-label="Input format">
          <ToggleGroupItem value="form" className="px-3">
            Form
          </ToggleGroupItem>
          <ToggleGroupItem value="json" className="px-3">
            JSON
          </ToggleGroupItem>
        </ToggleGroup>
      ) : null}
      {notice && <FieldError>{notice}</FieldError>}
      {notes.map((note) => (
        <p key={note} role="status" className="text-sm text-muted-foreground">
          {note}
        </p>
      ))}
      <Form
        submit={submit}
        fields={shownFields}
        values={formValues}
        onChange={(name, value) => {
          if (name === "write_policy") setTouched(true)
          setValues((previous) => ({ ...previous, [name]: value }))
        }}
        onSubmit={submitForm}
      >
        {(values) =>
          server && values.write_policy === "deletes_only" ? (
            <WriteTools server={server} marksOnSave={server.write_policy !== "deletes_only" && !editEffect(server, values).rebound} onListed={(tools) => (listed.current = tools)} />
          ) : server && values.chat_confirm && (values.write_policy ?? "approve") === "approve" ? (
            <ChatConfirmClients server={server} />
          ) : null
        }
      </Form>
    </div>
  )
}

/** The enable dialog. It opens at once and reads the Default profile's access inside it, before the switch is shown. */
function EnableTools({ servers, onSubmit }: { servers: Server[]; onSubmit: (values: any) => Promise<unknown> }) {
  // The policy the dialog starts from. Submitting it unchanged sends no policy: with servers on different policies that is "keep".
  const same = servers.every((server) => server.write_policy === servers[0]!.write_policy)
  const initial = same ? servers[0]!.write_policy : "keep"
  const [read, setRead] = useState<AccessRead | undefined>()
  useEffect(() => {
    let live = true
    defaultAccess(servers).then(
      (value) => {
        if (live) setRead(value)
      },
      () => {
        if (live) setRead({ kind: "failed" })
      }
    )
    return () => {
      live = false
    }
  }, [servers])
  if (!read) return <p role="status" className="text-sm text-muted-foreground">Reading the Default profile's access.</p>
  const plan = accessPlan(read)
  return (
    <Form
      submit="Enable tools"
      fields={[
        { name: "trust", label: servers.length === 1 ? "I trust this server" : "I trust these servers", type: "checkbox", required: true, hint: "Their own descriptions decide which tools read, write or delete." },
        { ...writesField, value: initial, options: same ? writesField.options : [{ value: "keep", label: "Keep each server's policy" }, ...writesField.options!] },
        ...(plan.show ? ([{ name: "grant", label: "Give the Default profile access", type: "switch", value: false, hint: plan.hint }] satisfies FieldSpec[]) : []),
      ]}
      onSubmit={({ write_policy, ...values }) => onSubmit({ ...values, write_policy: write_policy === initial || write_policy === "keep" ? undefined : write_policy })}
    />
  )
}

export function ServersPage() {
  const { open, close, confirm } = useDialogs()
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const query = useQuery(async () => {
    const [servers, connections, tools] = await Promise.all([
      v1<{ upstreams: Server[] }>("upstreams"),
      v1<{ connections: Connection[] }>("connections"),
      v1<{ tools: Tool[] }>("tools"),
    ])
    return { servers: servers.upstreams, connections: connections.connections, tools: tools.tools }
  })
  const ownerFields = useOwnerFields()

  const fields = (server?: Server): FieldSpec[] => {
    const native = server?.url.startsWith("native://")
    const accounts = query.data?.connections.filter((item) => usable(item) || item.id === server?.connection_id) ?? []
    const remote = server ? undefined : (values: Record<string, unknown>) => !isCommand(values)
    const local = server ? undefined : isCommand
    return [
      { name: "name", label: "Name", required: true, value: server?.name, maxLength: 120, placeholder: "GitHub", hint: server ? "Existing tool names keep their current prefix." : "Agents see it in tool names, such as github__create_issue." },
      ...(server
        ? []
        : ([
            {
              name: "transport",
              label: "How the gateway reaches it",
              type: "select",
              options: [
                { value: "streamable_http", label: "At a URL" },
                { value: "stdio", label: "By running a command (stdio)" },
              ],
            },
          ] satisfies FieldSpec[])),
      ...(!server || server.launch
        ? ([
            { name: "command", label: "Command", required: true, value: server?.launch?.command, placeholder: "npx", when: local, hint: "It runs on the gateway's machine with the gateway's rights. Only add commands you trust." },
            { name: "args", label: "Arguments", type: "lines", value: server?.launch?.args, placeholder: "-y\npackage-name", when: local, hint: "One per line, without quotes." },
            {
              name: "env",
              label: "Environment variables",
              type: "lines",
              value: server?.launch?.env,
              placeholder: "API_TOKEN=your token",
              when: local,
              hint: server ? "A name on its own keeps its stored value. Write NAME=value to replace it." : "One NAME=value per line. Values are encrypted and never shown again.",
            },
            ...ownerFields.map((field) => ({ ...field, when: server ? launchChanged(server) : local })),
          ] satisfies FieldSpec[])
        : []),
      ...(native || server?.launch
        ? []
        : ([
            { name: "url", label: "MCP URL", type: "url", required: true, value: server?.url, placeholder: "https://example.com/mcp", when: remote },
            {
              name: "connection_id",
              label: "Account",
              type: "select",
              value: server?.connection_id ?? "",
              options: [{ value: "", label: "No account needed" }, ...accounts.map((item) => ({ value: item.id, label: `${item.alias} (${item.provider})` }))],
              hint: "Add tokens and OAuth logins under Accounts first.",
              when: remote,
            },
            {
              name: "allowed_private_ips",
              label: "Private IP addresses to allow",
              type: "list",
              value: server?.allowed_private_ips,
              placeholder: "127.0.0.1",
              hint: "Only for a server on your own machine or network. One exact address per line.",
              when: remote,
            },
          ] satisfies FieldSpec[])),
      { name: "timeout_ms", label: "Timeout (milliseconds)", type: "number", required: true, min: 100, max: 60000, value: server?.timeout_ms ?? 15000 },
    ]
  }

  const add = () =>
    open({
      title: "Add MCP server",
      body: (
        <ServerForm
          submit="Add server"
          fields={[
            ...fields(),
            { name: "trust", label: "I trust this server: enable its tools now", type: "switch", value: true, hint: "Its own descriptions decide which tools read, write or delete." },
            { ...writesField, when: (values) => !!values.trust },
            { name: "grant", label: "Give the Default profile access", type: "switch", value: true, when: (values) => !!values.trust },
          ]}
          onSubmit={async ({ trust, write_policy, grant, ...data }) => {
            if (data.env) data.env = parseEnv(data.env)
            const { upstream } = await v1<{ upstream: Server }>("upstreams", "POST", data)
            close()
            if (trust)
              await attempt(async () => {
                const { approved } = await enableTools(upstream, write_policy)
                const notes = grant ? await grantToDefault([upstream.id]) : []
                if (notes.length) toast.warning(notes.join(" "))
                toast.success(`${upstream.name} added with ${plural(approved, "tool")}.`)
              })
            else toast.success(`${upstream.name} added. Enable its tools when you are ready.`)
            await query.reload()
          }}
        />
      ),
    })

  const enable = (servers: Server[]) =>
    open({
      title: servers.length === 1 ? `Enable tools of ${servers[0]!.name}` : `Enable tools of ${servers.length} servers`,
      description: "This reads the current tool list and enables every tool in it. Tools that change later are paused until you enable them again.",
      body: (
        <EnableTools
          servers={servers}
          onSubmit={async ({ trust, write_policy, grant }) => {
            if (!trust) throw new Error("Confirm that you trust the server first.")
            const failed: string[] = []
            const done: string[] = []
            let total = 0
            const queue = [...servers]
            await Promise.all(
              Array.from({ length: Math.min(4, queue.length) }, async () => {
                for (let server = queue.shift(); server; server = queue.shift())
                  try {
                    const { approved } = await enableTools(server, write_policy)
                    total += approved
                    done.push(server.id)
                  } catch (error) {
                    failed.push(`${server.name}: ${(error as Error).message}`)
                  }
              })
            )
            // One server that needs review is reported by name; the others are still granted and the list reloads.
            let held: string[] = []
            try {
              if (grant && done.length) held = await grantToDefault(done)
            } finally {
              setSelected(new Set())
              await query.reload()
            }
            const notes = [...failed, ...held]
            if (notes.length) throw new Error(`${plural(total, "tool")} enabled. ${notes.join(" ")}`)
            close()
            toast.success(`${plural(total, "tool")} enabled.`)
          }}
        />
      ),
    })

  const edit = (server: Server) =>
    open({
      title: `Edit ${server.name}`,
      description:
        server.status === "disabled"
          ? "The server stays disabled after saving. The changes listed below still apply."
          : server.launch
            ? "A new command, argument or variable needs your password and pauses the server until you enable its tools again."
            : "A new URL, account or private address pauses the server until you enable its tools again.",
      body: (
        <ServerForm
          submit="Save changes"
          server={server}
          fields={[...fields(server), { ...writesField, value: server.write_policy }, { ...chatField, value: server.chat_confirm }]}
          onSubmit={async ({ write_policy, chat_confirm, reviewed_tools, ...data }) => {
            // Without a password field the launch did not change, and sending it would ask for one.
            const relaunched = "password" in data
            if (relaunched) data.env = parseEnv(data.env, server.launch?.env)
            else for (const key of ["command", "args", "env"]) delete data[key]
            const changed = "url" in data ? { ...data, connection_id: data.connection_id ?? null } : data
            const moved = relaunched || ("url" in data && (data.url !== server.url || (data.connection_id ?? null) !== server.connection_id))
            // The switch is sent as shown, so a pause that resets the policy is the one the form said before saving.
            const policy: Server["write_policy"] = write_policy ?? server.write_policy
            // Trust does not carry over to a new endpoint unless it was chosen in this same edit.
            const { upstream } = await v1<{ upstream: Server }>(`upstreams/${server.id}`, "PATCH", {
              ...changed,
              ...(sendsWritePolicy(server, policy, moved) ? { write_policy: policy } : {}),
              ...(chat_confirm === server.chat_confirm ? {} : { chat_confirm }),
              ...(reviewed_tools ? { reviewed_tools } : {}),
            })
            close()
            const paused = server.status !== "disabled" && (moved || ("allowed_private_ips" in data && JSON.stringify(data.allowed_private_ips) !== JSON.stringify(server.allowed_private_ips)))
            const reset = server.write_policy !== "approve" && upstream.write_policy === "approve"
            // A disabled server is not paused, but a save still resets these settings, so the toast says so.
            const lead = server.status === "disabled" ? "Server saved. It stays disabled." : paused ? 'Server saved. It is paused until you use "Enable tools".' : "Server saved."
            const resetNote = reset ? "Write and delete tools need approval again." : ""
            const chatNote = server.chat_confirm && !upstream.chat_confirm ? "Confirm deletes in chat is off again." : ""
            toast.success([lead, resetNote, chatNote].filter(Boolean).join(" "))
            await query.reload()
          }}
        />
      ),
    })

  const act = (work: () => Promise<unknown>, success: string) =>
    attempt(async () => {
      try {
        await work()
      } finally {
        await query.reload()
      }
    }, success)

  return (
    <>
      <PageHeader description="Every server you add here becomes available to all your agents through one connection.">
        <ReloadButton query={query} />
        <Button onClick={add}>
          <PlusIcon />
          Add server
        </Button>
      </PageHeader>
      <Load query={query}>
        {({ servers, connections, tools }) => {
          if (!servers.length)
            return (
              <EmptyState icon={<ServerIcon />} title="No servers yet" description="Add the URL of an MCP server, or the command that starts one, to collect their tools in one place.">
                <Button variant="outline" onClick={add}>Add server</Button>
              </EmptyState>
            )
          const chosen = servers.filter((server) => selected.has(server.id))
          return (
            <div className="space-y-3">
              {chosen.length > 0 && (
                <div className="flex flex-wrap items-center gap-3 rounded-lg border bg-muted/50 px-3 py-2 text-sm">
                  <span role="status">{plural(chosen.length, "server")} selected</span>
                  <Button size="sm" onClick={() => enable(chosen)}>
                    Enable tools
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => setSelected(new Set())}>
                    Clear
                  </Button>
                </div>
              )}
              <div className="overflow-hidden rounded-lg border">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="w-10">
                        <Checkbox
                          aria-label="Select all servers"
                          checked={chosen.length === servers.length ? true : chosen.length ? "indeterminate" : false}
                          onCheckedChange={(checked) => setSelected(new Set(checked === true ? servers.map((server) => server.id) : []))}
                        />
                      </TableHead>
                      <TableHead>Server</TableHead>
                      <TableHead>Status</TableHead>
                      <TableHead className="hidden sm:table-cell">Tools</TableHead>
                      <TableHead className="hidden md:table-cell">Account</TableHead>
                      <TableHead className="hidden md:table-cell">Write and delete</TableHead>
                      <TableHead className="w-10">
                        <span className="sr-only">Actions</span>
                      </TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {servers.map((server) => {
                      const own = tools.filter((tool) => tool.upstream_id === server.id)
                      const enabled = own.filter((tool) => tool.enabled && tool.approved_fingerprint === tool.fingerprint).length
                      return (
                        <TableRow key={server.id}>
                          <TableCell>
                            <Checkbox
                              aria-label={`Select ${server.name}`}
                              checked={selected.has(server.id)}
                              onCheckedChange={(checked) =>
                                setSelected((previous) => {
                                  const next = new Set(previous)
                                  if (checked === true) next.add(server.id)
                                  else next.delete(server.id)
                                  return next
                                })
                              }
                            />
                          </TableCell>
                          <TableCell className="max-w-40 sm:max-w-72">
                            <p className="truncate font-medium">{server.name}</p>
                            <p className="truncate font-mono text-xs text-muted-foreground" title={serverAddress(server)}>
                              {serverAddress(server)}
                            </p>
                            {server.grant_required && (
                              <p className="mt-1 max-w-[16rem] text-xs leading-snug whitespace-normal wrap-anywhere text-warning">
                                {server.grant_reason === "import" ? "Imported. " : "URL or account changed by management. "}
                                Its tools need your grant under Profiles.
                                {server.managed_changes?.length ? showHidden(` Was ${server.managed_changes.map((change) => `${change.field} ${change.from}`).join(", ")}.`) : ""}
                              </p>
                            )}
                          </TableCell>
                          <TableCell>
                            <ServerStatus status={server.status} />
                          </TableCell>
                          <TableCell className="hidden tabular-nums sm:table-cell">{own.length ? `${enabled} of ${own.length}` : "None yet"}</TableCell>
                          <TableCell className="hidden md:table-cell">{connections.find((item) => item.id === server.connection_id)?.alias ?? "None"}</TableCell>
                          <TableCell className="hidden md:table-cell">{server.write_policy === "allow" ? "Run directly" : server.write_policy === "deletes_only" ? "Ask for deletes only" : "Need approval"}</TableCell>
                          <TableCell>
                            <DropdownMenu modal={false}>
                              <DropdownMenuTrigger asChild>
                                <Button variant="ghost" size="icon" aria-label={`Actions for ${server.name}`}>
                                  <MoreHorizontalIcon />
                                </Button>
                              </DropdownMenuTrigger>
                              <DropdownMenuContent align="end" className="w-48">
                                <DropdownMenuItem onSelect={() => enable([server])}>Enable tools</DropdownMenuItem>
                                <DropdownMenuItem onSelect={() => act(() => v1(`upstreams/${server.id}/refresh`, "POST"), "Tool list refreshed.")}>Refresh tool list</DropdownMenuItem>
                                <DropdownMenuItem onSelect={() => edit(server)}>Edit</DropdownMenuItem>
                                <DropdownMenuSeparator />
                                {server.status === "active" ? (
                                  <DropdownMenuItem
                                    onSelect={() =>
                                      confirm({
                                        title: `Disable ${server.name}?`,
                                        description: "Agents cannot use its tools until you activate it again.",
                                        action: "Disable server",
                                        destructive: true,
                                        run: async () => {
                                          await v1(`upstreams/${server.id}/disable`, "POST")
                                          await query.reload()
                                        },
                                      })
                                    }
                                  >
                                    Disable
                                  </DropdownMenuItem>
                                ) : (
                                  <DropdownMenuItem onSelect={() => act(() => v1(`upstreams/${server.id}/approve`, "POST"), `${server.name} is active.`)}>Activate</DropdownMenuItem>
                                )}
                                <DropdownMenuItem
                                  variant="destructive"
                                  onSelect={() =>
                                    confirm({
                                      title: `Delete ${server.name}?`,
                                      description: "This also deletes its tools and every profile's access to them. You cannot undo this.",
                                      action: "Delete server",
                                      destructive: true,
                                      run: async () => {
                                        await v1(`upstreams/${server.id}`, "DELETE")
                                        await query.reload()
                                      },
                                    })
                                  }
                                >
                                  Delete
                                </DropdownMenuItem>
                              </DropdownMenuContent>
                            </DropdownMenu>
                          </TableCell>
                        </TableRow>
                      )
                    })}
                  </TableBody>
                </Table>
              </div>
            </div>
          )
        }}
      </Load>
    </>
  )
}
