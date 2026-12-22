import { toast } from "sonner"

import { Form } from "@/components/form"
import { Code, Details, Load, PageHeader, ReloadButton } from "@/components/page"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { useQuery, v1 } from "@/lib/api"

export function SettingsPage() {
  const query = useQuery(async () => {
    const [settings, diagnostics] = await Promise.all([v1("settings"), v1("system/diagnostics")])
    return { settings, diagnostics }
  })
  return (
    <>
      <PageHeader description="Everything else is set in the environment before the instance starts.">
        <ReloadButton query={query} />
      </PageHeader>
      <Load query={query}>
        {({ settings, diagnostics }) => (
          <div className="grid items-start gap-6 lg:grid-cols-2">
            <Card>
              <CardHeader>
                <CardTitle>
                  <h2>Audit log</h2>
                </CardTitle>
              </CardHeader>
              <CardContent>
                <Form
                  submit="Save"
                  fields={[{ name: "audit_retention_days", label: "Keep events for (days)", type: "number", required: true, min: 1, max: 365, value: settings.audit_retention_days }]}
                  onSubmit={async (data) => {
                    await v1("settings", "PATCH", data)
                    toast.success("Settings saved.")
                  }}
                />
              </CardContent>
            </Card>
            <Card>
              <CardHeader>
                <CardTitle>
                  <h2>This instance</h2>
                </CardTitle>
                <CardDescription>
                  {diagnostics.public_mode
                    ? "Public: it expects HTTPS from your reverse proxy, and cannot check the proxy's certificate itself."
                    : ["127.0.0.1", "localhost", "[::1]"].includes(new URL(diagnostics.origin).hostname)
                      ? "Local: it answers over plain HTTP on this machine only. Do not expose its port directly."
                      : "Private network: it answers over plain HTTP, so the network itself must encrypt traffic, as a WireGuard VPN does."}
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-2 text-sm">
                  {[
                    ["Address", diagnostics.origin],
                    ["Version", diagnostics.version],
                    ["Database", diagnostics.sqlite_integrity === "ok" ? `Healthy, schema ${diagnostics.schema_version}` : diagnostics.sqlite_integrity],
                    ["Trusted proxies", diagnostics.trusted_proxy_count],
                  ].map(([label, value]) => (
                    <div key={label} className="contents">
                      <dt className="text-muted-foreground">{label}</dt>
                      <dd className="wrap-anywhere">{value}</dd>
                    </div>
                  ))}
                </dl>
                <Details summary="All diagnostics">
                  <Code value={{ ...diagnostics, settings }} copy="Copy diagnostics" />
                </Details>
              </CardContent>
            </Card>
          </div>
        )}
      </Load>
    </>
  )
}
