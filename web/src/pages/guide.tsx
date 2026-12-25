import { type ReactNode } from "react"

import { PageHeader } from "@/components/page"
import { useTour } from "@/components/tour"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"

const path = [
  { href: "#servers", name: "MCP server", text: "Offers tools, for example to read files or open issues." },
  { href: "#tools", name: "Tools", text: "The gateway collects them from all your servers." },
  { href: "#profiles", name: "Profile", text: "Decides which of those tools an agent may use." },
  { href: "#clients", name: "Agent client", text: "One agent, with its own token and one profile." },
]
const setup = [
  { href: "#servers", name: "Add an MCP server", text: "Choose Add server and enter its URL or command. Leave both switches on: they enable its tools and give the Default profile access." },
  { href: "#clients", name: "Connect an agent", text: "Choose Connect an agent, pick yours and give it a name. Copy the token at once, because it is shown only this time." },
  { href: "#clients", name: "Run the command", text: "Follow the steps under Command: set the token where the agent runs, run the command, check it and restart the agent. Cursor and other clients without such a command use the configuration file. Show configuration in the menu of a client brings the steps back." },
  { href: "#audit", name: "Try one tool", text: "Ask the agent to use a tool of your server. The call then appears in the audit log." },
]
const areas = [
  {
    title: "Sources: what your agents can reach",
    pages: [
      { href: "#servers", name: "MCP servers", text: "Add, change, pause or remove servers, and decide if their write and delete tools need approval." },
      { href: "#tools", name: "Tools", text: "Look up a tool, and correct it if it is wrongly marked as read, write or delete." },
      { href: "#connections", name: "Accounts", text: "Tokens and logins for servers that ask for one. You can skip this if yours do not." },
      { href: "#skills", name: "Skills", text: "Optional. Reviewed instruction files that the command line copies into an agent's folder." },
    ],
  },
  {
    title: "Access: who may use it",
    pages: [
      { href: "#clients", name: "Agent clients", text: "One entry per agent. Replace or revoke its token here." },
      { href: "#profiles", name: "Profiles", text: "Sets of tools. Default is enough until two agents need different tools." },
      { href: "#approvals", name: "Approvals", text: "Blocked calls appear here for you to approve or reject. Each approval covers one exact call." },
    ],
  },
  {
    title: "Instance: keeping it safe",
    pages: [
      { href: "#audit", name: "Audit log", text: "Who called what, and whether it worked." },
      { href: "#backups", name: "Backups", text: "Encrypted copies of everything stored here." },
      { href: "#security", name: "Security", text: "Password, two-step login, recovery codes and the stop button." },
      { href: "#settings", name: "Settings", text: "How long the audit log is kept, and details for finding faults." },
    ],
  },
]
const problems = [
  { name: "The agent does not see a tool", text: "Check that the server is active, that the tool is enabled, and that the agent's profile includes it. Then reload the MCP connection in the agent." },
  { name: "A call needs approval", text: "The call appears under Approvals. Approve it, then ask the agent to repeat the same call." },
  { name: "A server shows an error", text: "Choose Refresh tool list in its menu to see the reason. An expired account is replaced under Accounts." },
  { name: "The agent cannot log in", text: "Its token may be missing, expired or revoked. Choose Replace token in the menu of that client and set the new one in the agent." },
]

const PageLink = ({ href, children }: { href: string; children: ReactNode }) => (
  <a href={href} className="inline-flex items-center rounded-sm font-medium underline underline-offset-4 outline-none hover:no-underline focus-visible:ring-3 focus-visible:ring-ring/50 pointer-coarse:min-h-11">
    {children}
  </a>
)

export function GuidePage() {
  const { start } = useTour()
  return (
    <>
      <PageHeader description="What this gateway does, how to set it up, and what each page is for.">
        <Button onClick={start}>Take the tour</Button>
      </PageHeader>

      <Card>
        <CardHeader>
          <CardTitle>
            <h2>How it works</h2>
          </CardTitle>
          <CardDescription className="max-w-prose">Without a gateway, you set up every server again in every agent. Here you add a server once, and each agent needs only this one connection.</CardDescription>
        </CardHeader>
        <CardContent>
          <ol className="grid gap-x-6 gap-y-4 sm:grid-cols-2 xl:grid-cols-4">
            {path.map((item) => (
              <li key={item.name} className="border-t pt-3">
                <PageLink href={item.href}>{item.name}</PageLink>
                <p className="mt-1 text-muted-foreground">{item.text}</p>
              </li>
            ))}
          </ol>
        </CardContent>
      </Card>

      <section className="space-y-3">
        <h2 className="text-base font-medium">Set it up</h2>
        <ol className="max-w-prose list-decimal space-y-3 pl-5 text-sm marker:text-muted-foreground">
          {setup.map((item) => (
            <li key={item.name} className="pl-1">
              <PageLink href={item.href}>{item.name}</PageLink>
              <p className="text-muted-foreground">{item.text}</p>
            </li>
          ))}
        </ol>
      </section>

      <section className="space-y-4 border-t pt-6">
        <h2 className="text-base font-medium">What each page is for</h2>
        <div className="grid gap-x-8 gap-y-6 lg:grid-cols-3">
          {areas.map((area) => (
            <div key={area.title}>
              <h3 className="text-sm text-muted-foreground">{area.title}</h3>
              <ul className="mt-2 space-y-3 text-sm">
                {area.pages.map((item) => (
                  <li key={item.name}>
                    <PageLink href={item.href}>{item.name}</PageLink>
                    <p className="text-muted-foreground">{item.text}</p>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      </section>

      <section className="space-y-3 border-t pt-6">
        <h2 className="text-base font-medium">When something does not work</h2>
        <dl className="grid gap-x-8 gap-y-4 text-sm sm:grid-cols-2">
          {problems.map((item) => (
            <div key={item.name}>
              <dt className="font-medium">{item.name}</dt>
              <dd className="mt-1 text-muted-foreground">{item.text}</dd>
            </div>
          ))}
        </dl>
      </section>
    </>
  )
}
