import { useMemo, useState } from "react"
import { ChevronRightIcon, PlusIcon, SearchIcon } from "lucide-react"
import { toast } from "sonner"

import { useDialogs } from "@/components/dialogs"
import { Form, type FieldSpec } from "@/components/form"
import { ActionButton, EmptyState, Load, PageHeader, ReloadButton, showHidden } from "@/components/page"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Checkbox } from "@/components/ui/checkbox"
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group"
import { useQuery, v1 } from "@/lib/api"
import { plural, summarize } from "@/lib/format"
import { serverReady, type Client, type Grant, type Profile, type Tool } from "@/lib/types"
import { riskLabels } from "@/pages/tools"

const matches = (grant: Grant, tool: Tool) => grant.action_class === tool.risk && (grant.connection_id ?? null) === (tool.connection_id ?? null)
const nameFields: FieldSpec[] = [
  { name: "name", label: "Name", required: true, maxLength: 100, placeholder: "Research" },
  { name: "slug", label: "Short name", pattern: "[a-z0-9][a-z0-9\\-]{0,63}", hint: "Optional. Lowercase letters, numbers and hyphens." },
]

export function ProfilesPage() {
  const { open, close, confirm } = useDialogs()
  const query = useQuery(async () => {
    const [profiles, tools, clients] = await Promise.all([v1<{ profiles: Profile[] }>("profiles"), v1<{ tools: Tool[] }>("tools"), v1<{ clients: Client[] }>("clients")])
    const grants = await Promise.all(profiles.profiles.map((profile) => v1<{ grants: Grant[]; review_servers: { id: string; name: string; reason?: "management" | "import" }[] }>(`profiles/${profile.id}`)))
    return { profiles: profiles.profiles.map((profile, index) => ({ ...profile, grants: grants[index]!.grants, review: grants[index]!.review_servers })), tools: tools.tools, clients: clients.clients }
  })
  const saved = async (message: string) => {
    close()
    toast.success(message)
    await query.reload()
  }
  const create = () =>
    open({
      title: "New profile",
      description: "It starts without any tools.",
      body: <Form submit="Create profile" fields={nameFields} onSubmit={async (data) => { await v1("profiles", "POST", data); await saved("Profile created.") }} />,
    })

  return (
    <>
      <PageHeader description="A profile is a set of tools. Every client that uses it can call those tools and nothing else.">
        <ReloadButton query={query} />
        <Button onClick={create}>
          <PlusIcon />
          New profile
        </Button>
      </PageHeader>
      <Load query={query}>
        {({ profiles, tools, clients }) => {
          const byId = new Map(tools.map((tool) => [tool.id, tool]))
          return (
            <div className="grid gap-4 md:grid-cols-2">
              {profiles.map((profile) => {
                const users = clients.filter((client) => client.profile_id === profile.id)
                const active = profile.grants.filter((grant) => {
                  const tool = byId.get(grant.tool_id)
                  return tool && serverReady(tool) && matches(grant, tool)
                })
                const servers = [...new Set(active.map((grant) => byId.get(grant.tool_id)!.upstream_name))]
                const remove = () => {
                  const run = async (data?: unknown) => {
                    await v1(`profiles/${profile.id}`, "DELETE", data)
                    await saved("Profile deleted.")
                  }
                  if (!users.length)
                    return confirm({ title: `Delete ${profile.name}?`, description: "No client uses this profile. You cannot undo this.", action: "Delete profile", destructive: true, run })
                  open({
                    title: `Delete ${profile.name}?`,
                    description: `Used by ${users.map((client) => client.name).join(", ")}. They get the tools of the profile you choose here, and keep their tokens.`,
                    body: (
                      <Form
                        submit="Move clients and delete"
                        destructive
                        fields={[{ name: "replacement_profile_id", label: "Move clients to", type: "select", required: true, options: profiles.filter((other) => other.id !== profile.id).map((other) => ({ value: other.id, label: other.name })) }]}
                        onSubmit={run}
                      />
                    ),
                  })
                }
                return (
                  <Card key={profile.id}>
                    <CardHeader>
                      <CardTitle>
                        <h2>{profile.name}</h2>
                      </CardTitle>
                      <CardDescription>
                        {plural(active.length, "tool")}, {plural(users.length, "client")}
                      </CardDescription>
                      {!!profile.is_default && (
                        <CardAction>
                          <Badge variant="secondary">Built-in</Badge>
                        </CardAction>
                      )}
                    </CardHeader>
                    <CardContent className="flex flex-1 flex-col justify-between gap-4">
                      <p className="text-sm text-muted-foreground">{servers.length ? servers.join(", ") : "No tools. Clients of this profile cannot call anything."}</p>
                      <div className="flex flex-wrap gap-2">
                        <Button
                          size="sm"
                          onClick={() => open({ title: `Tools of ${profile.name}`, wide: true, body: <Access profile={profile} grants={profile.grants} tools={tools} review={profile.review ?? []} done={() => saved("Access saved.")} /> })}
                        >
                          Edit tools
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() =>
                            open({
                              title: `Copy ${profile.name}`,
                              description: "The copy starts with the same tools.",
                              body: <Form submit="Create copy" fields={nameFields} onSubmit={async (data) => { await v1(`profiles/${profile.id}/clone`, "POST", data); await saved("Profile copied.") }} />,
                            })
                          }
                        >
                          Copy
                        </Button>
                        {!profile.is_default && (
                          <Button size="sm" variant="outline" onClick={remove}>
                            Delete
                          </Button>
                        )}
                      </div>
                    </CardContent>
                  </Card>
                )
              })}
            </div>
          )
        }}
      </Load>
    </>
  )
}

