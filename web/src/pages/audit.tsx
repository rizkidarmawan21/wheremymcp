import { useState } from "react"
import { ActivityIcon, FilterIcon } from "lucide-react"

import { useDialogs } from "@/components/dialogs"
import { Form, type FieldSpec } from "@/components/form"
import { ActionButton, EmptyState, Load, PageHeader, ReloadButton, Status } from "@/components/page"
import { Button } from "@/components/ui/button"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { useQuery, v1 } from "@/lib/api"
import { formatDate } from "@/lib/format"
import type { AuditEvent, Client, Profile, Server, Tool } from "@/lib/types"

export function outcomeStatus(event: AuditEvent) {
  if (["success", "ok"].includes(event.outcome)) return <Status tone="good">Success</Status>
  if (["denied", "deny"].includes(event.outcome)) return <Status tone="warn">Denied</Status>
  if (["failure", "error"].includes(event.outcome)) return <Status tone="bad">Failed</Status>
  return <Status tone="warn">{event.outcome || "Unknown"}</Status>
}

const filterFields: FieldSpec[] = [
  { name: "action", label: "Action", placeholder: "tool.call" },
  { name: "outcome", label: "Result", type: "select", options: [
    { value: "", label: "Any" },
    { value: "success", label: "Tool call succeeded" },
    { value: "failure", label: "Tool call failed" },
    { value: "denied", label: "Tool call denied" },
    { value: "ok", label: "Other action succeeded" },
    { value: "deny", label: "Other action or login denied" },
  ] },
  { name: "principal", label: "Client ID", hint: "Or owner." },
  { name: "resource", label: "Tool or item ID" },
  { name: "profile_id", label: "Profile ID" },
  { name: "account_id", label: "Account ID" },
  { name: "account_alias", label: "Account name", maxLength: 80, hint: "The name it had at that time." },
  { name: "from", label: "From", type: "datetime-local" },
  { name: "to", label: "Until", type: "datetime-local" },
]

export function AuditPage() {
  const { open, close } = useDialogs()
  const [filters, setFilters] = useState<Record<string, string>>({})
  const count = Object.keys(filters).length
  const edit = () =>
    open({
      title: "Filter the audit log",
      body: (
        <Form
          submit="Apply"
          fields={filterFields.map((field) => ({ ...field, value: filters[field.name] }))}
          onSubmit={async (data) => {
            setFilters(data)
            close()
          }}
        />
      ),
    })
  return (
    <>
      <PageHeader description="Who did what, and whether it was allowed. Arguments and results are never recorded.">
        {count > 0 && (
          <Button variant="ghost" onClick={() => setFilters({})}>
            Clear filters
          </Button>
        )}
        <Button variant="outline" onClick={edit}>
          <FilterIcon />
          {count ? `Filters (${count})` : "Filter"}
        </Button>
      </PageHeader>
      <Events key={JSON.stringify(filters)} filters={filters} />
    </>
  )
}

function Events({ filters }: { filters: Record<string, string> }) {
  const [older, setOlder] = useState<{ events: AuditEvent[]; cursor: string | null } | null>(null)
  const page = (cursor?: string) => {
    const params = new URLSearchParams({ limit: "50", ...filters, ...(cursor ? { cursor } : {}) })
    for (const key of ["from", "to"]) if (filters[key]) params.set(key, String(new Date(filters[key]).getTime()))
    return v1<{ events: AuditEvent[]; next_cursor: string | null }>(`audit?${params}`)
  }
  const query = useQuery(async () => {
    const [first, clients, tools, servers, profiles] = await Promise.all([
      page(),
      v1<{ clients: Client[] }>("clients"),
      v1<{ tools: Tool[] }>("tools"),
      v1<{ upstreams: Server[] }>("upstreams"),
      v1<{ profiles: Profile[] }>("profiles"),
    ])
    setOlder(null)
    const clientNames = new Map<string, string>(clients.clients.map((client) => [client.id, client.name] as const))
    const names = new Map<string, string>([
      ...clientNames,
      ...tools.tools.map((tool) => [tool.id, tool.gateway_name] as const),
      ...[...servers.upstreams, ...profiles.profiles].map((item) => [item.id, item.name] as const),
    ])
    return { ...first, names, clientNames }
  })
  return (
    <Load query={query}>
      {({ events, next_cursor, names, clientNames }) => {
        const rows = [...events, ...(older?.events ?? [])]
        const cursor = older ? older.cursor : next_cursor
        if (!rows.length) return <EmptyState icon={<ActivityIcon />} title="Nothing here" description="No recorded event matches." />
        return (
          <div className="space-y-3">
            <div className="overflow-hidden rounded-lg border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Event</TableHead>
                    <TableHead>Result</TableHead>
                    <TableHead className="hidden sm:table-cell">Who</TableHead>
                    <TableHead className="hidden md:table-cell">Details</TableHead>
                    <TableHead className="hidden text-right lg:table-cell">Duration</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map((event) => (
                    <TableRow key={event.id}>
                      <TableCell>
                        <p>{event.action}</p>
                        <p className="text-xs text-muted-foreground">{formatDate(event.ts)}</p>
                      </TableCell>
                      <TableCell>{outcomeStatus(event)}</TableCell>
                      <TableCell className="hidden max-w-40 truncate sm:table-cell" title={event.principal}>
                        {clientNames.has(event.principal) ? `Client: ${clientNames.get(event.principal)}` : event.principal}
                      </TableCell>
                      <TableCell className="hidden max-w-72 md:table-cell">
                        <p className="truncate" title={event.resource}>
                          {names.get(event.resource) ?? event.resource}
                        </p>
                        <p className="truncate text-xs text-muted-foreground">{[event.detail, event.account_alias].filter(Boolean).join(", ")}</p>
                      </TableCell>
                      <TableCell className="hidden text-right tabular-nums lg:table-cell">{event.latency_ms === null ? "" : `${event.latency_ms} ms`}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
            <div className="flex gap-2">
              {cursor && (
                <ActionButton
                  variant="outline"
                  action={async () => {
                    const next = await page(cursor)
                    setOlder({ events: [...(older?.events ?? []), ...next.events], cursor: next.next_cursor })
                  }}
                >
                  Load older events
                </ActionButton>
              )}
              <ReloadButton query={query} />
            </div>
          </div>
        )
      }}
    </Load>
  )
}
