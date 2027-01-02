import { useState, type ReactNode } from "react"
import { CheckIcon, CircleCheckIcon, CircleMinusIcon, CircleXIcon, CopyIcon, RefreshCwIcon, TriangleAlertIcon } from "lucide-react"
import { cn } from "cn"

import { attempt } from "@/components/dialogs"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import type { Query } from "@/lib/api"

/** Says what a page is for and holds its actions. The page title is in the header of the shell. */
export function PageHeader({ description, children }: { description: string; children?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
      <p className="max-w-prose flex-1 basis-60 text-sm text-muted-foreground">{description}</p>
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
  good: <CircleCheckIcon className="fill-success stroke-background" />,
  warn: <TriangleAlertIcon className="text-warning" />,
  bad: <CircleXIcon className="fill-destructive stroke-background" />,
  neutral: <CircleMinusIcon />,
}
export type Tone = keyof typeof tones
export function Status({ tone, children, className }: { tone: Tone; children: ReactNode; className?: string }) {
  return (
    <Badge variant="outline" className={cn("h-5.5 pl-1.5 [&>svg]:size-3.5!", className)}>
      {tones[tone]}
      {children}
    </Badge>
  )
}

/** Browsers offer navigator.clipboard only over HTTPS or on localhost. Over HTTP in a VPN, copy from a selected field
    instead; it sits next to the button, because an open dialog takes focus back from anything outside it. */
async function copyText(text: string, button: HTMLElement) {
  if (navigator.clipboard) return navigator.clipboard.writeText(text)
  const field = document.createElement("textarea")
  field.value = text
  field.readOnly = true
  field.className = "sr-only"
  button.after(field)
  field.select()
  const copied = document.execCommand("copy")
  field.remove()
  button.focus()
  if (!copied) throw new Error("The browser did not allow copying. Select the text and copy it manually.")
}

export function CopyButton({ text, label = "Copy", ...props }: { text: string; label?: string } & Omit<React.ComponentProps<typeof Button>, "onClick">) {
  const [copied, setCopied] = useState(false)
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      {...props}
      onClick={(event) => {
        const button = event.currentTarget
        void attempt(async () => {
          await copyText(text, button)
          setCopied(true)
          setTimeout(() => setCopied(false), 2000)
        })
      }}
    >
      {copied ? <CheckIcon /> : <CopyIcon />}
      {copied ? "Copied" : label}
    </Button>
  )
}

// Hidden and direction-control characters, except tab and line breaks. Review screens show them as escapes.
const hiddenCharacters = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u2028\u2029\p{Cf}\p{Default_Ignorable_Code_Point}]/gu
export const showHidden = (text: string) => text.replace(hiddenCharacters, (character) => `\\u{${character.codePointAt(0)!.toString(16).toUpperCase()}}`)
export function HiddenNotice({ text }: { text: string }) {
  if (text.search(hiddenCharacters) === -1) return null
  return <p className="text-sm text-warning">This text has hidden or direction-control characters, shown as escapes. Read what it says before you approve it.</p>
}

/** `full` shows the whole text without a scroll box, for text that must be read before a decision. */
export function Code({ value, copy, className, full }: { value: unknown; copy?: string; className?: string; full?: boolean }) {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2)
  return (
    <div className={cn("space-y-2", className)}>
      <pre tabIndex={0} className={cn("overflow-auto rounded-lg border bg-muted/50 p-3 font-mono text-xs/relaxed wrap-anywhere whitespace-pre-wrap outline-none focus-visible:ring-3 focus-visible:ring-ring/50", !full && "max-h-80")}>
        {showHidden(text)}
      </pre>
      <HiddenNotice text={text} />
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
