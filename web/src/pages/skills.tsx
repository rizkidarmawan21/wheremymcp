import { PlusIcon, BookOpenIcon } from "lucide-react"
import { toast } from "sonner"

import { useDialogs } from "@/components/dialogs"
import { Form } from "@/components/form"
import { ActionButton, Code, Details, EmptyState, Load, PageHeader, ReloadButton, Status } from "@/components/page"
import { Button } from "@/components/ui/button"
import { useQuery, v1 } from "@/lib/api"
import { formatDate } from "@/lib/format"

interface Skill {
  id: string
  name: string
  source: string
  digest: string
  content?: string | Record<string, string>
  files?: Record<string, string>
  approved: number
  created_at: number
}
const filesOf = (skill: Skill) => skill.files ?? (typeof skill.content === "string" ? (JSON.parse(skill.content) as Record<string, string>) : skill.content)

const Files = ({ files }: { files: Record<string, string> }) => (
  <>
    {Object.entries(files).map(([name, text]) => (
      <Details key={name} summary={name} open={Object.keys(files).length === 1}>
        <Code value={text} />
      </Details>
    ))}
  </>
)

export function SkillsPage() {
  const { open, close, confirm } = useDialogs()
  const query = useQuery(async () => (await v1<{ skills: Skill[] }>("skills")).skills)
  const add = () =>
    open({
      title: "Import a skill",
      description: "You see every file before it is stored. Importing never runs anything.",
      body: (
        <Form
          submit="Preview files"
          fields={[
            { name: "name", label: "Name", required: true, placeholder: "release-notes" },
            { name: "source", label: "Source", required: true, placeholder: "github:org/repo/skills/release-notes" },
            { name: "files", label: "Files (JSON)", type: "json", required: true, placeholder: '{ "SKILL.md": "..." }', hint: "File paths with their full text. SKILL.md is required." },
          ]}
          onSubmit={async (data) => {
            if (!data.files || typeof data.files !== "object" || Array.isArray(data.files)) throw new Error("Files must be a JSON object of paths and text.")
            open({
              title: `Import ${data.name}`,
              description: data.source,
              wide: true,
              body: (
                <div className="space-y-4">
                  <Files files={data.files} />
                  <div className="flex justify-end">
                    <ActionButton
                      success="Skill imported. Approve it when you have read it."
                      action={async () => {
                        await v1("skills", "POST", data)
                        close()
                        await query.reload()
                      }}
                    >
                      Import skill
                    </ActionButton>
                  </div>
                </div>
              ),
            })
          }}
        />
      ),
    })
  return (
    <>
      <PageHeader description="Keep reviewed copies of your skill files here. The command line installs approved ones into an agent's folder.">
        <ReloadButton query={query} />
        <Button onClick={add}>
          <PlusIcon />
          Import skill
        </Button>
      </PageHeader>
      <Load query={query}>
        {(skills) =>
          skills.length ? (
            <ul className="divide-y rounded-lg border">
              {skills.map((skill) => (
                <li key={skill.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
                  <div className="min-w-0 flex-1 basis-48">
                    <p className="truncate text-sm font-medium">{skill.name}</p>
                    <p className="truncate text-xs text-muted-foreground">
                      {skill.source}, imported {formatDate(skill.created_at)}
                    </p>
                  </div>
                  {skill.approved ? <Status tone="good">Approved</Status> : <Status tone="warn">Not approved</Status>}
                  <div className="flex gap-2">
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() =>
                        open({
                          title: skill.name,
                          description: skill.source,
                          wide: true,
                          body: (
                            <div className="space-y-4">
                              <Files files={filesOf(skill) ?? {}} />
                              <p className="font-mono text-xs wrap-anywhere text-muted-foreground">Digest: {skill.digest}</p>
                              {!skill.approved && (
                                <div className="flex justify-end">
                                  <ActionButton
                                    action={async () => {
                                      await v1(`skills/${skill.id}/approve`, "POST")
                                      close()
                                      toast.success("Skill approved.")
                                      await query.reload()
                                    }}
                                  >
                                    Approve these files
                                  </ActionButton>
                                </div>
                              )}
                            </div>
                          ),
                        })
                      }
                    >
                      {skill.approved ? "View files" : "Review files"}
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() =>
                        confirm({
                          title: `Delete ${skill.name}?`,
                          description: "The stored files are removed here. Copies that were already installed stay where they are.",
                          action: "Delete skill",
                          destructive: true,
                          run: async () => {
                            await v1(`skills/${skill.id}`, "DELETE")
                            await query.reload()
                          },
                        })
                      }
                    >
                      Delete
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <EmptyState icon={<BookOpenIcon />} title="No skills yet" description="Import a skill's files to review and approve them.">
              <Button variant="outline" onClick={add}>Import skill</Button>
            </EmptyState>
          )
        }
      </Load>
    </>
  )
}
