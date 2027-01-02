import { useState } from "react"
import { SquareTerminalIcon, MoreHorizontalIcon, PlusIcon } from "lucide-react"
import { toast } from "sonner"

import { useDialogs } from "@/components/dialogs"
import { Form, useOwnerFields, type FieldSpec } from "@/components/form"
import { Code, EmptyState, Load, PageHeader, ReloadButton, Status } from "@/components/page"
import { SaveSecret } from "@/components/secret"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Label } from "@/components/ui/label"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { Skeleton } from "@/components/ui/skeleton"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { useQuery, v1 } from "@/lib/api"
import { formatAgo, formatDate } from "@/lib/format"
import type { Client, ClientConfig, LegacyManager, Profile, Scope } from "@/lib/types"

interface AddressView {
  allowed_ips: string[]
  seen: { ip: string; first_seen: number; last_seen: number }[]
}

const kinds: Record<string, string> = {
  claude: "Claude Code",
  codex: "Codex",
  opencode: "OpenCode",
  pi: "Pi",
  hermes: "Hermes",
  cursor: "Cursor",
  gemini: "Gemini CLI",
  other: "Other",
}
const managementLabels: Record<string, string> = {
  "": "Off",
  read: "View settings",
  "read,write": "View and change settings",
  "read,write,delete": "Full control",
}
const managementField = (scopes: Scope[] = []): FieldSpec => {
  const value = scopes.join(",")
  return {
    name: "management",
    label: "Manage this gateway",
    type: "select",
    value,
    options: Object.entries({ ...managementLabels, ...(value in managementLabels ? {} : { [value]: scopes.join(", ") }) }).map(([key, label]) => ({ value: key, label })),
    hint: "Optional. Lets the agent add servers and change access through this same connection.",
  }
}
const withScopes = ({ management, ...data }: Record<string, any>) => ({ ...data, management_scopes: management ? management.split(",") : [] })
const expired = (client: { expires_at: number | null }) => !!client.expires_at && client.expires_at <= Date.now()

function ClientStatus({ client }: { client: { status: string; expires_at: number | null } }) {
  if (client.status !== "active") return <Status tone="neutral">Revoked</Status>
  return expired(client) ? <Status tone="warn">Expired</Status> : <Status tone="good">Active</Status>
}

