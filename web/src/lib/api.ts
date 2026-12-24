import { useCallback, useEffect, useRef, useState } from "react"
import { toast } from "sonner"

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfterMs: number
  ) {
    super(message)
  }
}

// Kept in memory only; a reload recovers it from GET /auth/session.
let csrf = ""
let onSignedOut = () => {}
export const setCsrf = (token: string) => {
  csrf = token
}
export const setSignedOutHandler = (handler: () => void) => {
  onSignedOut = handler
}

async function send(path: string, method: string, body: unknown, accept: string) {
  const headers: Record<string, string> = { Accept: accept }
  if (method !== "GET") {
    headers["Content-Type"] = "application/json"
    if (csrf) headers["x-csrf-token"] = csrf
  }
  let response: Response
  try {
    response = await fetch(path, {
      method,
      headers,
      credentials: "same-origin",
      body: method === "GET" ? undefined : JSON.stringify(body ?? {}),
    })
  } catch {
    throw new Error("Cannot reach this instance. Check that it is running, then retry.")
  }
  if (response.ok) return response
  const data = await response.json().catch(() => ({}))
  if (csrf && (response.status === 401 || (response.status === 403 && data.message === "Owner session required"))) {
    csrf = ""
    onSignedOut()
  }
  const message = data.message || data.error || `Request failed (${response.status})`
  const wait = (Number(response.headers.get("retry-after")) || 1) * 1000
  throw new ApiError(
    data.request_id ? `${message} (request ${data.request_id})` : message,
    response.status,
    Math.min(60_000, Math.max(1_000, wait))
  )
}

export async function api<T = any>(path: string, method = "GET", body?: unknown): Promise<T> {
  const response = await send(path, method, body, "application/json")
  return response.json().catch(() => ({})) as Promise<T>
}

export const v1 = <T = any>(path: string, method = "GET", body?: unknown) => api<T>(`/api/v1/${path}`, method, body)

export function saveFile(name: string, blob: Blob) {
  const url = URL.createObjectURL(blob)
  const link = document.createElement("a")
  link.href = url
  link.download = name
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export async function downloadBackup(name: string, body: unknown) {
  const response = await send(
    `/api/v1/backups/${encodeURIComponent(name)}/download`,
    "POST",
    body,
    "application/octet-stream"
  )
  saveFile(name, await response.blob())
}

export interface Query<T> {
  data?: T
  error?: Error
  loading: boolean
  reload: () => Promise<void>
}

/** Loads a view's data once and again on `reload`, keeping the old data on screen meanwhile. `quiet` leaves a failed reload to the page. */
export function useQuery<T>(load: () => Promise<T>, { quiet = false } = {}): Query<T> {
  const [state, setState] = useState<{ data?: T; error?: Error; loading: boolean }>({ loading: true })
  const latest = useRef(load)
  latest.current = load
  const run = useRef(0)
  const loaded = useRef(false)
  const reload = useCallback(async () => {
    const id = ++run.current
    setState((previous) => ({ ...previous, loading: true }))
    try {
      const data = await latest.current()
      if (id !== run.current) return
      loaded.current = true
      setState({ data, loading: false })
    } catch (error) {
      if (id === run.current && loaded.current && !quiet) toast.error((error as Error).message)
      if (id === run.current) setState((previous) => ({ ...previous, error: error as Error, loading: false }))
    }
  }, [quiet])
  useEffect(() => {
    void reload()
    return () => {
      run.current++
    }
  }, [reload])
  return { ...state, reload }
}
