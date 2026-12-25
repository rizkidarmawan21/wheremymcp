import { KeyRoundIcon, MoreHorizontalIcon, PlusIcon } from "lucide-react"
import { toast } from "sonner"

import { attempt, useDialogs } from "@/components/dialogs"
import { Form, type FieldSpec } from "@/components/form"
import { EmptyState, Load, PageHeader, ReloadButton, Status, type Tone } from "@/components/page"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { useQuery, v1 } from "@/lib/api"
import { formatDate } from "@/lib/format"
import type { Connection } from "@/lib/types"

const providers: Record<string, string> = {
  bearer: "Bearer token",
  api_key: "API key",
  remote_oauth: "MCP server with OAuth",
  github: "GitHub",
  google: "Google",
  slack: "Slack",
}
const states: Record<string, [Tone, string]> = {
  active: ["good", "Connected"],
  connected: ["good", "Connected"],
  not_configured: ["warn", "Not connected"],
  pending_consent: ["warn", "Waiting for login"],
  reauth_required: ["warn", "Log in again"],
  revoked: ["neutral", "Revoked"],
}
const native = (provider: unknown) => ["github", "google", "slack"].includes(String(provider))
const oauth = (provider: unknown) => native(provider) || provider === "remote_oauth"

/** Config keys with their own field; anything else is edited as JSON. */
const configFields: (FieldSpec & { for: (provider: unknown) => boolean })[] = [
  { name: "header_name", label: "Header name", required: true, placeholder: "X-API-Key", for: (provider) => provider === "api_key" },
  { name: "issuer", label: "OAuth issuer", type: "url", required: true, placeholder: "https://auth.example.com", for: (provider) => provider === "remote_oauth" },
  { name: "resource", label: "MCP server URL", type: "url", required: true, placeholder: "https://example.com/mcp", for: (provider) => provider === "remote_oauth" },
]

function configFor(provider: string, values: Record<string, unknown>) {
  const config: Record<string, unknown> = {}
  for (const field of configFields) if (field.for(provider) && values[field.name]) config[field.name] = values[field.name]
  if (oauth(provider) && values.client_id) config.client_id = values.client_id
  if (provider === "remote_oauth" && values.resource) config.allowed_origin = new URL(String(values.resource)).origin
  else if (values.allowed_origin) config.allowed_origin = values.allowed_origin
  if (values.extra !== undefined) {
    if (!values.extra || typeof values.extra !== "object" || Array.isArray(values.extra)) throw new Error("Other settings must be a JSON object.")
    Object.assign(config, values.extra)
  }
  return config
}

