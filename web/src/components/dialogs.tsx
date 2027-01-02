import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { toast } from "sonner"

import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Spinner } from "@/components/ui/spinner"

interface DialogOptions {
  title: string
  description?: ReactNode
  body: ReactNode
  wide?: boolean
  /** Secrets shown once must be dismissed on purpose, not by a stray click. */
  sticky?: boolean
}
interface ConfirmOptions {
  title: string
  description: ReactNode
  action: string
  destructive?: boolean
  run: () => Promise<unknown>
}
interface Dialogs {
  open: (options: DialogOptions) => void
  close: () => void
  confirm: (options: ConfirmOptions) => void
}

const DialogContext = createContext<Dialogs | null>(null)
export const useDialogs = () => useContext(DialogContext)!

export function DialogProvider({ children }: { children: ReactNode }) {
  const [dialog, setDialog] = useState<(DialogOptions & { key: number }) | null>(null)
  const [question, setQuestion] = useState<ConfirmOptions | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const count = useRef(0)
  const open = useCallback((options: DialogOptions) => setDialog({ ...options, key: ++count.current }), [])
  const close = useCallback(() => setDialog(null), [])
  const confirm = useCallback((options: ConfirmOptions) => {
    setError("")
    setQuestion(options)
  }, [])
  useEffect(() => {
    const leave = () => {
      setDialog((current) => (current?.sticky ? current : null))
      setQuestion(null)
    }
    addEventListener("hashchange", leave)
    return () => removeEventListener("hashchange", leave)
  }, [])
  const value = useMemo(() => ({ open, close, confirm }), [open, close, confirm])
  const keepOpen = (event: Event) => {
    if (dialog?.sticky) event.preventDefault()
  }

  async function answer() {
    if (!question) return
    setBusy(true)
    setError("")
    try {
      await question.run()
      setQuestion(null)
    } catch (reason) {
      setError((reason as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <DialogContext.Provider value={value}>
      {children}
      <Dialog open={!!dialog} onOpenChange={(next) => !next && close()}>
        {dialog && (
          <DialogContent
            key={dialog.key}
            showCloseButton={!dialog.sticky}
            onEscapeKeyDown={keepOpen}
            onInteractOutside={keepOpen}
            className={`flex max-h-[calc(100dvh-2rem)] flex-col overflow-hidden ${dialog.wide ? "sm:max-w-3xl" : "sm:max-w-lg"}`}
            {...(dialog.description ? {} : { "aria-describedby": undefined })}
          >
            <DialogHeader>
              <DialogTitle className="pr-10 wrap-anywhere">{dialog.title}</DialogTitle>
              {dialog.description && <DialogDescription>{dialog.description}</DialogDescription>}
            </DialogHeader>
            <div className="-mx-4 min-h-0 overflow-y-auto px-4 pb-1">{dialog.body}</div>
          </DialogContent>
        )}
      </Dialog>
      <AlertDialog open={!!question} onOpenChange={(next) => !next && !busy && setQuestion(null)}>
        {question && (
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>{question.title}</AlertDialogTitle>
              <AlertDialogDescription>{question.description}</AlertDialogDescription>
            </AlertDialogHeader>
            {error && (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
            <AlertDialogFooter>
              <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
              <Button variant={question.destructive ? "destructive" : "default"} disabled={busy} onClick={answer}>
                {busy && <Spinner />}
                {question.action}
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        )}
      </AlertDialog>
    </DialogContext.Provider>
  )
}

/** Runs an action outside a form and reports its failure as a toast. */
export async function attempt(work: () => Promise<unknown>, success?: string) {
  try {
    await work()
    if (success) toast.success(success)
  } catch (error) {
    toast.error((error as Error).message)
  }
}
