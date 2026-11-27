// Calendar-date arithmetic on 'YYYY-MM-DD' strings, all in UTC so no host
// timezone or DST transition can shift a day. Entries in Yearly are calendar
// days with no zone; only "today" depends on one (MCP_TIMEZONE).

export const DAY_RE = /^\d{4}-\d{2}-\d{2}$/

export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate()
}

export function isoDate(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`
}

/** True only for a real calendar day — '2026-02-30' is well-formed and false. */
export function isCalendarDay(value: string): boolean {
  if (!DAY_RE.test(value)) return false
  const [y, m, d] = value.split("-").map(Number)
  return m >= 1 && m <= 12 && d >= 1 && d <= daysInMonth(y, m)
}

function toUtc(day: string): number {
  const [y, m, d] = day.split("-").map(Number)
  return Date.UTC(y, m - 1, d)
}

export function addDays(day: string, n: number): string {
  const t = new Date(toUtc(day) + n * 86_400_000)
  return isoDate(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate())
}

/** b − a in whole days. */
export function diffDays(a: string, b: string): number {
  return Math.round((toUtc(b) - toUtc(a)) / 86_400_000)
}

export function yearOf(day: string): number {
  return Number(day.slice(0, 4))
}

export function todayIn(timeZone: string, now = new Date()): string {
  // en-CA formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now)
}