export function ConnectionsPage() {
  const { open, close, confirm } = useDialogs()
  const query = useQuery(async () => (await v1<{ connections: Connection[] }>("connections")).connections)

  const details = (connection?: Connection): FieldSpec[] => {
    const provider = (values: Record<string, unknown>) => connection?.provider ?? values.provider
    const known = [...configFields.map((field) => field.name), "client_id", "allowed_origin"]
    const extra = Object.fromEntries(Object.entries(connection?.config ?? {}).filter(([key]) => !known.includes(key)))
    return [
      { name: "alias", label: "Name", required: true, value: connection?.alias, maxLength: 80, pattern: "[a-zA-Z0-9][a-zA-Z0-9_.\\-]{0,79}", placeholder: "github-work", hint: "Letters, numbers, dots, hyphens and underscores." },
      ...configFields.map(({ for: matches, ...field }) => ({ ...field, value: connection?.config[field.name], when: (values: Record<string, unknown>) => matches(provider(values)) })),
      {
        name: "client_id",
        label: "OAuth client ID",
        value: connection?.config.client_id,
        when: (values) => oauth(provider(values)),
        hint: "From the OAuth app you registered with the provider. For GitHub, leave this empty to use a personal access token.",
      },
      {
        name: "secret",
        label: connection ? "New secret" : "Secret",
        type: "password",
        hint: connection ? "Leave empty to keep the current one. For remote OAuth, changing the issuer, client ID, resource or allowed origin clears the stored secret and tokens." : "The token, API key or OAuth client secret. It is stored encrypted and never shown again.",
      },
      {
        name: "allowed_origin",
        label: "Only send it to",
        type: "url",
        value: connection?.config.allowed_origin,
        placeholder: "https://example.com",
        hint: "Optional. Refuses to use this secret with any other site.",
        when: (values) => !oauth(provider(values)),
      },
      { name: "scopes", label: "OAuth scopes", type: "list", value: connection?.scopes, hint: "One per line.", when: (values) => oauth(provider(values)) },
      { name: "identity", label: "Account", value: connection?.identity, placeholder: "you@example.com", hint: "Optional. A reminder of whose account this is." },
      { name: "extra", label: "Other settings (JSON)", type: "json", value: Object.keys(extra).length ? extra : undefined, when: (values) => native(provider(values)) },
    ]
  }
  const values = (provider: string, data: Record<string, any>) => ({
    alias: data.alias,
    identity: data.identity ?? "",
    ...(data.secret ? { secret: data.secret } : {}),
    ...(data.scopes ? { scopes: data.scopes } : {}),
    config: configFor(provider, data),
  })

  const add = () =>
    open({
      title: "Add account",
      description: "Store a credential once and use it for any server that needs it.",
      body: (
        <Form
          submit="Add account"
          fields={[{ name: "provider", label: "Type", type: "select", options: Object.entries(providers).map(([value, label]) => ({ value, label })) }, ...details()]}
          onSubmit={async (data) => {
            await v1("connections", "POST", { provider: data.provider, ...values(data.provider, data) })
            close()
            toast.success("Account added.")
            await query.reload()
          }}
        />
      ),
    })

  const edit = (connection: Connection) =>
    open({
      title: `Edit ${connection.alias}`,
      body: (
        <Form
          submit="Save changes"
          fields={details(connection)}
          onSubmit={async (data) => {
            const { servers_reset_to_approve } = await v1<{ servers_reset_to_approve: string[] }>(`connections/${connection.id}`, "PATCH", values(connection.provider, data))
            close()
            toast.success(
              servers_reset_to_approve.length
                ? `Account saved. ${servers_reset_to_approve.join(", ")} need approval again for each write and delete call.`
                : "Account saved."
            )
            await query.reload()
          }}
        />
      ),
    })

  const login = (connection: Connection) =>
    attempt(async () => {
      const { authorization_url } = await v1<{ authorization_url: string }>(`connections/${connection.id}/oauth/start`, "POST")
      const url = new URL(authorization_url)
      if (url.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) throw new Error("The provider returned an unsafe login address.")
      open({
        title: `Continue to ${url.hostname}`,
        description: "Check the account and the permissions there before you agree.",
        body: (
          <div className="space-y-4">
            <p className="wrap-anywhere">Requested scopes: {connection.scopes.join(", ") || "none"}</p>
            <div className="flex justify-end">
              <Button asChild>
                <a href={url.href} rel="noopener noreferrer">
                  Continue
                </a>
              </Button>
            </div>
          </div>
        ),
      })
    })

  return (
    <>
      <PageHeader description="Tokens and logins that the gateway uses to reach your servers. Agents never see them.">
        <ReloadButton query={query} />
        <Button onClick={add}>
          <PlusIcon />
          Add account
        </Button>
      </PageHeader>
      <Load query={query}>
        {(connections) =>
          connections.length ? (
            <div className="overflow-hidden rounded-lg border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Name</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead className="hidden sm:table-cell">Type</TableHead>
                    <TableHead className="hidden md:table-cell">Expires</TableHead>
                    <TableHead className="w-10">
                      <span className="sr-only">Actions</span>
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {connections.map((connection) => {
                    const [tone, label] = states[connection.status] ?? ["neutral", connection.status]
                    return (
                      <TableRow key={connection.id}>
                        <TableCell className="max-w-40 sm:max-w-72">
                          <p className="truncate font-medium">{connection.alias}</p>
                          {connection.identity && <p className="truncate text-xs text-muted-foreground">{connection.identity}</p>}
                        </TableCell>
                        <TableCell>
                          <Status tone={tone}>{label}</Status>
                        </TableCell>
                        <TableCell className="hidden sm:table-cell">{providers[connection.provider] ?? connection.provider}</TableCell>
                        <TableCell className="hidden md:table-cell">{formatDate(connection.expires_at)}</TableCell>
                        <TableCell>
                          <DropdownMenu modal={false}>
                            <DropdownMenuTrigger asChild>
                              <Button variant="ghost" size="icon" aria-label={`Actions for ${connection.alias}`}>
                                <MoreHorizontalIcon />
                              </Button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end" className="w-48">
                              {oauth(connection.provider) && <DropdownMenuItem onSelect={() => login(connection)}>Log in with OAuth</DropdownMenuItem>}
                              <DropdownMenuItem onSelect={() => edit(connection)}>Edit</DropdownMenuItem>
                              <DropdownMenuSeparator />
                              <DropdownMenuItem
                                onSelect={() =>
                                  confirm({
                                    title: `Revoke ${connection.alias}?`,
                                    description: "The stored credential is erased. Servers that use this account stop working until you add a new secret.",
                                    action: "Revoke account",
                                    destructive: true,
                                    run: async () => {
                                      const result = await v1<{ provider_revocation?: string }>(`connections/${connection.id}/revoke`, "POST")
                                      if (result.provider_revocation === "failed") toast.warning("Revoked here, but the provider did not confirm. Revoke it on their site too.")
                                      await query.reload()
                                    },
                                  })
                                }
                              >
                                Revoke
                              </DropdownMenuItem>
                              <DropdownMenuItem
                                variant="destructive"
                                onSelect={() =>
                                  confirm({
                                    title: `Delete ${connection.alias}?`,
                                    description: "This works only when no server uses the account. You cannot undo it.",
                                    action: "Delete account",
                                    destructive: true,
                                    run: async () => {
                                      await v1(`connections/${connection.id}`, "DELETE")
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
          ) : (
            <EmptyState icon={<KeyRoundIcon />} title="No accounts yet" description="Add one when a server needs a token, an API key or an OAuth login.">
              <Button variant="outline" onClick={add}>Add account</Button>
            </EmptyState>
          )
        }
      </Load>
    </>
  )
}
