import { CableIcon } from "lucide-react"

import { useDialogs } from "@/components/dialogs"
import { Form } from "@/components/form"
import { useOwner } from "@/components/owner"
import { SaveSecret } from "@/components/secret"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { api } from "@/lib/api"

function AuthCard({ title, description, children }: { title: string; description: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="space-y-6">
      <div className="flex items-center justify-center gap-2 font-semibold">
        <CableIcon className="size-5" aria-hidden="true" />
        WhereMyMCP
      </div>
      <Card>
        <CardHeader>
          <CardTitle>
            <h1>{title}</h1>
          </CardTitle>
          <CardDescription>{description}</CardDescription>
        </CardHeader>
        <CardContent>{children}</CardContent>
      </Card>
    </div>
  )
}

export function Claim({ onDone }: { onDone: () => Promise<void> }) {
  const { open } = useDialogs()
  return (
    <AuthCard
      title="Set up this instance"
      description="Create the owner account with the one-time setup token. It expires 30 minutes after it was created."
    >
      <Form
        submit="Create owner account"
        fields={[
          {
            name: "setup_token",
            label: "Setup token",
            type: "password",
            required: true,
            hint: (
              <>
                With Docker: <code className="font-mono text-xs wrap-anywhere">docker compose exec hub cat /secrets/bootstrap.token</code>
              </>
            ),
          },
          {
            name: "password",
            label: "Owner password",
            type: "password",
            required: true,
            minLength: 8,
            maxLength: 256,
            autoComplete: "new-password",
            hint: "At least 8 characters, with lowercase, uppercase, a number and a symbol.",
          },
        ]}
        onSubmit={async (data) => {
          const result = await api<{ recovery_codes: string[] }>("/setup/claim", "POST", data)
          await onDone()
          open({
            title: "Save your recovery codes",
            description: "They are shown only once. Each code works once if you lose your authenticator.",
            sticky: true,
            body: <SaveSecret value={result.recovery_codes.join("\n")} copy="Copy codes" />,
          })
        }}
      />
    </AuthCard>
  )
}

export function Login({ onDone }: { onDone: () => Promise<void> }) {
  const { mfa } = useOwner()
  return (
    <AuthCard title="Log in" description="Enter the owner password for this instance.">
      <Form
        submit="Log in"
        fields={[
          { name: "password", label: "Owner password", type: "password", required: true, autoComplete: "current-password" },
          ...(mfa
            ? [
                {
                  name: "method",
                  label: "Second step",
                  type: "select" as const,
                  options: [
                    { value: "totp", label: "Authenticator code" },
                    { value: "recovery", label: "Recovery code" },
                  ],
                },
                { name: "totp", label: "Authenticator code", required: true, inputMode: "numeric" as const, autoComplete: "one-time-code", when: (values: Record<string, unknown>) => values.method === "totp" },
                { name: "recovery_code", label: "Recovery code", type: "password" as const, required: true, when: (values: Record<string, unknown>) => values.method === "recovery" },
              ]
            : []),
        ]}
        onSubmit={async ({ method: _method, ...data }) => {
          await api("/auth/session", "POST", data)
          await onDone()
        }}
      />
    </AuthCard>
  )
}
