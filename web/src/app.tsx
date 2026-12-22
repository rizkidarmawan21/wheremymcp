import { useCallback, useEffect, useMemo, useState } from "react"

import { DialogProvider } from "@/components/dialogs"
import { OwnerContext } from "@/components/owner"
import { Load } from "@/components/page"
import { Shell } from "@/components/shell"
import { Toaster } from "@/components/ui/sonner"
import { TooltipProvider } from "@/components/ui/tooltip"
import { api, setCsrf, setSignedOutHandler, useQuery, v1 } from "@/lib/api"
import { Claim, Login } from "@/pages/auth"

interface Session {
  authenticated: boolean
  csrf_token?: string
  mfa_enabled: boolean
}

export function App() {
  return (
    <TooltipProvider>
      <Gate />
      <Toaster />
    </TooltipProvider>
  )
}

function Gate() {
  const [signedIn, setSignedIn] = useState(false)
  const [mfa, setMfa] = useState(false)
  const [stopped, setStopped] = useState(false)
  const [session, setSession] = useState(0)
  const signOut = useCallback(() => {
    setCsrf("")
    setSignedIn(false)
    setSession((previous) => previous + 1)
  }, [])
  const start = useQuery(async () => {
    const [setup, session] = await Promise.all([v1<{ claimed: boolean }>("setup"), api<Session>("/auth/session")])
    setMfa(session.mfa_enabled)
    setCsrf(session.csrf_token ?? "")
    setSignedIn(session.authenticated)
    return setup
  })
  useEffect(() => setSignedOutHandler(signOut), [signOut])
  const owner = useMemo(() => ({ mfa, setMfa, stopped, setStopped, signOut }), [mfa, stopped, signOut])

  return (
    <OwnerContext.Provider value={owner}>
      {/* A new key closes every open dialog when the session ends. */}
      <DialogProvider key={session}>
        {start.data?.claimed && signedIn ? (
          <Shell />
        ) : (
          <main className="flex min-h-svh items-center justify-center bg-muted/40 p-4">
            <div className="w-full max-w-sm">
              <Load query={start}>
                {(setup) => (setup.claimed ? <Login onDone={start.reload} /> : <Claim onDone={start.reload} />)}
              </Load>
            </div>
          </main>
        )}
      </DialogProvider>
    </OwnerContext.Provider>
  )
}
