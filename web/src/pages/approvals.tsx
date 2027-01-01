import { useEffect, useRef, useState } from "react"
import { StampIcon } from "lucide-react"

import { useDialogs } from "@/components/dialogs"
import { Form } from "@/components/form"
import { ActionButton, Code, Details, EmptyState, Load, PageHeader, showHidden } from "@/components/page"
import { SaveSecret } from "@/components/secret"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { useQuery, v1 } from "@/lib/api"
import { formatAgo } from "@/lib/format"
import { serverReady, type Client, type PendingCall, type Server, type Tool } from "@/lib/types"

type ManagementCall = {
  id: string
  requester: string
  operation: string
  target: string
  status: "waiting" | "approved"
  created_at: number
  expires_at: number
}

// What each management operation does, in the owner's words. No secret is ever shown here.
const managementWhat: Record<string, string> = {
  server_delete: "Delete an MCP server, with its tools, grants and pending approvals.",
  profile_delete: "Delete an access profile and its grants.",
  client_create: "Create an agent client with a new token. The token is shown only to the requesting agent, once.",
  client_rotate: "Replace an agent client's token. The old token stops working at once. The new one is shown only to the requesting agent, once.",
  client_revoke: "Revoke an agent client. Its token stops working at once.",
}
const managementTitle: Record<string, string> = {
  server_delete: "Delete MCP server",
  profile_delete: "Delete profile",
  client_create: "Create agent client",
  client_rotate: "Rotate agent client token",
  client_revoke: "Revoke agent client",
}

export function ApprovalsPage() {
  return (
    <>
      <PageHeader description="Calls that an agent may not make on its own wait here. Write and delete tools do, unless their server lets them run directly." />
      <WaitingCalls />
      <Details summary="Approve a call by hand">
        <ManualApproval />
      </Details>
    </>
  )
}

const refreshMs = 3000

function WaitingCalls() {
  const query = useQuery(async () => v1<{ requests: PendingCall[]; management: ManagementCall[] }>("approvals/pending"), { quiet: true })
  const { reload } = query
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>
    let stopped = false
    const next = () => {
      timer = setTimeout(async () => {
        if (document.visibilityState === "visible") await reload()
        if (!stopped) next()
      }, refreshMs)
    }
    next()
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }, [reload])
  // A call that leaves the list keeps its place, so no button moves under the pointer onto another call.
  const seen = useRef(new Map<string, PendingCall>())
  const [decided, setDecided] = useState<Record<string, string>>({})
  const calls = query.data?.requests ?? []
  const managed = query.data?.management ?? []
  for (const call of calls) seen.current.set(call.id, call)
  const waiting = new Set(calls.map((call) => call.id))

  const decide = async (call: PendingCall, action: "approve" | "reject") => {
    await v1(`approvals/pending/${call.id}/${action}`, "POST")
    setDecided((previous) => ({
      ...previous,
      [call.id]: action === "approve" ? "Approved. Ask the agent to repeat the same call within 5 minutes." : "Rejected.",
    }))
    await reload()
  }

  const decideManagement = async (call: ManagementCall, action: "approve" | "reject") => {
    await v1(`management/approvals/${call.id}/${action}`, "POST")
    setDecided((previous) => ({
      ...previous,
      [call.id]: action === "approve" ? "Approved. Ask the agent to repeat the same call within 5 minutes." : "Rejected.",
    }))
    await reload()
  }

  return (
    <Load query={query}>
      {() => (
        <div className="max-w-3xl space-y-4" aria-live="polite">
          {query.error && (
            <Alert variant="destructive">
              <AlertDescription>This list is not refreshing: {query.error.message}</AlertDescription>
            </Alert>
          )}
          {managed.map((call) => {
            const open = call.status === "waiting" && !decided[call.id]
            return (
              <Card key={call.id} role="group" aria-label={showHidden(`${managementTitle[call.operation] ?? call.operation}: ${call.target}`)}>
                <CardHeader>
                  <CardTitle className="flex flex-wrap items-center gap-2 wrap-anywhere">
                    {managementTitle[call.operation] ?? call.operation}: {showHidden(call.target)}
                    <Badge variant="destructive">Management</Badge>
                  </CardTitle>
                  <CardDescription className="wrap-anywhere">
                    From {showHidden(call.requester)}, {formatAgo(call.created_at)}
                  </CardDescription>
                </CardHeader>
                <CardContent className="space-y-3">
                  <p className="text-sm">{managementWhat[call.operation] ?? "A management change."}</p>
                  {open ? (
                    <div className="flex flex-wrap justify-end gap-2">
                      <ActionButton variant="outline" action={() => decideManagement(call, "reject")}>
                        Reject
                      </ActionButton>
                      <ActionButton variant="destructive" action={() => decideManagement(call, "approve")}>
                        Approve
                      </ActionButton>
                    </div>
                  ) : (
                    <p className="text-sm text-muted-foreground">{decided[call.id] ?? "No longer waiting. It expired or was decided elsewhere."}</p>
                  )}
                </CardContent>
              </Card>
            )
          })}
          {seen.current.size === 0 && managed.length === 0 && (
            <EmptyState
              icon={<StampIcon />}
              title="No call is waiting"
              description="When an agent makes a call that needs your approval, it appears here by itself."
            />
          )}
          {[...seen.current.values()].map((call) => {
            const open = waiting.has(call.id) && !decided[call.id]
            return (
              <Card key={call.id} role="group" aria-label={showHidden(`${call.client}: ${call.server} ${call.tool}`)}>
                <CardHeader>
                  <CardTitle className="flex flex-wrap items-center gap-2 wrap-anywhere">
                    {showHidden(call.server)}: {showHidden(call.tool)}
                    <Badge variant={call.risk === "delete" ? "destructive" : "outline"}>{call.risk === "delete" ? "Delete" : "Write"}</Badge>
                  </CardTitle>
                  <CardDescription className="wrap-anywhere">
                    From {showHidden(call.client)}, {formatAgo(call.created_at)}
                  </CardDescription>
                </CardHeader>
                <CardContent className="space-y-3">
                  <Code value={call.arguments} full />
                  {call.redacted && <p className="text-sm text-warning">Some values look like secrets and are shown as [HIDDEN]. The call sends the real values.</p>}
                  {open && call.by_hand && (
                    <p className="text-sm">This delete call has hidden values, so it cannot be approved here. Check them with the agent, then use Approve a call by hand below, or reject it.</p>
                  )}
                  {open ? (
                    <div className="flex flex-wrap justify-end gap-2">
                      <ActionButton variant="outline" action={() => decide(call, "reject")}>
                        Reject
                      </ActionButton>
                      {!call.by_hand && (
                        <ActionButton variant={call.risk === "delete" ? "destructive" : "default"} action={() => decide(call, "approve")}>
                          Approve
                        </ActionButton>
                      )}
                    </div>
                  ) : (
                    <p className="text-sm text-muted-foreground">{decided[call.id] ?? "No longer waiting. It expired, was decided elsewhere or access changed."}</p>
                  )}
                </CardContent>
              </Card>
            )
          })}
        </div>
      )}
    </Load>
  )
}

