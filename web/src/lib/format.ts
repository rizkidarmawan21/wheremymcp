const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" })
const relative = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" })

export const formatDate = (value?: number | null) => (value ? dateTime.format(value) : "Never")

export function formatAgo(value?: number | null) {
  if (!value) return "Never"
  const minutes = Math.round((value - Date.now()) / 60_000)
  if (Math.abs(minutes) < 60) return relative.format(minutes, "minute")
  if (Math.abs(minutes) < 24 * 60) return relative.format(Math.round(minutes / 60), "hour")
  if (Math.abs(minutes) < 30 * 24 * 60) return relative.format(Math.round(minutes / 1440), "day")
  return dateTime.format(value)
}

export const plural = (count: number, one: string, many = `${one}s`) =>
  `${count.toLocaleString()} ${count === 1 ? one : many}`

export const formatBytes = (bytes: number) =>
  bytes < 1024 ? `${bytes} B` : bytes < 1024 ** 2 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 ** 2).toFixed(1)} MB`

/** First sentence of a tool description, without its example and hint blocks. */
export function summarize(description: string) {
  const text = description.split(/<(?:examples|hints)>/i)[0]!.replace(/\s+/g, " ").trim()
  const sentence = text.match(/^.*?[.!?](?:\s|$)/)?.[0].trim() || text
  return sentence.length > 200 ? `${sentence.slice(0, 197).replace(/\s+\S*$/, "")}…` : sentence || "No description supplied."
}
