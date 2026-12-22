import { ArrowRightIcon, CheckIcon, CircleStopIcon, ShieldAlertIcon } from "lucide-react"
import { useEffect } from "react"
import { Area, AreaChart, CartesianGrid, XAxis, YAxis } from "recharts"

import { useOwner } from "@/components/owner"
import { Load, PageHeader, ReloadButton } from "@/components/page"
import { outcomeStatus } from "@/pages/audit"
import { useEmergencyStop } from "@/components/shell"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { ChartContainer, ChartTooltip, ChartTooltipContent, type ChartConfig } from "@/components/ui/chart"
import { useQuery, v1 } from "@/lib/api"
import { formatAgo, plural } from "@/lib/format"
import type { AuditEvent, Overview } from "@/lib/types"

interface Day {
  date: string
  succeeded: number
  failed: number
}
const chart = {
  succeeded: { label: "Succeeded", color: "var(--success)" },
  failed: { label: "Failed or denied", color: "var(--destructive)" },
} satisfies ChartConfig
const shortDay = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", timeZone: "UTC" })
const formatDay = (value: unknown) => shortDay.format(new Date(`${String(value)}T00:00:00Z`))

export function OverviewPage() {
  const { mfa, stopped, setStopped } = useOwner()
  const stop = useEmergencyStop()
  const query = useQuery(async () => {
    const [overview, activity] = await Promise.all([
      v1<Overview>("overview"),
      v1<{ days: Day[] }>(`overview/activity?days=14&tz_offset=${new Date().getTimezoneOffset()}`),
    ])
    return { ...overview, days: activity.days }
  })
  useEffect(() => {
    if (query.data) setStopped(query.data.emergency_stop)
  }, [query.data, setStopped])

  return (
    <>
      <PageHeader title="Overview" description="What your agents can reach through this gateway, and what they have been doing.">
        <ReloadButton query={query} />
      </PageHeader>
      <Load query={query}>
        {({ counts, days, recent_events }) => (
          <>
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
            <dl className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border bg-border lg:grid-cols-4">
              <Stat href="#servers" label="MCP servers" value={counts.upstreams} />
              <Stat href="#tools" label="Tools enabled" value={counts.enabled_tools} note={`of ${counts.tools}`} />
              <Stat href="#clients" label="Active clients" value={counts.active_clients} note={`of ${counts.clients}`} />
              <Stat href="#connections" label="Accounts" value={counts.connections} />
            </dl>
            <div className="grid gap-6 lg:grid-cols-5">
              <Calls days={days} />
              <Recent events={recent_events} />
            </div>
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

function Stat({ href, label, value = 0, note }: { href: string; label: string; value?: number; note?: string }) {
  return (
    <div className="relative bg-card p-4 transition-colors hover:bg-muted/50">
      <dt className="text-sm text-muted-foreground">
        <a href={href} className="rounded-sm outline-none after:absolute after:inset-0 focus-visible:ring-3 focus-visible:ring-ring/50">
          {label}
        </a>
      </dt>
      <dd className="mt-1 text-2xl font-semibold tabular-nums">
        {value.toLocaleString()}
        {note && <span className="ml-1.5 text-sm font-normal text-muted-foreground">{note}</span>}
      </dd>
    </div>
  )
}

function Calls({ days }: { days: Day[] }) {
  const succeeded = days.reduce((sum, day) => sum + day.succeeded, 0)
  const failed = days.reduce((sum, day) => sum + day.failed, 0)
  return (
    <Card className="lg:col-span-3">
      <CardHeader>
        <CardTitle>
          <h2>Tool calls</h2>
        </CardTitle>
        <CardDescription>
          Last 14 days: {succeeded.toLocaleString()} succeeded, {failed.toLocaleString()} failed or denied
        </CardDescription>
      </CardHeader>
      <CardContent>
        {succeeded + failed === 0 ? (
          <p className="flex h-56 items-center justify-center text-sm text-muted-foreground">No tool calls yet.</p>
        ) : (
          <ChartContainer config={chart} className="aspect-auto h-56 w-full">
            <AreaChart data={days} margin={{ left: 0, right: 8 }} accessibilityLayer>
              <CartesianGrid vertical={false} />
              <XAxis dataKey="date" tickLine={false} axisLine={false} tickMargin={8} minTickGap={28} tickFormatter={formatDay} />
              <YAxis width={32} tickLine={false} axisLine={false} allowDecimals={false} />
              <ChartTooltip content={<ChartTooltipContent labelFormatter={formatDay} />} />
              {(["succeeded", "failed"] as const).map((key) => (
                <Area key={key} dataKey={key} type="monotone" stroke={`var(--color-${key})`} fill={`var(--color-${key})`} fillOpacity={0.12} strokeWidth={2} isAnimationActive={false} />
              ))}
            </AreaChart>
          </ChartContainer>
        )}
      </CardContent>
    </Card>
  )
}

function Recent({ events }: { events: AuditEvent[] }) {
  return (
    <Card className="lg:col-span-2">
      <CardHeader>
        <CardTitle>
          <h2>Recent activity</h2>
        </CardTitle>
        <CardAction>
          <Button asChild variant="ghost" size="sm">
            <a href="#audit">
              View all
              <ArrowRightIcon />
            </a>
          </Button>
        </CardAction>
      </CardHeader>
      <CardContent>
        <ul className="divide-y">
          {events.slice(0, 6).map((event) => (
            <li key={event.id} className="flex items-center justify-between gap-3 py-2 first:pt-0 last:pb-0">
              <div className="min-w-0">
                <p className="truncate text-sm">{event.action}</p>
                <p className="text-xs text-muted-foreground">{formatAgo(event.ts)}</p>
              </div>
              {outcomeStatus(event)}
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  )
}

function GettingStarted({ counts }: { counts: Record<string, number> }) {
  const steps = [
    { title: "Add an MCP server", text: "Paste its URL. Its tools can be enabled in the same step.", href: "#servers", done: !!counts.upstreams && !!counts.enabled_tools },
    { title: "Give a profile access", text: "Choose which tools agents may use.", href: "#profiles", done: !!counts.grants },
    { title: "Connect an agent", text: "Create a client token and copy its configuration.", href: "#clients", done: !!counts.active_clients },
  ]
  const left = steps.filter((step) => !step.done)
  if (!left.length) return null
  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <h2>Finish setting up</h2>
        </CardTitle>
        <CardDescription>{plural(left.length, "step")} left until an agent can call its first tool.</CardDescription>
      </CardHeader>
      <CardContent>
        <ol className="divide-y">
          {steps.map((step, index) => (
            <li key={step.title} className="flex flex-wrap items-center gap-3 py-3 first:pt-0 last:pb-0">
              <span className={`flex size-6 shrink-0 items-center justify-center rounded-full text-xs font-medium ${step.done ? "bg-success/15 text-success" : "border"}`}>
                {step.done ? <CheckIcon className="size-3.5" aria-label="Done" /> : index + 1}
              </span>
              <div className="min-w-0 flex-1 basis-40">
                <p className={`text-sm font-medium ${step.done ? "text-muted-foreground" : ""}`}>{step.title}</p>
                {!step.done && <p className="text-sm text-muted-foreground">{step.text}</p>}
              </div>
              {step === left[0] && (
                <Button asChild size="sm">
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
