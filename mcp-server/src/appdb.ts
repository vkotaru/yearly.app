import Database from "better-sqlite3"
import { logger } from "./logger.js"

// ──────────────────────────────────────────────────────────
// The app's database, opened READ-ONLY.
//
// Two locks, and the second is the one that matters:
//
//   1. `readonly: true` here, so SQLite refuses writes from this handle.
//   2. The volume is mounted `:ro` in docker-compose.yml, so the KERNEL refuses
//      them — even from a handle a compromised process opens itself. SQLite has
//      no roles, so this mount is the equivalent of a least-privilege DB role.
//
// The app runs in WAL mode. A read-only WAL database can be read while the app
// writes to it as long as the app's -wal and -shm files exist, which they do
// whenever the app is up. So the handle is opened lazily and re-opened after a
// failure, rather than once at boot: the connector may start first, and the
// app may restart under it.
// ──────────────────────────────────────────────────────────

export type AppDb = Database.Database

export function appDbOpener(path: string): () => AppDb {
  let handle: AppDb | null = null
  return () => {
    if (handle?.open) return handle
    try {
      handle = new Database(path, { readonly: true, fileMustExist: true })
      handle.pragma("query_only = ON")
      return handle
    } catch (err) {
      handle = null
      logger.error("app_db_unavailable", {
        path,
        error: err instanceof Error ? err.message : String(err),
      })
      throw err
    }
  }
}
