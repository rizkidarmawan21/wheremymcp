import { toast } from "sonner"

import { useDialogs } from "@/components/dialogs"
import { Load } from "@/components/page"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { useQuery, v1 } from "@/lib/api"
import type { Server } from "@/lib/types"

export interface ChatClient {
  id: string
  name: string
  kind: string
  token_version: string
  accepted: boolean
  origin: "owner" | "management" | "unknown"
  /** Every server with "Confirm deletes in chat" on that this client can use. */
  servers: string[]
}

// The switch of a server counts once it is saved, so a server being edited shows up after Save.
const names = (servers: string[]) => (servers.length ? servers.join(", ") : "none until you save the switch")

/** The active clients that can use a server and do not yet ask in chat, with undo for the ones accepted here. */
export function ChatConfirmClients({ server }: { server: Server }) {
  const dialogs = useDialogs()
  const query = useQuery(() => v1<{ clients: ChatClient[] }>(`upstreams/${server.id}/chat-confirm-clients`))
  const change = async (work: () => Promise<unknown>, success: string) => {
    try {
      await work()
      toast.success(success)
    } finally {
      await query.reload()
    }
  }

  return (
    <section aria-labelledby={`chat-clients-${server.id}`} className="space-y-3 rounded-xl border p-4">
      <div className="space-y-1">
        <h2 id={`chat-clients-${server.id}`} className="text-sm font-medium">
          Tokens that can use this server
        </h2>
        <p className="text-sm text-muted-foreground">
          Accepting a token covers every server where Confirm deletes in chat is on and this client can use it, now or
          later. Undo removes it everywhere. Whoever holds an accepted token can confirm a delete without a person. A token
          that a management client created or rotated cannot be accepted: rotate it yourself.
        </p>
      </div>
      <Load query={query}>
        {({ clients }) =>
          clients.length ? (
            <ul className="divide-y">
              {clients.map((client) => (
                <li key={client.id} className="flex flex-col gap-3 py-3 sm:flex-row sm:items-center sm:justify-between">
                  <div className="min-w-0 space-y-1">
                    <p className="break-words text-sm font-medium">{client.name}</p>
                    <p className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
                      <span>{client.kind}</span>
                      {client.accepted && <Badge variant="secondary">Accepted in chat</Badge>}
                    </p>
                    <p className="break-words text-sm text-muted-foreground">Covers: {names(client.servers)}</p>
                    {client.origin === "management" && (
                      <p className="text-sm">Issued by a management client. Rotate it yourself in Agent clients to use chat confirmation.</p>
                    )}
                    {client.origin === "unknown" && (
                      <p className="text-sm">The origin cannot be confirmed: the audit log does not show who issued this token. Accept only if you issued it.</p>
                    )}
                  </div>
                  {client.accepted ? (
                    <Button
                      type="button"
                      variant="outline"
                      className="min-h-11 w-full sm:w-auto"
                      aria-label={`Undo chat confirmation for ${client.name}`}
                      onClick={() =>
                        dialogs?.confirm({
                          title: `Undo chat confirmation for ${client.name}?`,
                          description: `${client.name} asks on the Approvals page again, on every server: ${names(client.servers)}. Its open questions are dropped.`,
                          action: "Undo",
                          run: () => change(() => v1(`clients/${client.id}/chat-confirm/undo`, "POST"), `${client.name} asks on the Approvals page again.`),
                        })
                      }
                    >
                      Undo
                    </Button>
                  ) : client.origin !== "management" ? (
                    <Button
                      type="button"
                      className="min-h-11 w-full sm:w-auto"
                      aria-label={`Accept the token of ${client.name} for chat confirmation`}
                      onClick={() =>
                        dialogs?.confirm({
                          title: `Accept the token of ${client.name}?`,
                          description: `Whoever holds this token can confirm a delete without a person, on every server where Confirm deletes in chat is on and this client can use it: ${names(client.servers)}, and any added later. Undo removes it everywhere.${client.origin === "unknown" ? " Its origin cannot be confirmed, so accept only a token you issued." : ""}`,
                          action: "Accept token",
                          run: () =>
                            change(
                              () => v1(`clients/${client.id}/chat-confirm/accept`, "POST", { token_version: client.token_version }),
                              `${client.name} can now confirm deletes in chat.`
                            ),
                        })
                      }
                    >
                      Accept token
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-sm text-muted-foreground">
              Every active client that can use this server already asks in chat, or none can use it yet. Management clients
              always wait on the Approvals page.
            </p>
          )
        }
      </Load>
    </section>
  )
}
