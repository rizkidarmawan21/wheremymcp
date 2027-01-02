import { useEffect, useState } from "react"
import { BellOffIcon, CheckIcon, CircleStopIcon, PlusIcon, ShieldAlertIcon, TrendingDownIcon, TrendingUpIcon } from "lucide-react"
import { Area, AreaChart, CartesianGrid, XAxis, YAxis } from "recharts"

import { useOwner } from "@/components/owner"
import { ActionButton, Load, PageHeader, ReloadButton } from "@/components/page"
import { useEmergencyStop } from "@/components/shell"
import { useTour } from "@/components/tour"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { ChartContainer, ChartTooltip, ChartTooltipContent, type ChartConfig } from "@/components/ui/chart"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { useQuery, v1 } from "@/lib/api"
import { formatAgo, plural } from "@/lib/format"
import { serverAddress, type AuditEvent, type Overview, type Server } from "@/lib/types"
import { outcomeStatus } from "@/pages/audit"
import { ServerStatus } from "@/pages/servers"

interface Day {
  date: string
  succeeded: number
  failed: number
}
const chart = {
  succeeded: { label: "Succeeded", color: "var(--foreground)" },
  failed: { label: "Failed or denied", color: "var(--destructive)" },
} satisfies ChartConfig
const shortDay = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", timeZone: "UTC" })
const formatDay = (value: unknown) => shortDay.format(new Date(`${String(value)}T00:00:00Z`))
const total = (days: Day[], key: "succeeded" | "failed") => days.reduce((sum, day) => sum + day[key], 0)
const calls = (days: Day[]) => total(days, "succeeded") + total(days, "failed")

export function OverviewPage() {
  const { mfa, stopped, setStopped } = useOwner()
  const stop = useEmergencyStop()
  const query = useQuery(async () => {
    const [overview, activity, servers, settings] = await Promise.all([
      v1<Overview>("overview"),
      v1<{ days: Day[] }>(`overview/activity?days=90&tz_offset=${new Date().getTimezoneOffset()}`),
      v1<{ upstreams: Server[] }>("upstreams"),
      v1<{ audit_retention_days: number }>("settings"),
    ])
    return { ...overview, days: activity.days, servers: servers.upstreams, retention: settings.audit_retention_days }
  })
  useEffect(() => {
    if (query.data) setStopped(query.data.emergency_stop)
  }, [query.data, setStopped])

  return (
    <>
      <PageHeader description="What your agents can reach through this gateway, and what they have been doing.">
        <ReloadButton query={query} />
      </PageHeader>
      <Load query={query}>
        {({ counts, days, recent_events, servers, retention, alerts_failed_at }) => (
          <>
            {alerts_failed_at && (
              <Alert variant="destructive">
                <BellOffIcon />
                <AlertTitle>Alerts are not reaching Telegram</AlertTitle>
                <AlertDescription>
                  <p>
                    A message failed after three tries, last at {formatAgo(alerts_failed_at)}. Check the bot token and chat ID under <a href="#settings">Settings</a>. Sending resumes with the next event.
                  </p>
                  <ActionButton size="sm" variant="outline" className="mt-3" action={async () => { await v1("alerts/failure/dismiss", "POST"); await query.reload() }} success="Warning dismissed.">
                    Dismiss warning
                  </ActionButton>
                </AlertDescription>
              </Alert>
            )}
            {stopped && (
              <Alert variant="destructive">
                <CircleStopIcon />
                <AlertTitle>The gateway is stopped</AlertTitle>
                <AlertDescription>
                  <p>Agents cannot call any provider tool.</p>
                  <Button size="sm" variant="outline" className="mt-3" onClick={() => stop(false)}>
                    Resume gateway
                  </Button>
                </AlertDescription>
              </Alert>
            )}
            <GettingStarted counts={counts} />
            {servers.length > 0 && (
              <>
                <Numbers counts={counts} days={days} retention={retention} />
                <Calls days={days} retention={retention} />
                <Lists servers={servers} events={recent_events} />
              </>
            )}
            {!mfa && (
              <Alert>
                <ShieldAlertIcon />
                <AlertTitle>Two-step login is off</AlertTitle>
                <AlertDescription>
                  <p>
                    <a href="#security">Set up an authenticator</a> before you make this instance reachable from other machines.
                  </p>
                </AlertDescription>
              </Alert>
            )}
          </>
        )}
      </Load>
    </>
  )
}

