import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react"
import { XIcon } from "lucide-react"

import { Button } from "@/components/ui/button"

/** Each step opens a real page, so the owner sees where things are and can act right away. */
const steps = [
  { page: "servers", title: "Start with a server", text: "Add server connects one MCP server, by URL or by command. Leave both switches on, and its tools are ready for the Default profile." },
  { page: "connections", title: "Servers that need a login", text: "Store the token, API key or OAuth login here, then choose it as the account of the server. Agents never see it." },
  { page: "profiles", title: "Choose what agents may use", text: "A profile is a set of tools. Default is enough to start. Add another when one agent should get fewer tools." },
  { page: "clients", title: "Connect your agent", text: "Connect an agent creates its token and the configuration to paste into Claude Code, Codex or another agent. The token is shown only once." },
  { page: "approvals", title: "Calls that wait for you", text: "Delete tools always need your approval. Write tools do too, unless you let them run directly in the settings of their server." },
  { page: "audit", title: "See what happened", text: "Every call is listed here with its result. Look here first when an agent says that a tool failed." },
]

const TourContext = createContext<{ step: number | null; start: () => void; go: (step: number | null) => void } | null>(null)
export const useTour = () => useContext(TourContext)!

export function TourProvider({ children }: { children: ReactNode }) {
  const [step, setStep] = useState<number | null>(null)
  const go = useCallback((next: number | null) => {
    setStep(next)
    if (next !== null) location.hash = steps[next]!.page
  }, [])
  const value = useMemo(() => ({ step, go, start: () => go(0) }), [step, go])
  return <TourContext value={value}>{children}</TourContext>
}

export function TourPanel() {
  const { step, go } = useTour()
  if (step === null) return null
  const { title, text } = steps[step]!
  const last = step === steps.length - 1
  return (
    <section
      data-tour
      aria-label="Tour"
      onKeyDown={(event) => event.key === "Escape" && go(null)}
      className="fixed inset-x-4 bottom-4 z-40 rounded-xl border bg-popover p-4 text-sm text-popover-foreground shadow-lg sm:left-auto sm:w-96"
    >
      <div className="flex items-start justify-between gap-2">
        <div aria-live="polite" className="space-y-1">
          <p className="text-xs text-muted-foreground tabular-nums">
            Step {step + 1} of {steps.length}
          </p>
          <h2 className="text-base font-medium">{title}</h2>
          <p className="text-muted-foreground">{text}</p>
        </div>
        <Button variant="ghost" size="icon" aria-label="Close the tour" className="-mt-1.5 -mr-1.5 shrink-0" onClick={() => go(null)}>
          <XIcon />
        </Button>
      </div>
      <div className="mt-4 flex justify-end gap-2">
        {step > 0 && (
          <Button variant="outline" onClick={() => go(step - 1)}>
            Back
          </Button>
        )}
        <Button
          // Keeps focus here while the page behind changes.
          autoFocus
          onClick={() => {
            if (!last) return go(step + 1)
            go(null)
            location.hash = "overview"
          }}
        >
          {last ? "Finish" : "Next"}
        </Button>
      </div>
    </section>
  )
}
