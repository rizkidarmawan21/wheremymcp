import { useState, type ReactNode } from "react"
import { CheckIcon, CopyIcon, RefreshCwIcon, TriangleAlertIcon } from "lucide-react"
import { cn } from "cn"

import { attempt } from "@/components/dialogs"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import type { Query } from "@/lib/api"

export function PageHeader({ title, description, children }: { title: string; description: string; children?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
      <div className="max-w-prose space-y-1">
        <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
        <p className="text-sm text-muted-foreground">{description}</p>
      </div>
      {children && <div className="flex flex-wrap items-center gap-2">{children}</div>}
    </div>
  )
}

export function Load<T>({ query, children }: { query: Query<T>; children: (data: T) => ReactNode }) {
  if (query.data !== undefined) return <>{children(query.data)}</>
  if (query.error)
    return (
      <Alert variant="destructive">
        <TriangleAlertIcon />
        <AlertTitle>This page could not load</AlertTitle>
        <AlertDescription>
          <p>{query.error.message}</p>
          <Button variant="outline" size="sm" className="mt-3" onClick={() => void query.reload()} disabled={query.loading}>
            Retry
          </Button>
        </AlertDescription>
      </Alert>
    )
  return (
    <div className="space-y-3" role="status" aria-label="Loading">
      <Skeleton className="h-10 w-full" />
      <Skeleton className="h-10 w-full" />
      <Skeleton className="h-10 w-2/3" />
    </div>
  )
}

export function EmptyState({ icon, title, description, children }: { icon: ReactNode; title: string; description: string; children?: ReactNode }) {
  return (
    <Empty className="border py-12">
      <EmptyHeader>
        <EmptyMedia variant="icon">{icon}</EmptyMedia>
        <EmptyTitle>{title}</EmptyTitle>
        <EmptyDescription>{description}</EmptyDescription>
      </EmptyHeader>
      {children && <EmptyContent>{children}</EmptyContent>}
    </Empty>
  )
}

export function ReloadButton({ query }: { query: Query<unknown> }) {
  return (
    <Button variant="outline" size="icon" aria-label="Refresh" disabled={query.loading} onClick={() => void query.reload()}>
      <RefreshCwIcon className={cn(query.loading && "motion-safe:animate-spin")} />
    </Button>
  )
}

/** A button that shows progress and reports failures while its action runs. */
export function ActionButton({ action, success, children, ...props }: Omit<React.ComponentProps<typeof Button>, "onClick"> & { action: () => Promise<unknown>; success?: string }) {
  const [busy, setBusy] = useState(false)
  return (
    <Button
      {...props}
      disabled={busy || props.disabled}
      onClick={async () => {
        setBusy(true)
        await attempt(action, success)
        setBusy(false)
      }}
    >
      {busy && <Spinner />}
      {children}
    </Button>
  )
}

const tones = {
  good: "border-success/30 text-success",
  warn: "border-warning/40 text-warning",
  bad: "border-destructive/30 text-destructive",
  neutral: "text-muted-foreground",
}
export type Tone = keyof typeof tones
export function Status({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <Badge variant="outline" className={tones[tone]}>
      <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />
      {children}
    </Badge>
  )
}

export function CopyButton({ text, label = "Copy", ...props }: { text: string; label?: string } & Omit<React.ComponentProps<typeof Button>, "onClick">) {
  const [copied, setCopied] = useState(false)
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      {...props}
      onClick={() =>
        attempt(async () => {
          if (!navigator.clipboard) throw new Error("The clipboard is unavailable here. Select the text and copy it manually.")
          await navigator.clipboard.writeText(text)
          setCopied(true)
          setTimeout(() => setCopied(false), 2000)
        })
      }
    >
      {copied ? <CheckIcon /> : <CopyIcon />}
      {copied ? "Copied" : label}
    </Button>
  )
}

export function Code({ value, copy, className }: { value: unknown; copy?: string; className?: string }) {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2)
  return (
    <div className={cn("space-y-2", className)}>
      <pre tabIndex={0} className="max-h-80 overflow-auto rounded-lg border bg-muted/50 p-3 font-mono text-xs/relaxed wrap-anywhere whitespace-pre-wrap outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
        {text}
      </pre>
      {copy && <CopyButton text={text} label={copy} />}
    </div>
  )
}

export function Details({ summary, children, open }: { summary: string; children: ReactNode; open?: boolean }) {
  return (
    <details open={open} className="group text-sm">
      <summary className="w-fit cursor-pointer rounded-sm py-1 font-medium outline-none hover:underline focus-visible:ring-3 focus-visible:ring-ring/50">
        {summary}
      </summary>
      <div className="space-y-3 pt-2">{children}</div>
    </details>
  )
}
