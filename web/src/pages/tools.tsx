import { useState } from "react"
import { SearchIcon, WrenchIcon } from "lucide-react"
import { toast } from "sonner"

import { useDialogs } from "@/components/dialogs"
import { Form } from "@/components/form"
import { Code, Details, EmptyState, HiddenNotice, Load, PageHeader, ReloadButton, Status, showHidden } from "@/components/page"
import { Button } from "@/components/ui/button"
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { ApiError, useQuery, v1 } from "@/lib/api"
import { summarize } from "@/lib/format"
import { drifted, type Tool } from "@/lib/types"

export const riskLabels = { read: "Read", write: "Write", delete: "Delete", unreviewed: "Not reviewed" }
const pageSize = 50

export function ToolStatus({ tool }: { tool: Tool }) {
  if (drifted(tool)) return <Status tone="warn">Changed</Status>
  if (!tool.enabled) return <Status tone="neutral">Off</Status>
  return tool.upstream_status === "active" ? <Status tone="good">Enabled</Status> : <Status tone="warn">Server off</Status>
}

export function ToolsPage() {
  const { open } = useDialogs()
  const query = useQuery(async () => (await v1<{ tools: Tool[] }>("tools")).tools)
  const [search, setSearch] = useState("")
  const [server, setServer] = useState("")
  const [state, setState] = useState("")
  const [visible, setVisible] = useState(pageSize)

  return (
    <>
      <PageHeader description="Check what each tool does, and correct how it is classified if a server describes it wrong.">
        <ReloadButton query={query} />
      </PageHeader>
      <Load query={query}>
        {(tools) => {
          if (!tools.length)
            return (
              <EmptyState icon={<WrenchIcon />} title="No tools yet" description="Tools appear here after you add an MCP server.">
                <Button asChild>
                  <a href="#servers">Go to MCP servers</a>
                </Button>
              </EmptyState>
            )
          const words = search.toLowerCase().trim()
          const matching = tools.filter(
            (tool) =>
              (!server || tool.upstream_id === server) &&
              (!state || (state === "changed" ? drifted(tool) : state === "enabled" ? !!tool.enabled : !tool.enabled)) &&
              `${tool.name} ${tool.gateway_name} ${tool.description}`.toLowerCase().includes(words)
          )
          const servers = [...new Map(tools.map((tool) => [tool.upstream_id, tool.upstream_name]))]
          const reset = () => setVisible(pageSize)
          return (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <InputGroup className="w-full sm:w-64">
                  <InputGroupAddon>
                    <SearchIcon />
                  </InputGroupAddon>
                  <InputGroupInput type="search" aria-label="Search tools" placeholder="Search tools" value={search} onChange={(event) => { setSearch(event.target.value); reset() }} />
                </InputGroup>
                <NativeSelect aria-label="Server" value={server} onChange={(event) => { setServer(event.target.value); reset() }}>
                  <NativeSelectOption value="">All servers</NativeSelectOption>
                  {servers.map(([id, name]) => (
                    <NativeSelectOption key={id} value={id}>
                      {name}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
                <NativeSelect aria-label="State" value={state} onChange={(event) => { setState(event.target.value); reset() }}>
                  <NativeSelectOption value="">Any state</NativeSelectOption>
                  <NativeSelectOption value="enabled">Enabled</NativeSelectOption>
                  <NativeSelectOption value="off">Off</NativeSelectOption>
                  <NativeSelectOption value="changed">Changed since enabled</NativeSelectOption>
                </NativeSelect>
                <p role="status" className="ml-auto text-sm text-muted-foreground tabular-nums">
                  {matching.length} of {tools.length}
                </p>
              </div>
              {matching.length ? (
                <div className="overflow-hidden rounded-lg border">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Tool</TableHead>
                        <TableHead className="hidden md:table-cell">Server</TableHead>
                        <TableHead className="hidden sm:table-cell">Type</TableHead>
                        <TableHead>State</TableHead>
                        <TableHead className="w-10">
                          <span className="sr-only">Actions</span>
                        </TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {matching.slice(0, visible).map((tool) => (
                        <TableRow key={tool.id}>
                          <TableCell className="max-w-44 sm:max-w-96">
                            <p className="truncate font-medium">{showHidden(tool.name)}</p>
                            <p className="truncate text-xs text-muted-foreground">{showHidden(summarize(tool.description))}</p>
                          </TableCell>
                          <TableCell className="hidden md:table-cell">{showHidden(tool.upstream_name)}</TableCell>
                          <TableCell className="hidden sm:table-cell">{riskLabels[tool.risk]}</TableCell>
                          <TableCell>
                            <ToolStatus tool={tool} />
                          </TableCell>
                          <TableCell>
                            <Button
                              size="sm"
                              variant="outline"
                              aria-label={`Review ${tool.name}`}
                              onClick={() => open({ title: showHidden(tool.name), description: showHidden(tool.upstream_name), wide: true, body: <Review tool={tool} done={query.reload} /> })}
                            >
                              Review
                            </Button>
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              ) : (
                <EmptyState icon={<SearchIcon />} title="No matching tools" description="Try another word or clear the filters." />
              )}
              {matching.length > visible && (
                <Button variant="outline" onClick={() => setVisible(visible + pageSize)}>
                  Show {Math.min(pageSize, matching.length - visible)} more
                </Button>
              )}
            </div>
          )
        }}
      </Load>
    </>
  )
}

function Review({ tool, done }: { tool: Tool; done: () => Promise<void> }) {
  const { close } = useDialogs()
  const changed = drifted(tool)
  const current = { description: tool.description, input_schema: tool.input_schema, annotations: tool.annotations }
  const save = async (enabled: boolean, risk: string) => {
    try {
      await v1(`tools/${tool.id}/approve`, "POST", { risk, enabled, fingerprint: tool.fingerprint })
    } catch (error) {
      // The server changed the tool after this dialog opened. Nothing was enabled; the owner must review the new version.
      if (error instanceof ApiError && error.status === 409 && error.message.startsWith("tool_changed_since_review")) {
        close()
        toast.error(`${tool.name} changed after you opened it, so nothing was saved. The list is reloaded; open Review again to see the current version.`)
        await done()
        return
      }
      throw error
    }
    close()
    toast.success(enabled ? `${tool.name} is enabled.` : `${tool.name} is off.`)
    await done()
  }
  return (
    <div className="space-y-5">
      <p className="wrap-anywhere whitespace-pre-line">{showHidden(tool.description) || "No description supplied."}</p>
      <HiddenNotice text={tool.description} />
      {changed && (
        <div className="space-y-3 rounded-lg border border-warning/40 p-3">
          <p className="font-medium">This tool changed after you enabled it</p>
          <p className="text-muted-foreground">Agents cannot use it until you enable the current version.</p>
          {tool.previous_metadata ? (
            <div className="grid gap-3 md:grid-cols-2">
              <div className="space-y-1.5">
                <p>Enabled version</p>
                <Code value={tool.previous_metadata} />
              </div>
              <div className="space-y-1.5">
                <p>Current version</p>
                <Code value={current} />
              </div>
            </div>
          ) : (
            <p className="text-muted-foreground">The enabled version was not kept, so check the current one below.</p>
          )}
        </div>
      )}
      <Details summary="Technical details">
        <dl className="grid gap-x-4 gap-y-1 sm:grid-cols-[auto_1fr]">
          <dt className="text-muted-foreground">Name for agents</dt>
          <dd className="font-mono text-xs/5 wrap-anywhere">{tool.gateway_name}</dd>
          <dt className="text-muted-foreground">Fingerprint</dt>
          <dd className="font-mono text-xs/5 wrap-anywhere">{tool.fingerprint}</dd>
        </dl>
        <Code value={{ input_schema: tool.input_schema, annotations: tool.annotations }} />
      </Details>
      <Form
        submit={tool.enabled ? "Save" : "Enable tool"}
        fields={[
          {
            name: "risk",
            label: "What this tool does",
            type: "select",
            required: true,
            value: tool.risk === "unreviewed" ? "" : tool.risk,
            options: [
              ...(tool.risk === "unreviewed" ? [{ value: "", label: "Choose one" }] : []),
              { value: "read", label: "Read: searches, lists or shows data" },
              { value: "write", label: "Write: creates, changes, sends or runs something" },
              { value: "delete", label: "Delete: removes data" },
            ],
            hint: "Changing the type removes this tool from profiles until you add it again.",
          },
        ]}
        onSubmit={({ risk }) => save(true, risk)}
        footer={
          !!tool.enabled && (
            <Button type="button" variant="outline" onClick={() => void save(false, tool.risk).catch((error: Error) => toast.error(error.message))}>
              Turn off
            </Button>
          )
        }
      />
    </div>
  )
}
