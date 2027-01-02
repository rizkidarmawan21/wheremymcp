import { toast } from "sonner"

import { Form, useOwnerFields } from "@/components/form"
import { ActionButton, Code, Details, Load, PageHeader, ReloadButton } from "@/components/page"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { useState } from "react"

import { useQuery, v1 } from "@/lib/api"

export function SettingsPage() {
  const ownerFields = useOwnerFields()
  // Bumped after a save, so the form starts again empty: no token, chat ID or password stays on screen.
  const [formKey, setFormKey] = useState(0)
  const query = useQuery(async () => {
    const [settings, diagnostics, alerts] = await Promise.all([v1("settings"), v1("system/diagnostics"), v1("alerts")])
    return { settings, diagnostics, alerts }
  })
  return (
    <>
      <PageHeader description="Everything else is set in the environment before the instance starts.">
        <ReloadButton query={query} />
      </PageHeader>
      <Load query={query}>
        {({ settings, diagnostics, alerts }) => (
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
                  <h2>Alerts</h2>
                </CardTitle>
                <CardDescription>Send a message to your own Telegram bot when something sensitive happens. Off by default.</CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <p className="text-sm text-muted-foreground">
                  {alerts.configured
                    ? "A bot token and chat ID are saved. They are stored encrypted and never shown again. Enter new ones to replace them."
                    : "No bot is set up yet. Create one with @BotFather, send it a message, then enter its token and your chat ID."}
                </p>
                <Form
                  key={formKey}
                  submit="Save alerts"
                  fields={[
                    { name: "enabled", label: "Send alerts", type: "switch", value: alerts.enabled },
                    { name: "token", label: "Bot token", type: "password", autoComplete: "off", hint: "Leave empty to keep the saved token." },
                    { name: "chat_id", label: "Chat ID", type: "text", autoComplete: "off", hint: "Leave empty to keep the saved chat ID." },
                    ...ownerFields,
                  ]}
                  onSubmit={async ({ enabled, token, chat_id, password, totp }) => {
                    if (token && !chat_id) throw new Error("Enter the chat ID too. Alerts need the bot token and the chat ID together.")
                    if (chat_id && !token && !alerts.configured) throw new Error("Enter the bot token too. Alerts need the bot token and the chat ID together.")
                    await v1("alerts", "PUT", { enabled, telegram: token || chat_id ? { token, chat_id } : undefined, password, totp })
                    toast.success(enabled ? "Alerts saved." : "Alerts turned off.")
                    await query.reload()
                    setFormKey((key) => key + 1)
                  }}
                />
                <ActionButton variant="outline" disabled={!alerts.configured} action={() => v1("alerts/test", "POST")} success="Test message sent.">
                  Send test
                </ActionButton>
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
