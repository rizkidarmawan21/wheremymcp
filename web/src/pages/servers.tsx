import { useState } from "react"
import { MoreHorizontalIcon, PlusIcon, ServerIcon } from "lucide-react"
import { toast } from "sonner"

import { attempt, useDialogs } from "@/components/dialogs"
import { Form, useOwnerFields, type FieldSpec } from "@/components/form"
import { EmptyState, Load, PageHeader, ReloadButton, Status, type Tone } from "@/components/page"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { ApiError, useQuery, v1 } from "@/lib/api"
import { plural } from "@/lib/format"
import { serverAddress, serverReady, usable, type Connection, type Grant, type Profile, type Server, type Tool } from "@/lib/types"

const states: Record<string, [Tone, string]> = {
  active: ["good", "Active"],
  pending_review: ["warn", "Needs approval"],
  registered: ["warn", "Needs approval"],
  error: ["bad", "Error"],
  disabled: ["neutral", "Disabled"],
}
export const ServerStatus = ({ status }: { status: string }) => {
  const [tone, label] = states[status] ?? ["neutral", status]
  return <Status tone={tone}>{label}</Status>
}

const writesField: FieldSpec = {
  name: "allow_writes",
  label: "Let write tools run without approval",
  type: "switch",
  value: false,
  hint: "Agents can then create and change data on this server directly. Delete tools always need your approval.",
}

async function enableTools(server: Server, allow_writes: boolean) {
  const run = () => v1<{ approved: number }>(`upstreams/${server.id}/auto-approve-tools`, "POST", { trust_server: true, allow_writes })
  try {
    return await run()
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 429) throw error
    await new Promise((resolve) => setTimeout(resolve, error.retryAfterMs))
    return run()
  }
}

/** Adds every enabled tool of the given servers to the default profile and keeps its other access. */
async function grantToDefault(serverIds: string[]) {
  const [{ profiles }, { tools }] = await Promise.all([v1<{ profiles: Profile[] }>("profiles"), v1<{ tools: Tool[] }>("tools")])
  const profile = profiles.find((item) => item.is_default)
  if (!profile) return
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
    if (serverIds.includes(tool.upstream_id) && serverReady(tool))
      next.set(tool.id, { tool_id: tool.id, connection_id: tool.connection_id, action_class: tool.risk as Grant["action_class"] })
  await v1(`profiles/${profile.id}/grants`, "PUT", { grants: [...next.values()] })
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
const launchChanged = ({ launch }: Server) => (values: Record<string, unknown>) =>
  !!launch && (values.command !== launch.command || values.args !== launch.args.join("\n") || values.env !== launch.env.join("\n"))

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
        <Form
          submit="Add server"
          fields={[
            ...fields(),
            { name: "trust", label: "I trust this server: enable its tools now", type: "switch", value: true, hint: "Its own descriptions decide which tools read, write or delete." },
            { ...writesField, when: (values) => !!values.trust },
            { name: "grant", label: "Give the Default profile access", type: "switch", value: true, when: (values) => !!values.trust },
          ]}
          onSubmit={async ({ trust, allow_writes, grant, ...data }) => {
            if (data.env) data.env = parseEnv(data.env)
            const { upstream } = await v1<{ upstream: Server }>("upstreams", "POST", data)
            close()
            if (trust)
              await attempt(async () => {
                const { approved } = await enableTools(upstream, allow_writes)
                if (grant) await grantToDefault([upstream.id])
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
        <Form
          submit="Enable tools"
          fields={[
            { name: "trust", label: servers.length === 1 ? "I trust this server" : "I trust these servers", type: "checkbox", required: true, hint: "Their own descriptions decide which tools read, write or delete." },
            { ...writesField, value: servers.every((server) => server.write_policy === "allow") },
            { name: "grant", label: "Give the Default profile access", type: "switch", value: false },
          ]}
          onSubmit={async ({ trust, allow_writes, grant }) => {
            if (!trust) throw new Error("Confirm that you trust the server first.")
            const failed: string[] = []
            const done: string[] = []
            let total = 0
            const queue = [...servers]
            await Promise.all(
              Array.from({ length: Math.min(4, queue.length) }, async () => {
                for (let server = queue.shift(); server; server = queue.shift())
                  try {
                    const { approved } = await enableTools(server, allow_writes)
                    total += approved
                    done.push(server.id)
                  } catch (error) {
                    failed.push(`${server.name}: ${(error as Error).message}`)
                  }
              })
            )
            if (grant && done.length) await grantToDefault(done)
            setSelected(new Set())
            await query.reload()
            if (failed.length) throw new Error(`${plural(total, "tool")} enabled. ${failed.join(" ")}`)
            close()
            toast.success(`${plural(total, "tool")} enabled.`)
          }}
        />
      ),
    })

  const edit = (server: Server) =>
    open({
      title: `Edit ${server.name}`,
      description: server.launch
        ? "A new command, argument or variable needs your password and pauses the server until you enable its tools again."
        : "A new URL, account or private address pauses the server until you enable its tools again.",
      body: (
        <Form
          submit="Save changes"
          fields={[...fields(server), { ...writesField, value: server.write_policy === "allow" }]}
          onSubmit={async ({ allow_writes, ...data }) => {
            // Without a password field the launch did not change, and sending it would ask for one.
            const relaunched = "password" in data
            if (relaunched) data.env = parseEnv(data.env, server.launch?.env)
            else for (const key of ["command", "args", "env"]) delete data[key]
            const changed = "url" in data ? { ...data, connection_id: data.connection_id ?? null } : data
            const moved = relaunched || ("url" in data && (data.url !== server.url || (data.connection_id ?? null) !== server.connection_id))
            const policy = allow_writes ? "allow" : "approve"
            // Trust does not carry over to a new endpoint unless it was chosen in this same edit.
            await v1(`upstreams/${server.id}`, "PATCH", moved && policy === server.write_policy ? changed : { ...changed, write_policy: policy })
            close()
            toast.success("Server saved.")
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
                      <TableHead className="hidden md:table-cell">Writes</TableHead>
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
                          </TableCell>
                          <TableCell>
                            <ServerStatus status={server.status} />
                          </TableCell>
                          <TableCell className="hidden tabular-nums sm:table-cell">{own.length ? `${enabled} of ${own.length}` : "None yet"}</TableCell>
                          <TableCell className="hidden md:table-cell">{connections.find((item) => item.id === server.connection_id)?.alias ?? "None"}</TableCell>
                          <TableCell className="hidden md:table-cell">{server.write_policy === "allow" ? "Run directly" : "Need approval"}</TableCell>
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