function Numbers({ counts, days, retention }: { counts: Record<string, number>; days: Day[]; retention: number }) {
  const week = days.slice(-7)
  const now = calls(week)
  const failed = total(week, "failed")
  // Compare only when the audit log still holds the whole earlier week.
  const before = retention >= 14 ? calls(days.slice(-14, -7)) : 0
  const change = before ? Math.round(((now - before) / before) * 100) : null
  const { enabled_tools = 0, tools = 0, active_clients = 0, clients = 0, upstreams = 0 } = counts
  const off = tools - enabled_tools
  const inactive = clients - active_clients
  return (
    <ul aria-label="Key numbers" className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,10rem),1fr))] gap-4 sm:grid-cols-2 xl:grid-cols-4">
      <Stat
        label="Calls in 7 days"
        value={now}
        badge={
          change !== null && (
            <>
              {change < 0 ? <TrendingDownIcon aria-hidden="true" /> : <TrendingUpIcon aria-hidden="true" />}
              {change > 0 && "+"}
              {change}%
            </>
          )
        }
        href="#audit"
        link="See every call"
        note={change === null ? "No earlier week to compare" : `${before.toLocaleString()} in the week before`}
      />
      <Stat
        label="Failed or denied"
        value={failed}
        badge={now > 0 && `${Math.round((failed / now) * 100)}% of calls`}
        href="#audit"
        link={failed ? "Find out why" : "Nothing to look into"}
        note="In the last 7 days"
      />
      <Stat label="Tools enabled" value={enabled_tools} badge={`of ${tools.toLocaleString()}`} href="#tools" link={off ? `${plural(off, "tool")} turned off` : "Every tool is on"} note={`From ${plural(upstreams, "server")}`} />
      <Stat label="Active clients" value={active_clients} badge={`of ${clients.toLocaleString()}`} href="#clients" link="Manage clients" note={inactive ? `${inactive.toLocaleString()} revoked or expired` : "Each has its own token"} />
    </ul>
  )
}

function Stat({ label, value, badge, href, link, note }: { label: string; value: number; badge: React.ReactNode; href: string; link: string; note: string }) {
  return (
    <li>
    <Card className="h-full">
      <div className="flex flex-wrap items-start justify-between gap-x-2 gap-y-1 px-(--card-spacing)">
        <div>
          <p className="text-muted-foreground">{label}</p>
          <p className="mt-1.5 text-3xl font-semibold tracking-tight tabular-nums">{value.toLocaleString()}</p>
        </div>
        {badge && (
          <Badge variant="outline" className="tabular-nums">
            {badge}
          </Badge>
        )}
      </div>
      <div className="space-y-1 px-(--card-spacing)">
        <a href={href} className="inline-flex items-center rounded-sm font-medium underline-offset-4 outline-none hover:underline focus-visible:ring-3 focus-visible:ring-ring/50 pointer-coarse:min-h-11">
          {link}
        </a>
        <p className="text-muted-foreground">{note}</p>
      </div>
    </Card>
    </li>
  )
}