/** Neither the command nor the file contains the token; both read it from the environment. */
function Config({ client }: { client: Client }) {
  const [kind, setKind] = useState(client.kind)
  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <Label htmlFor="config-kind">Configuration for</Label>
        <NativeSelect id="config-kind" value={kind} onChange={(event) => setKind(event.target.value)}>
          {Object.entries(kinds).map(([value, label]) => (
            <NativeSelectOption key={value} value={value}>
              {label}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </div>
      <Snippet key={kind} id={client.id} kind={kind} />
    </div>
  )
}

function Snippet({ id, kind }: { id: string; kind: string }) {
  const query = useQuery(() => v1<ClientConfig>(`clients/${id}/config?kind=${kind}`))
  if (query.error) return <p role="alert" className="text-destructive">{query.error.message}</p>
  if (!query.data) return <Skeleton className="h-32 w-full" />
  const { command, noCommand, path, snippet, instructions } = query.data
  const file = (
    <div className="space-y-2">
      {path && (
        <p>
          Add this to <code className="font-mono text-xs wrap-anywhere">{path}</code>:
        </p>
      )}
      <Code value={snippet} copy="Copy configuration" />
      <p className="text-muted-foreground">{instructions}</p>
    </div>
  )
  if (!command)
    return (
      <div className="space-y-3">
        <p>{noCommand}</p>
        {file}
      </div>
    )
  return (
    <Tabs defaultValue="command" className="gap-3">
      <TabsList>
        <TabsTrigger value="command">Command</TabsTrigger>
        <TabsTrigger value="file">Config file</TabsTrigger>
      </TabsList>
      <TabsContent value="command">
        <CommandSteps command={command} />
      </TabsContent>
      <TabsContent value="file">{file}</TabsContent>
    </Tabs>
  )
}

function CommandSteps({ command }: { command: NonNullable<ClientConfig["command"]> }) {
  return (
    <div className="space-y-3">
      <p className="text-muted-foreground">For bash or zsh on Linux or macOS. Windows shells are not covered.</p>
      <ol className="list-decimal space-y-4 pl-5 marker:text-muted-foreground [&>li]:space-y-2 [&>li]:pl-1">
        <li>
          <p>Run this, paste the token and press Enter. Nothing is shown, and it stays out of the shell history.</p>
          <Code value={command.setToken} copy="Copy line" />
        </li>
        <li>
          <p>{command.persist}</p>
        </li>
        <li>
          <p>Add the gateway, in the same shell.</p>
          <Code value={command.run} copy="Copy command" />
          {command.runNote && <p className="text-muted-foreground">{command.runNote}</p>}
        </li>
        <li>
          <p>Check it.</p>
          <Code value={command.check} copy="Copy check command" />
          {command.checkNote && <p className="text-muted-foreground">{command.checkNote}</p>}
        </li>
        <li>
          <p>{command.reload}</p>
        </li>
      </ol>
    </div>
  )
}

/** Owner only. An empty list allows any address; a listed address is the one the gateway sees, which a device inside the network can fake. */
function Addresses({ client, reload }: { client: Pick<Client, "id" | "name">; reload: () => Promise<void> }) {
  const { close } = useDialogs()
  const ownerFields = useOwnerFields()
  const query = useQuery(() => v1<AddressView>(`clients/${client.id}/addresses`))
  if (query.error) return <p role="alert" className="text-destructive">{query.error.message}</p>
  if (!query.data) return <Skeleton className="h-32 w-full" />
  const { allowed_ips, seen } = query.data
  return (
    <div className="space-y-5">
      <Form
        submit="Save addresses"
        fields={[
          { name: "allowed_ips", label: "Allowed addresses", type: "lines", value: allowed_ips, hint: "One address or range per line, such as 203.0.113.0/24." },
          ...ownerFields,
        ]}
        onSubmit={async (data) => {
          await v1(`clients/${client.id}/addresses`, "PUT", data)
          close()
          toast.success("Allowed addresses saved.")
          await reload()
        }}
      />
      <div className="space-y-2">
        <h3 className="text-sm font-medium">Recent addresses</h3>
        {seen.length ? (
          <ul className="max-h-60 divide-y overflow-y-auto rounded-lg border">
            {seen.map((entry) => (
              <li key={entry.ip} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 px-3 py-2 text-sm">
                <span className="font-mono wrap-anywhere">{entry.ip}</span>
                <span className="text-muted-foreground">First {formatDate(entry.first_seen)}, last {formatAgo(entry.last_seen)}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-muted-foreground">No address has used this token yet.</p>
        )}
        <p className="text-xs text-muted-foreground">Nothing is selected for you. Type an address into the list above to allow it.</p>
      </div>
      <p className="text-sm text-muted-foreground">
        This check uses the address the gateway sees. A device inside your private network that can reach the gateway port directly can send a forwarded address and pass it. Allow only addresses outside that network, and keep the port reachable only through the reverse proxy.
      </p>
    </div>
  )
}

export function ClientsPage() {
  const { open, close, confirm } = useDialogs()
  const managing = (values: Record<string, unknown>) => !!values.management
  const stepUp = useOwnerFields(managing)
  const ownerFields = useOwnerFields()
  const query = useQuery(async () => {
    const [clients, profiles, legacy] = await Promise.all([
      v1<{ clients: Client[] }>("clients"),
      v1<{ profiles: Profile[] }>("profiles"),
      v1<{ clients: LegacyManager[] }>("management/clients"),
    ])
    return { clients: clients.clients, profiles: profiles.profiles, legacy: legacy.clients }
  })

  const showToken = (client: Client, token: string) =>
    open({
      title: "Save this token",
      description: "It is shown only once. The steps below say how to give it to your agent.",
      sticky: true,
      wide: true,
      body: (
        <SaveSecret value={token} copy="Copy token">
          <Config client={client} />
        </SaveSecret>
      ),
    })

  const add = (profiles: Profile[]) =>
    open({
      title: "Connect an agent",
      description: "Use a separate token for each agent, so you can revoke one without touching the others.",
      body: (
        <Form
          submit="Create token"
          fields={[
            { name: "kind", label: "Agent", type: "select", options: Object.entries(kinds).map(([value, label]) => ({ value, label })) },
            { name: "name", label: "Name", required: true, maxLength: 100, placeholder: "claude-laptop" },
            { name: "profile_id", label: "Profile", type: "select", required: true, value: profiles.find((profile) => profile.is_default)?.id, options: profiles.map((profile) => ({ value: profile.id, label: profile.name })), hint: "Decides which tools this agent can use." },
            { name: "ttl_days", label: "Expires after (days)", type: "number", min: 1, max: 3650, hint: "Leave empty for no expiry." },
            managementField(),
            ...stepUp,
          ]}
          onSubmit={async (data) => {
            const created = await v1<{ client: Client; token: string }>("clients", "POST", withScopes(data))
            showToken(created.client, created.token)
            await query.reload()
          }}
        />
      ),
    })

  const revokeManagementIssued = () =>
    open({
      title: "Revoke agent clients made by management?",
      description:
        "Every agent client that a management client created or gave a new token stops working at once. Clients you made and management clients themselves are not touched. Clients whose issuer is not on record stay active, and the result says how many.",
      body: (
        <Form
          submit="Revoke them"
          fields={ownerFields}
          onSubmit={async (data) => {
            const result = await v1<{ revoked: number; unknown: number }>("clients/revoke-management-issued", "POST", { ...data, confirm: true })
            close()
            toast.success(`${result.revoked} agent client(s) revoked.`)
            if (result.unknown) toast.warning(`${result.unknown} active client(s) have no record of who issued them and were left active. Revoke those by hand.`)
            await query.reload()
          }}
        />
      ),
    })

  const rotate = (client: Client) => {
    const run = async (body?: unknown) => {
      const { token } = await v1<{ token: string }>(`clients/${client.id}/rotate`, "POST", body)
      showToken(client, token)
      await query.reload()
    }
    const description = "The current token stops working at once. You then get a new one to put in your agent."
    if (client.management_scopes.length)
      open({ title: `Replace the token of ${client.name}?`, description, body: <Form submit="Replace token" fields={ownerFields} onSubmit={run} /> })
    else confirm({ title: `Replace the token of ${client.name}?`, description, action: "Replace token", run })
  }

  return (
    <>
      <PageHeader description="Each agent connects with its own token and gets the tools of its profile.">
        <ReloadButton query={query} />
        <Button variant="outline" disabled={!query.data} onClick={revokeManagementIssued}>
          Revoke management-issued
        </Button>
        <Button disabled={!query.data} onClick={() => add(query.data!.profiles)}>
          <PlusIcon />
          Connect an agent
        </Button>
      </PageHeader>
      <Load query={query}>
        {({ clients, profiles, legacy }) => (
          <>
            {clients.length ? (
              <div className="overflow-hidden rounded-lg border">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Client</TableHead>
                      <TableHead>Status</TableHead>
                      <TableHead className="hidden sm:table-cell">Profile</TableHead>
                      <TableHead className="hidden md:table-cell">Management</TableHead>
                      <TableHead className="hidden md:table-cell">Last used</TableHead>
                      <TableHead className="hidden lg:table-cell">Expires</TableHead>
                      <TableHead className="w-10">
                        <span className="sr-only">Actions</span>
                      </TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {clients.map((client) => (
                      <TableRow key={client.id}>
                        <TableCell className="max-w-40 sm:max-w-64">
                          <p className="truncate font-medium">{client.name}</p>
                          <p className="text-xs text-muted-foreground">{kinds[client.kind] ?? client.kind}</p>
                        </TableCell>
                        <TableCell>
                          <ClientStatus client={client} />
                        </TableCell>
                        <TableCell className="hidden sm:table-cell">{profiles.find((profile) => profile.id === client.profile_id)?.name}</TableCell>
                        <TableCell className="hidden md:table-cell">{managementLabels[client.management_scopes.join(",")] ?? client.management_scopes.join(", ")}</TableCell>
                        <TableCell className="hidden md:table-cell">{formatAgo(client.last_used)}</TableCell>
                        <TableCell className="hidden lg:table-cell">{formatDate(client.expires_at)}</TableCell>
                        <TableCell>
                          <DropdownMenu modal={false}>
                            <DropdownMenuTrigger asChild>
                              <Button variant="ghost" size="icon" aria-label={`Actions for ${client.name}`}>
                                <MoreHorizontalIcon />
                              </Button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end" className="w-52">
                              <DropdownMenuItem onSelect={() => open({ title: `Set up ${client.name}`, wide: true, body: <Config client={client} /> })}>Show configuration</DropdownMenuItem>
                              <DropdownMenuItem
                                onSelect={() =>
                                  open({
                                    title: `Management access of ${client.name}`,
                                    description: "Reload the agent's MCP connection afterwards to update its tools.",
                                    body: (
                                      <Form
                                        submit="Save"
                                        fields={[managementField(client.management_scopes), ...stepUp]}
                                        onSubmit={async (data) => {
                                          await v1(`clients/${client.id}/management`, "PUT", withScopes(data))
                                          close()
                                          toast.success("Management access saved.")
                                          await query.reload()
                                        }}
                                      />
                                    ),
                                  })
                                }
                              >
                                Management access
                              </DropdownMenuItem>
                              <DropdownMenuItem onSelect={() => open({ title: `Allowed addresses of ${client.name}`, description: "Allowed IP addresses. Leave empty to allow any. A token used from another address is refused.", wide: true, body: <Addresses client={client} reload={query.reload} /> })}>Allowed addresses</DropdownMenuItem>
                              {!expired(client) && <DropdownMenuItem onSelect={() => rotate(client)}>{client.status === "active" ? "Replace token" : "Reactivate with a new token"}</DropdownMenuItem>}
                              {client.status === "active" && (
                                <>
                                  <DropdownMenuSeparator />
                                  <DropdownMenuItem
                                    variant="destructive"
                                    onSelect={() =>
                                      confirm({
                                        title: `Revoke ${client.name}?`,
                                        description: "This agent loses access at once.",
                                        action: "Revoke client",
                                        destructive: true,
                                        run: async () => {
                                          await v1(`clients/${client.id}/revoke`, "POST")
                                          await query.reload()
                                        },
                                      })
                                    }
                                  >
                                    Revoke
                                  </DropdownMenuItem>
                                </>
                              )}
                            </DropdownMenuContent>
                          </DropdownMenu>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            ) : (
              <EmptyState icon={<SquareTerminalIcon />} title="No agents connected" description="Create a token, then run the command or paste the configuration for Claude Code, Codex, OpenCode or another agent.">
                <Button variant="outline" onClick={() => add(profiles)}>Connect an agent</Button>
              </EmptyState>
            )}
            {legacy.length > 0 && <Legacy managers={legacy} reload={query.reload} />}
          </>
        )}
      </Load>
    </>
  )
}

function Legacy({ managers, reload }: { managers: LegacyManager[]; reload: () => Promise<void> }) {
  const { open, confirm } = useDialogs()
  const ownerFields = useOwnerFields()
  return (
    <section className="space-y-3">
      <div className="max-w-prose space-y-1">
        <h2 className="font-semibold">Older management tokens</h2>
        <p className="text-sm text-muted-foreground">These still use the separate /mcp/manage address. Give an agent client management access instead, then revoke them.</p>
      </div>
      <ul className="divide-y rounded-lg border">
        {managers.map((manager) => (
          <li key={manager.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium">{manager.name}</p>
              <p className="text-xs text-muted-foreground">
                {manager.scopes.join(", ")}. Expires {formatDate(manager.expires_at)}.
              </p>
            </div>
            <ClientStatus client={manager} />
            {manager.status === "active" && !expired(manager) && (
              <>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    open({
                      title: `Allowed addresses of ${manager.name}`,
                      description: "Allowed IP addresses. Leave empty to allow any. A token used from another address is refused.",
                      wide: true,
                      body: <Addresses client={manager} reload={reload} />,
                    })
                  }
                >
                  Allowed addresses
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    open({
                      title: `Replace the token of ${manager.name}?`,
                      description: "The current token stops working at once.",
                      body: (
                        <Form
                          submit="Replace token"
                          fields={ownerFields}
                          onSubmit={async (data) => {
                            const result = await v1<{ token: string; config: string }>(`management/clients/${manager.id}/rotate`, "POST", data)
                            open({
                              title: "Save this token",
                              description: "It is shown only once. Set it as WHEREMYMCP_MANAGEMENT_TOKEN in the environment of your agent.",
                              sticky: true,
                              body: (
                                <SaveSecret value={result.token} copy="Copy token">
                                  <Code value={result.config} copy="Copy configuration" />
                                </SaveSecret>
                              ),
                            })
                            await reload()
                          }}
                        />
                      ),
                    })
                  }
                >
                  Replace token
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    confirm({
                      title: `Revoke ${manager.name}?`,
                      description: "This token loses management access at once.",
                      action: "Revoke token",
                      destructive: true,
                      run: async () => {
                        await v1(`management/clients/${manager.id}/revoke`, "POST")
                        await reload()
                      },
                    })
                  }
                >
                  Revoke
                </Button>
              </>
            )}
          </li>
        ))}
      </ul>
    </section>
  )
}
