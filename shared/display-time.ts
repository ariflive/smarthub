const dubaiDateTime = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Dubai',
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
  hourCycle: 'h12',
})

export function formatDubaiDateTime(value: string | null | undefined): string | null {
  if (!value) return null
  const milliseconds = Date.parse(value)
  if (!Number.isFinite(milliseconds)) return null
  const parts = Object.fromEntries(dubaiDateTime.formatToParts(milliseconds).map(({ type, value }) => [type, value]))
  return `${parts.day} ${parts.month} ${parts.year}, ${Number(parts.hour)}:${parts.minute} ${parts.dayPeriod.toUpperCase()}`
}

export function formatCooldown(seconds: number) {
  const remaining = Math.max(0, Math.ceil(seconds))
  const minutes = Math.floor(remaining / 60)
  return minutes ? `${minutes}m ${remaining % 60}s` : `${remaining}s`
}