function ManualApproval() {
  const { open } = useDialogs()
  const query = useQuery(async () => {
    const [clients, tools, servers] = await Promise.all([v1<{ clients: Client[] }>("clients"), v1<{ tools: Tool[] }>("tools"), v1<{ upstreams: Server[] }>("upstreams")])
    const direct = new Set(servers.upstreams.filter((server) => server.write_policy === "allow").map((server) => server.id))
    return {
      clients: clients.clients.filter((client) => client.status === "active"),
      tools: tools.tools.filter((tool) => serverReady(tool) && ((tool.risk === "delete" || tool.risk === "write") && !direct.has(tool.upstream_id))),
    }
  })
  return (
    <Load query={query}>
      {({ clients, tools }) =>
        clients.length && tools.length ? (
          <Card className="max-w-2xl">
            <CardContent>
              <Form
                submit="Approve this call"
                fields={[
                  { name: "client_id", label: "Client", type: "select", required: true, options: clients.map((client) => ({ value: client.id, label: client.name })) },
                  { name: "tool_id", label: "Tool", type: "select", required: true, options: tools.map((tool) => ({ value: tool.id, label: `${tool.upstream_name}: ${tool.name}` })) },
                  { name: "arguments", label: "Arguments (JSON)", type: "json", required: true, value: {}, hint: "Copy them from the agent. The approval works only for exactly these values." },
                  { name: "ttl_seconds", label: "Valid for (seconds)", type: "number", required: true, value: 120, min: 1, max: 300 },
                ]}
                onSubmit={async (data) => {
                  if (!data.arguments || typeof data.arguments !== "object" || Array.isArray(data.arguments)) throw new Error("Arguments must be a JSON object.")
                  const { approval_id } = await v1<{ approval_id: string }>("approvals", "POST", data)
                  open({
                    title: "Call approved",
                    description: "Ask the agent to repeat the call. A client that sends IDs can pass this one as wheremymcp_approval_id in the _meta field.",
                    sticky: true,
                    body: <SaveSecret value={approval_id} copy="Copy ID" />,
                  })
                }}
              />
            </CardContent>
          </Card>
        ) : (
          <EmptyState
            icon={<StampIcon />}
            title="Nothing needs approval"
            description={clients.length ? "No enabled tool needs approval for each call." : "Connect an agent first."}
          />
        )
      }
    </Load>
  )
}
