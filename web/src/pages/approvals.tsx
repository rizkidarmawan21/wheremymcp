import { StampIcon } from "lucide-react"

import { useDialogs } from "@/components/dialogs"
import { Form } from "@/components/form"
import { EmptyState, Load, PageHeader } from "@/components/page"
import { SaveSecret } from "@/components/secret"
import { Card, CardContent } from "@/components/ui/card"
import { useQuery, v1 } from "@/lib/api"
import { serverReady, type Client, type Server, type Tool } from "@/lib/types"

export function ApprovalsPage() {
  const { open } = useDialogs()
  const query = useQuery(async () => {
    const [clients, tools, servers] = await Promise.all([v1<{ clients: Client[] }>("clients"), v1<{ tools: Tool[] }>("tools"), v1<{ upstreams: Server[] }>("upstreams")])
    const direct = new Set(servers.upstreams.filter((server) => server.write_policy === "allow").map((server) => server.id))
    return {
      clients: clients.clients.filter((client) => client.status === "active"),
      tools: tools.tools.filter((tool) => serverReady(tool) && (tool.risk === "delete" || (tool.risk === "write" && !direct.has(tool.upstream_id)))),
    }
  })
  return (
    <>
      <PageHeader title="Approvals" description="Allow one exact call that an agent may not make on its own. Delete tools always need this; write tools do unless their server lets them run directly." />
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
                      description: "Give this ID to the agent. It must send it as wheremymcp_approval_id in the _meta field of the call.",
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
    </>
  )
}
