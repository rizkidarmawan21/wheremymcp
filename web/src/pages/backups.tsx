import { ArchiveIcon, DownloadIcon, PlusIcon, UploadIcon } from "lucide-react"
import { useState } from "react"
import { toast } from "sonner"

import { useDialogs } from "@/components/dialogs"
import { Form, useOwnerFields } from "@/components/form"
import { ActionButton, Code, Details, EmptyState, Load, PageHeader } from "@/components/page"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { downloadBackup, saveFile, useQuery, v1 } from "@/lib/api"
import { formatBytes, formatDate } from "@/lib/format"

interface Backup {
  name: string
  created_at: number
  size: number
}

export function BackupsPage() {
  const { open, close } = useDialogs()
  const ownerFields = useOwnerFields()
  const query = useQuery(async () => (await v1<{ backups: Backup[] }>("backups")).backups.sort((a, b) => b.created_at - a.created_at))
  const create = () =>
    open({
      title: "Create a backup",
      description: "The backup is encrypted with your master key. Without that key it cannot be restored, so keep the key somewhere else.",
      body: (
        <Form
          submit="Create backup"
          fields={ownerFields}
          onSubmit={async (data) => {
            await v1("backup/create", "POST", data)
            close()
            toast.success("Backup created.")
            await query.reload()
          }}
        />
      ),
    })
  return (
    <>
      <PageHeader description="A full, encrypted copy of this instance. Restore one from the command line.">
        <Button onClick={create}>
          <PlusIcon />
          Create backup
        </Button>
      </PageHeader>
      <Load query={query}>
        {(backups) =>
          backups.length ? (
            <ul className="divide-y rounded-lg border">
              {backups.map((backup) => (
                <li key={backup.name} className="flex flex-wrap items-center gap-3 px-4 py-3">
                  <div className="min-w-0 flex-1 basis-48">
                    <p className="text-sm font-medium">{formatDate(backup.created_at)}</p>
                    <p className="truncate text-xs text-muted-foreground">
                      {formatBytes(backup.size)}, {backup.name}
                    </p>
                  </div>
                  <Button
                    size="sm"
                    variant="outline"
                    aria-label={`Download the backup of ${formatDate(backup.created_at)}`}
                    onClick={() =>
                      open({
                        title: "Download this backup",
                        description: "The file stays encrypted.",
                        body: <Form submit="Download" fields={ownerFields} onSubmit={async (data) => { await downloadBackup(backup.name, data); close() }} />,
                      })
                    }
                  >
                    <DownloadIcon />
                    Download
                  </Button>
                </li>
              ))}
            </ul>
          ) : (
            <EmptyState icon={<ArchiveIcon />} title="No backups yet" description="Create one, then test restoring it once in an empty folder.">
              <Button variant="outline" onClick={create}>Create backup</Button>
            </EmptyState>
          )
        }
      </Load>
      <Card>
        <CardHeader>
          <CardTitle>
            <h2>Configuration file</h2>
          </CardTitle>
          <CardDescription>Servers, tools, profiles and skills without any credentials. Use it to review or copy a setup, not as a backup.</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-wrap gap-2">
          <ActionButton
            variant="outline"
            success="Configuration exported."
            action={async () => saveFile("wheremymcp-config.json", new Blob([JSON.stringify(await v1("config/export"), null, 2)], { type: "application/json" }))}
          >
            <DownloadIcon />
            Export
          </ActionButton>
          <Button variant="outline" onClick={() => open({ title: "Import a configuration", description: "Imported accounts need new credentials, and imported tools must be enabled again.", wide: true, body: <Import /> })}>
            <UploadIcon />
            Import
          </Button>
        </CardContent>
      </Card>
    </>
  )
}

function Import() {
  const { open } = useDialogs()
  const ownerFields = useOwnerFields()
  const [config, setConfig] = useState<unknown>()
  const [error, setError] = useState("")
  return (
    <div className="space-y-5">
      <Field>
        <FieldLabel htmlFor="import-file">Exported file</FieldLabel>
        <Input
          id="import-file"
          type="file"
          accept=".json,application/json"
          onChange={async (event) => {
            setError("")
            setConfig(undefined)
            const file = event.target.files?.[0]
            if (!file) return
            try {
              if (file.size > 1024 * 1024) throw new Error("Choose a file of 1 MB or less.")
              const value = JSON.parse(await file.text())
              if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("This is not an exported configuration.")
              setConfig(value)
            } catch (reason) {
              setError(reason instanceof SyntaxError ? "This file is not valid JSON." : (reason as Error).message)
            }
          }}
        />
        <FieldDescription>Nothing changes until you confirm below.</FieldDescription>
      </Field>
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      {config !== undefined && (
        <>
          <Details summary="Check the contents" open>
            <Code value={config} />
          </Details>
          <Form
            submit="Import configuration"
            fields={ownerFields}
            onSubmit={async (data) => {
              const result = await v1("config/import", "POST", { config, ...data })
              open({ title: "Configuration imported", description: "Next, add credentials under Accounts and enable the tools of each server.", body: <Code value={result} /> })
            }}
          />
        </>
      )}
    </div>
  )
}
