import { createContext, useContext } from "react"

export interface Owner {
  mfa: boolean
  setMfa: (enabled: boolean) => void
  stopped: boolean
  setStopped: (stopped: boolean) => void
  signOut: () => void
}
export const OwnerContext = createContext<Owner | null>(null)
export const useOwner = () => useContext(OwnerContext)!