function Access({ profile, grants, tools, review, done }: { profile: Profile; grants: Grant[]; tools: Tool[]; review: { id: string; name: string; reason?: "management" | "import" }[]; done: () => Promise<void> }) {
  const { close } = useDialogs()
  // Unticked by default, so a save from a page that is out of date cannot clear the mark.
  const [confirmReview, setConfirmReview] = useState(false)
  const [selected, setSelected] = useState(() => {
    const byId = new Map(tools.map((tool) => [tool.id, tool]))
    return new Set(grants.filter((grant) => byId.has(grant.tool_id) && matches(grant, byId.get(grant.tool_id)!)).map((grant) => grant.tool_id))
  })
  const [search, setSearch] = useState("")
  const words = search.toLowerCase().trim()
  const servers = useMemo(() => {
    const groups = new Map<string, Tool[]>()
    for (const tool of [...tools].sort((a, b) => a.name.localeCompare(b.name))) groups.set(tool.upstream_id, [...(groups.get(tool.upstream_id) ?? []), tool])
    return [...groups.values()].sort((a, b) => a[0]!.upstream_name.localeCompare(b[0]!.upstream_name))
  }, [tools])
  const available = tools.filter(serverReady)
  const toggle = (items: Tool[], on: boolean) =>
    setSelected((previous) => {
      const next = new Set(previous)
      for (const tool of items) if (on) next.add(tool.id)
      else next.delete(tool.id)
      return next
    })

  if (!tools.length)
    return (
      <EmptyState icon={<SearchIcon />} title="No tools yet" description="Add an MCP server first.">
        <Button asChild onClick={close}>
          <a href="#servers">Go to MCP servers</a>
        </Button>
      </EmptyState>
    )
  const shown = servers.map((all) => ({ all, visible: all.filter((tool) => `${tool.name} ${tool.description} ${tool.upstream_name}`.toLowerCase().includes(words)) })).filter((group) => group.visible.length)

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <InputGroup className="min-w-48 flex-1">
          <InputGroupAddon>
            <SearchIcon />
          </InputGroupAddon>
          <InputGroupInput type="search" aria-label="Search tools" placeholder="Search tools or servers" value={search} onChange={(event) => setSearch(event.target.value)} />
        </InputGroup>
        <Button variant="outline" onClick={() => toggle(available, true)}>
          Select all
        </Button>
        <Button variant="outline" onClick={() => setSelected(new Set())}>
          Clear
        </Button>
      </div>
      {available.length < tools.length && (
        <p className="text-muted-foreground">{plural(tools.length - available.length, "tool is", "tools are")} not enabled yet. Enable them under MCP servers to use them here.</p>
      )}
      {review.length > 0 && (
        <div className="space-y-2 rounded-md border border-warning p-3 text-sm">
          <p>These servers were changed by management or imported. Until you confirm them, management cannot grant their tools. Select their tools, then tick the box.</p>
          <ul className="list-disc pl-5">
            {review.map((server) => (
              <li key={server.id}>
                {showHidden(server.name)} <span className="text-muted-foreground">({server.reason === "import" ? "imported" : "changed by management"})</span>
              </li>
            ))}
          </ul>
          <label className="flex items-center gap-2">
            <Checkbox checked={confirmReview} onCheckedChange={(value) => setConfirmReview(value === true)} />
            I checked these servers
          </label>
        </div>
      )}
      <ul className="divide-y rounded-lg border">
        {shown.map(({ all, visible }) => {
          const server = all[0]!
          const ready = all.filter(serverReady)
          const count = all.filter((tool) => selected.has(tool.id)).length
          return (
            <li key={server.upstream_id} className="flex items-start gap-3 px-3 py-2.5">
              <Checkbox
                className="mt-1"
                aria-label={`All tools of ${server.upstream_name}`}
                disabled={!ready.length && !count}
                checked={count > 0 && count >= ready.length ? true : count ? "indeterminate" : false}
                onCheckedChange={(checked) => toggle(checked === true ? ready : all, checked === true)}
              />
              <details className="group min-w-0 flex-1" open={!!words || servers.length === 1 || undefined}>
                <summary className="flex cursor-pointer list-none items-center gap-2 rounded-sm py-0.5 outline-none focus-visible:ring-3 focus-visible:ring-ring/50 [&::-webkit-details-marker]:hidden">
                  <span className="truncate font-medium">{showHidden(server.upstream_name)}</span>
                  <span className="ml-auto shrink-0 text-muted-foreground tabular-nums">
                    {count} of {all.length}
                  </span>
                  <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-90" aria-hidden="true" />
                </summary>
                <ul className="mt-2 space-y-1">
                  {visible.map((tool) => {
                    const disabled = !serverReady(tool) && !selected.has(tool.id)
                    return (
                      <li key={tool.id}>
                        <label className="flex items-start gap-3 rounded-md px-2 py-1.5 has-enabled:cursor-pointer has-enabled:hover:bg-muted/60">
                          <Checkbox className="mt-0.5" disabled={disabled} checked={selected.has(tool.id)} onCheckedChange={(checked) => toggle([tool], checked === true)} />
                          <span className="min-w-0 flex-1">
                            <span className="block font-medium wrap-anywhere">{showHidden(tool.name)}</span>
                            <span className="block text-xs text-muted-foreground">{disabled ? "Not enabled yet." : showHidden(summarize(tool.description))}</span>
                          </span>
                          <Badge variant="outline">{riskLabels[tool.risk]}</Badge>
                        </label>
                      </li>
                    )
                  })}
                </ul>
              </details>
            </li>
          )
        })}
        {!shown.length && <li className="px-3 py-6 text-center text-muted-foreground">No matching tools.</li>}
      </ul>
      <div className="sticky -bottom-1 flex items-center justify-between gap-2 bg-popover py-2">
        <p role="status" className="text-muted-foreground tabular-nums">
          {plural(selected.size, "tool")} selected
        </p>
        <div className="flex gap-2">
          <Button variant="outline" onClick={close}>
            Cancel
          </Button>
          <ActionButton
            action={async () => {
              if (selected.size > 5000) throw new Error("A profile can hold up to 5,000 tools.")
              const chosen = tools.filter((tool) => selected.has(tool.id))
              await v1(`profiles/${profile.id}/grants`, "PUT", {
                grants: chosen.map((tool) => ({ tool_id: tool.id, connection_id: tool.connection_id ?? null, action_class: tool.risk })),
                ...(confirmReview && review.length ? { confirm_server_ids: review.map((server) => server.id) } : {}),
              })
              await done()
            }}
          >
            Save access
          </ActionButton>
        </div>
      </div>
    </div>
  )
}
