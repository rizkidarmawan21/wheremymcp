import { toast } from "sonner"

import { useDialogs } from "@/components/dialogs"
import { Form, useOwnerFields } from "@/components/form"
import { useOwner } from "@/components/owner"
import { Code, Details, PageHeader, Status } from "@/components/page"
import { SaveSecret } from "@/components/secret"
import { useEmergencyStop } from "@/components/shell"
import { Button } from "@/components/ui/button"
import { api } from "@/lib/api"

function Row({ title, description, status, children }: { title: string; description: string; status?: React.ReactNode; children: React.ReactNode }) {
  return (
    <li className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 px-4 py-4">
      <div className="max-w-prose min-w-0 space-y-1">
        <div className="flex items-center gap-2">
          <h2 className="text-sm font-medium">{title}</h2>
          {status}
        </div>
        <p className="text-sm text-muted-foreground">{description}</p>
      </div>
      {children}
    </li>
  )
}

/** The QR code is parsed as an image, never inserted as markup. */
const qrImage = (svg: string) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`

export function SecurityPage() {
  const { open, close } = useDialogs()
  const { mfa, setMfa, stopped, signOut } = useOwner()
  const ownerFields = useOwnerFields()
  const stop = useEmergencyStop()

  const enable = () =>
    open({
      title: "Set up two-step login",
      description: "Confirm your owner password first.",
      body: (
        <Form
          submit="Continue"
          fields={ownerFields}
          onSubmit={async (data) => {
            const setup = await api<{ secret: string; uri: string; qr_svg?: string }>("/auth/mfa/setup", "POST", { password: data.password })
            open({
              title: "Set up two-step login",
              description: "Scan this with your authenticator app, then enter the code it shows.",
              body: (
                <div className="space-y-4">
                  {setup.qr_svg && <img src={qrImage(setup.qr_svg)} alt="QR code for your authenticator app" className="mx-auto size-48 rounded-lg bg-white p-2" />}
                  <Details summary="Enter the key by hand" open={!setup.qr_svg}>
                    <Code value={setup.secret} copy="Copy key" />
                  </Details>
                  <Form
                    submit="Turn on"
                    fields={[{ name: "totp", label: "Authenticator code", required: true, inputMode: "numeric", autoComplete: "one-time-code" }]}
                    onSubmit={async (code) => {
                      const result = await api<{ recovery_codes: string[] }>("/auth/mfa/enable", "POST", { password: data.password, totp: code.totp })
                      setMfa(true)
                      close()
                      if (result.recovery_codes.length)
                        open({ title: "Save your recovery codes", description: "They are shown only once. Each code works once.", sticky: true, body: <SaveSecret value={result.recovery_codes.join("\n")} copy="Copy codes" /> })
                      toast.success("Two-step login is on.")
                    }}
                  />
                </div>
              ),
            })
          }}
        />
      ),
    })

  return (
    <>
      <PageHeader description="Protect the owner account of this instance." />
      <ul className="divide-y rounded-lg border">
        <Row title="Two-step login" status={mfa ? <Status tone="good">On</Status> : <Status tone="warn">Off</Status>} description="Ask for a code from your authenticator app at login. Required before this instance can be public.">
          {mfa ? (
            <Button
              variant="outline"
              onClick={() =>
                open({
                  title: "Turn off two-step login?",
                  description: "Your password alone will then be enough. Your recovery codes stop working and are deleted. You log in again afterwards.",
                  body: (
                    <Form
                      submit="Turn off"
                      destructive
                      fields={ownerFields}
                      onSubmit={async (data) => {
                        await api("/auth/mfa/disable", "POST", data)
                        setMfa(false)
                        close()
                        signOut()
                        toast.success("Two-step login is off.")
                      }}
                    />
                  ),
                })
              }
            >
              Turn off
            </Button>
          ) : (
            <Button onClick={enable}>Set up</Button>
          )}
        </Row>
        <Row title="Password" description="There is no reset by email. If you lose the password and all recovery codes, you cannot get back in.">
          <Button
            variant="outline"
            onClick={() =>
              open({
                title: "Change password",
                description: "You log in again afterwards.",
                body: (
                  <Form
                    submit="Change password"
                    fields={[...ownerFields, { name: "new_password", label: "New password", type: "password", required: true, minLength: 8, maxLength: 256, autoComplete: "new-password", hint: "At least 8 characters, with lowercase, uppercase, a number and a symbol." }]}
                    onSubmit={async (data) => {
                      const result = await api<{ reauthenticate?: boolean }>("/auth/password", "POST", data)
                      close()
                      toast.success("Password changed.")
                      if (result.reauthenticate) signOut()
                    }}
                  />
                ),
              })
            }
          >
            Change password
          </Button>
        </Row>
        <Row title="Recovery codes" description="Use one to log in when your authenticator is not available. New codes replace all old ones.">
          <Button
            variant="outline"
            onClick={() =>
              open({
                title: "Create new recovery codes?",
                description: "All your earlier codes stop working.",
                body: (
                  <Form
                    submit="Create new codes"
                    fields={ownerFields}
                    onSubmit={async (data) => {
                      const result = await api<{ recovery_codes: string[] }>("/auth/recovery-codes", "POST", data)
                      open({ title: "Save your recovery codes", description: "They are shown only once. Each code works once.", sticky: true, body: <SaveSecret value={result.recovery_codes.join("\n")} copy="Copy codes" /> })
                    }}
                  />
                ),
              })
            }
          >
            New codes
          </Button>
        </Row>
        <Row title="Gateway" status={stopped ? <Status tone="bad">Stopped</Status> : <Status tone="good">Running</Status>} description="Stop every tool call at once if something looks wrong. Stopping also stops changes made through management; reads still work.">
          <Button variant={stopped ? "default" : "destructive"} onClick={() => stop(!stopped)}>
            {stopped ? "Resume gateway" : "Stop gateway"}
          </Button>
        </Row>
      </ul>
    </>
  )
}
