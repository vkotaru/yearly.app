import type { AppDb } from "./appdb.js"
import { daysInMonth, isoDate } from "./dates.js"

// ──────────────────────────────────────────────────────────
// THE CHOKEPOINT. Every read of yearly data goes through this module, and it is
// the only thing enforcing the app's visibility rule here:
//
//   an entry is visible to a user if it is not soft-deleted AND
//   (it is shared — is_private = 0 or NULL — OR the user owns it)
//
// That is the same filter as server/src/routes/entries.ts. Todos and comments
// are reachable only through a visible entry. `npm run chokepoint` fails the
// build if tools.ts ever runs SQL of its own.
//
// Columns are listed explicitly, never `SELECT *`, so a column the app adds
// later is not exposed to the internet until someone adds it here on purpose.
// ──────────────────────────────────────────────────────────

/** A non-int here is a bug that would otherwise become a data leak, so it throws. */
function assertUserId(userId: number): void {
  if (!Number.isInteger(userId) || userId <= 0) {
    throw new TypeError(`userId must be a positive integer, got ${String(userId)}`)
  }
}

const VISIBLE = `e.deleted_at IS NULL AND (e.is_private = 0 OR e.is_private IS NULL OR e.user_id = @userId)`

const ENTRY_COLUMNS = `
  e.id, e.year, e.month, e.end_month, e.day_start, e.day_end,
  e.title, e.description, e.url, e.category, e.emoji,
  e.departure_time, e.arrival_time, e.start_time, e.end_time, e.timezone,
  e.is_private, e.is_tentative, e.user_id,
  u.name AS owner_name,
  (SELECT COUNT(*) FROM todos t
     WHERE t.entry_id = e.id AND t.completed = 0 AND t.deleted_at IS NULL) AS open_todos`

export interface EntryRow {
  id: number
  year: number
  month: number
  end_month: number | null
  day_start: number
  day_end: number
  title: string | null
  description: string | null
  url: string | null
  category: string | null
  emoji: string | null
  departure_time: string | null
  arrival_time: string | null
  start_time: string | null
  end_time: string | null
  timezone: string | null
  is_private: number | null
  is_tentative: number | null
  user_id: number | null
  owner_name: string | null
  open_todos: number
}

/** Visible entries whose year is in [fromYear, toYear], in calendar order. */
export function visibleEntriesInYears(db: AppDb, userId: number, fromYear: number, toYear: number): EntryRow[] {
  assertUserId(userId)
  return db
    .prepare(
      `SELECT ${ENTRY_COLUMNS}
       FROM entries e LEFT JOIN users u ON u.id = e.user_id
       WHERE ${VISIBLE} AND e.year BETWEEN @fromYear AND @toYear
       ORDER BY e.year, e.month, e.day_start, e.id`
    )
    .all({ userId, fromYear, toYear }) as EntryRow[]
}

export function visibleEntryById(db: AppDb, userId: number, id: number): EntryRow | null {
  assertUserId(userId)
  const row = db
    .prepare(
      `SELECT ${ENTRY_COLUMNS}
       FROM entries e LEFT JOIN users u ON u.id = e.user_id
       WHERE ${VISIBLE} AND e.id = @id`
    )
    .get({ userId, id }) as EntryRow | undefined
  return row ?? null
}

export function todosOfVisibleEntry(
  db: AppDb,
  userId: number,
  entryId: number
): { text: string; completed: number }[] {
  assertUserId(userId)
  return db
    .prepare(
      `SELECT t.text, t.completed
       FROM todos t JOIN entries e ON e.id = t.entry_id
       WHERE ${VISIBLE} AND e.id = @entryId AND t.deleted_at IS NULL
       ORDER BY t.sort_order, t.id`
    )
    .all({ userId, entryId }) as { text: string; completed: number }[]
}

export function commentsOfVisibleEntry(
  db: AppDb,
  userId: number,
  entryId: number
): { text: string; author: string | null; created_at: string }[] {
  assertUserId(userId)
  return db
    .prepare(
      `SELECT c.text, c.author, c.created_at
       FROM comments c JOIN entries e ON e.id = c.entry_id
       WHERE ${VISIBLE} AND e.id = @entryId AND c.deleted_at IS NULL
       ORDER BY c.created_at, c.id`
    )
    .all({ userId, entryId }) as { text: string; author: string | null; created_at: string }[]
}

// ── Accounts (read by the OAuth layer, never by tools) ─────

export interface AppUser {
  id: number
  google_id: string
  email: string
  name: string
}

export function appUserByGoogleId(db: AppDb, googleId: string): AppUser | null {
  const row = db
    .prepare(`SELECT id, google_id, email, name FROM users WHERE google_id = ?`)
    .get(googleId) as AppUser | undefined
  return row ?? null
}

/** For minting a service token by address. Two accounts with one address is ambiguous: refuse. */
export function appUserByEmail(db: AppDb, email: string): AppUser | null {
  const rows = db
    .prepare(`SELECT id, google_id, email, name FROM users WHERE lower(trim(email)) = ?`)
    .all(email.trim().toLowerCase()) as AppUser[]
  if (rows.length > 1) throw new Error(`More than one Yearly account has the address ${email}.`)
  return rows[0] ?? null
}

export function appUserById(db: AppDb, id: number): AppUser | null {
  assertUserId(id)
  const row = db.prepare(`SELECT id, google_id, email, name FROM users WHERE id = ?`).get(id) as
    | AppUser
    | undefined
  return row ?? null
}

// ── Row → calendar dates ───────────────────────────────────

/**
 * An entry's first and last day as YYYY-MM-DD. The app stores month/day
 * numbers and its validation allows day 31 in any month, so days are clamped
 * to the real month length; a corrupt end before start collapses to one day.
 */
export function entrySpan(row: Pick<EntryRow, "year" | "month" | "end_month" | "day_start" | "day_end">): {
  startDate: string
  endDate: string
} {
  const endMonth = row.end_month ?? row.month
  const startDate = isoDate(row.year, row.month, Math.min(row.day_start, daysInMonth(row.year, row.month)))
  const endDate = isoDate(row.year, endMonth, Math.min(row.day_end, daysInMonth(row.year, endMonth)))
  return endDate < startDate ? { startDate, endDate: startDate } : { startDate, endDate }
}