function Calls({ days, retention }: { days: Day[]; retention: number }) {
  const [range, setRange] = useState("30")
  const shown = days.slice(-Number(range))
  const succeeded = total(shown, "succeeded")
  const failed = total(shown, "failed")
  return (
    <Card>
      <CardHeader className="max-sm:grid-cols-1! max-sm:grid-rows-none!">
        <CardTitle>
          <h2>Are calls getting through?</h2>
        </CardTitle>
        <CardDescription>
          <ul className="flex flex-wrap gap-x-4 gap-y-1">
            <li className="flex items-center gap-1.5">
              <span aria-hidden="true" className="size-2.5 rounded-[2px] bg-foreground" />
              {succeeded.toLocaleString()} succeeded
            </li>
            <li className="flex items-center gap-1.5">
              <span aria-hidden="true" className="size-2.5 rounded-[2px] bg-destructive" />
              {failed.toLocaleString()} failed or denied
            </li>
          </ul>
        </CardDescription>
        <CardAction className="max-sm:col-start-1 max-sm:row-span-1 max-sm:row-start-3 max-sm:mt-2 max-sm:justify-self-start">
          <ToggleGroup type="single" variant="outline" spacing={0} value={range} onValueChange={(value) => value && setRange(value)} aria-label="Period">
            {["7", "30", "90"].map((value) => (
              <ToggleGroupItem key={value} value={value} className="px-3">
                {value} days
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </CardAction>
      </CardHeader>
      <CardContent>
        {succeeded + failed === 0 ? (
          <p className="flex h-56 items-center justify-center text-center text-muted-foreground">No agent called a tool in this period.</p>
        ) : (
          <ChartContainer config={chart} className="aspect-auto h-62 w-full">
            <AreaChart data={shown} margin={{ left: 0, right: 8 }} accessibilityLayer>
              <defs>
                {(["succeeded", "failed"] as const).map((key) => (
                  <linearGradient key={key} id={`fill-${key}`} x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor={`var(--color-${key})`} stopOpacity={0.45} />
                    <stop offset="95%" stopColor={`var(--color-${key})`} stopOpacity={0.04} />
                  </linearGradient>
                ))}
              </defs>
              <CartesianGrid vertical={false} />
              <XAxis dataKey="date" tickLine={false} axisLine={false} tickMargin={8} minTickGap={28} tickFormatter={formatDay} />
              <YAxis width={32} tickLine={false} axisLine={false} allowDecimals={false} />
              <ChartTooltip content={<ChartTooltipContent labelFormatter={formatDay} />} />
              {(["succeeded", "failed"] as const).map((key) => (
                <Area key={key} dataKey={key} type="monotone" stroke={`var(--color-${key})`} fill={`url(#fill-${key})`} strokeWidth={1.5} isAnimationActive={false} />
              ))}
            </AreaChart>
          </ChartContainer>
        )}
        {Number(range) > retention && <p className="mt-3 text-xs text-muted-foreground">The audit log keeps {plural(retention, "day")}, so older days are empty.</p>}
      </CardContent>
    </Card>
  )
}

const urgency = ["error", "pending_review", "registered", "active", "disabled"]
const shownServers = 8

function Lists({ servers, events }: { servers: Server[]; events: AuditEvent[] }) {
  const sorted = [...servers].sort((a, b) => urgency.indexOf(a.status) - urgency.indexOf(b.status))
  return (
    <Tabs defaultValue="servers" className="gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <TabsList>
          <TabsTrigger value="servers" className="px-2.5">
            Servers
            <Badge variant="secondary" className="bg-foreground/10 tabular-nums">
              {servers.length}
            </Badge>
          </TabsTrigger>
          <TabsTrigger value="events" className="px-2.5">
            Recent events
          </TabsTrigger>
        </TabsList>
        <Button asChild variant="outline">
          <a href="#servers">
            <PlusIcon />
            Add a server
          </a>
        </Button>
      </div>
      <TabsContent value="servers" className="space-y-3">
        <div className="overflow-hidden rounded-lg border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Server</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="hidden sm:table-cell">Write and delete</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {sorted.slice(0, shownServers).map((server) => (
                <TableRow key={server.id}>
                  <TableCell className="max-w-44 sm:max-w-96">
                    <p className="truncate font-medium">{server.name}</p>
                    <p className="truncate font-mono text-xs text-muted-foreground">{serverAddress(server)}</p>
                  </TableCell>
                  <TableCell>
                    <ServerStatus status={server.status} />
                  </TableCell>
                  <TableCell className="hidden sm:table-cell">{server.write_policy === "allow" ? "Run directly" : server.write_policy === "deletes_only" ? "Ask for deletes only" : "Need approval"}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
        {servers.length > shownServers && (
          <Button asChild variant="ghost">
            <a href="#servers">Show all {servers.length} servers</a>
          </Button>
        )}
      </TabsContent>
      <TabsContent value="events" className="space-y-3">
        <div className="overflow-hidden rounded-lg border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Event</TableHead>
                <TableHead>Result</TableHead>
                <TableHead className="text-right">When</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {events.slice(0, 8).map((event) => (
                <TableRow key={event.id}>
                  <TableCell className="max-w-44 truncate font-mono text-xs">{event.action}</TableCell>
                  <TableCell>{outcomeStatus(event)}</TableCell>
                  <TableCell className="text-right text-muted-foreground">{formatAgo(event.ts)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
        <Button asChild variant="ghost">
          <a href="#audit">Open the audit log</a>
        </Button>
      </TabsContent>
    </Tabs>
  )
}

function GettingStarted({ counts }: { counts: Record<string, number> }) {
  const { start } = useTour()
  const steps = [
    { title: "Add an MCP server", text: "Paste its URL or the command that starts it. Its tools can be enabled in the same step.", href: "#servers", done: !!counts.upstreams && !!counts.enabled_tools },
    { title: "Give a profile access", text: "Choose which tools agents may use.", href: "#profiles", done: !!counts.grants },
    { title: "Connect an agent", text: "Create a client token and copy its configuration.", href: "#clients", done: !!counts.active_clients },
  ]
  const left = steps.filter((step) => !step.done)
  if (!left.length) return null
  return (
    <Card>
      <CardHeader className="max-sm:grid-cols-1! max-sm:grid-rows-none!">
        <CardTitle>
          <h2>Finish setting up</h2>
        </CardTitle>
        <CardDescription>{plural(left.length, "step")} left until an agent can call its first tool.</CardDescription>
        <CardAction className="max-sm:col-start-1 max-sm:row-span-1 max-sm:row-start-3 max-sm:mt-2 max-sm:justify-self-start">
          <Button variant="outline" onClick={start}>
            Take the tour
          </Button>
        </CardAction>
      </CardHeader>
      <CardContent>
        <ol className="divide-y">
          {steps.map((step) => (
            <li key={step.title} className="flex flex-wrap items-center gap-3 py-3 first:pt-0 last:pb-0">
              <div className="min-w-0 flex-1 basis-40">
                <p className={`flex items-center gap-1.5 font-medium ${step.done ? "text-muted-foreground" : ""}`}>
                  {step.title}
                  {step.done && <CheckIcon className="size-4 text-success" role="img" aria-label="Done" aria-hidden={false} />}
                </p>
                {!step.done && <p className="text-muted-foreground">{step.text}</p>}
              </div>
              {step === left[0] && (
                <Button asChild>
                  <a href={step.href}>{step.title}</a>
                </Button>
              )}
            </li>
          ))}
        </ol>
      </CardContent>
    </Card>
  )
}
