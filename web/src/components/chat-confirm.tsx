import { attempt } from "@/components/dialogs"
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
}

/** The active clients that can use a server and do not yet ask in chat, with undo for the ones accepted here. */
export function ChatConfirmClients({ server }: { server: Server }) {
  const query = useQuery(() => v1<{ clients: ChatClient[] }>(`upstreams/${server.id}/chat-confirm-clients`))
  const act = (work: () => Promise<unknown>, success: string) =>
    attempt(async () => {
      try {
        await work()
      } finally {
        await query.reload()
      }
    }, success)

  return (
    <section aria-labelledby={`chat-clients-${server.id}`} className="space-y-3 rounded-xl border p-4">
      <div className="space-y-1">
        <h2 id={`chat-clients-${server.id}`} className="text-sm font-medium">
          Tokens that can use this server
        </h2>
        <p className="text-sm text-muted-foreground">
          Whoever holds a token listed here can confirm a delete without a person, once you accept it. A management client
          that created or rotated the token holds it too. Until then its deletes wait on the Approvals page. A rotation
          drops the acceptance.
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
                  </div>
                  {client.accepted ? (
                    <Button
                      type="button"
                      variant="outline"
                      className="min-h-11 w-full sm:w-auto"
                      aria-label={`Undo chat confirmation for ${client.name}`}
                      onClick={() => act(() => v1(`clients/${client.id}/chat-confirm/undo`, "POST"), `${client.name} asks on the Approvals page again.`)}
                    >
                      Undo
                    </Button>
                  ) : (
                    <Button
                      type="button"
                      className="min-h-11 w-full sm:w-auto"
                      aria-label={`Accept the token of ${client.name} for chat confirmation`}
                      onClick={() =>
                        act(
                          () => v1(`clients/${client.id}/chat-confirm/accept`, "POST", { token_version: client.token_version }),
                          `${client.name} can now confirm deletes in chat.`
                        )
                      }
                    >
                      Accept token
                    </Button>
                  )}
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
