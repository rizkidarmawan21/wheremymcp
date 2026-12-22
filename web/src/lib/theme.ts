import { useSyncExternalStore } from "react"

type Theme = "light" | "dark"
const key = "wheremymcp-theme"
const listeners = new Set<() => void>()

function stored(): Theme | null {
  try {
    const value = localStorage.getItem(key)
    return value === "light" || value === "dark" ? value : null
  } catch {
    return null
  }
}

let theme: Theme = stored() ?? (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light")

export function applyTheme() {
  document.documentElement.classList.toggle("dark", theme === "dark")
  document.documentElement.style.colorScheme = theme
}

export function useTheme() {
  const value = useSyncExternalStore(
    (notify) => {
      listeners.add(notify)
      return () => listeners.delete(notify)
    },
    () => theme
  )
  return {
    theme: value,
    toggleTheme: () => {
      theme = theme === "dark" ? "light" : "dark"
      applyTheme()
      try {
        localStorage.setItem(key, theme)
      } catch {
        // The theme still applies when browser storage is disabled.
      }
      listeners.forEach((notify) => notify())
    },
  }
}
