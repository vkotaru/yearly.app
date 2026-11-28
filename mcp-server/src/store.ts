import Database from "better-sqlite3"
import { mkdirSync } from "node:fs"
import { dirname } from "node:path"

// ──────────────────────────────────────────────────────────
// The connector's OWN database: OAuth clients, auth codes, tokens and the
// tool-call audit log. Nothing else.
//
// It is a separate SQLite file from the app's, on a volume only this container
// mounts. The app's database is mounted read-only (appdb.ts), so this is the
// only place the connector can write at all — and nothing in it is a credential
// the app would accept.
//
// Times are integer milliseconds, not SQLite datetime() strings: the app's
// `datetime('now')` vs ISO-string comparison is a known source of bugs there,
// and none of these columns ever needs to be read by a human in SQL.
// ──────────────────────────────────────────────────────────

export type Store = Database.Database

export function openStore(path: string): Store {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true })
  const db = new Database(path)
  db.pragma("journal_mode = WAL")
  db.pragma("foreign_keys = ON")
  db.exec(`
    CREATE TABLE IF NOT EXISTS mcp_clients (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      client_id TEXT NOT NULL UNIQUE,
      client_name TEXT NOT NULL,
      redirect_uris TEXT NOT NULL,          -- JSON array
      created_at INTEGER NOT NULL,
      last_used_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS mcp_auth_codes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code_hash TEXT NOT NULL UNIQUE,        -- sha256, never the code itself
      client_id INTEGER NOT NULL REFERENCES mcp_clients(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL,              -- the app's users.id
      google_sub TEXT NOT NULL,              -- pins the grant to that Google account
      redirect_uri TEXT NOT NULL,
      code_challenge TEXT NOT NULL,
      scopes TEXT NOT NULL,                  -- space-separated
      resource TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      consumed_at INTEGER,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS mcp_tokens (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      jti TEXT NOT NULL UNIQUE,
      user_id INTEGER NOT NULL,
      google_sub TEXT NOT NULL,
      -- SET NULL, not CASCADE: evicting an idle client registration must not
      -- disconnect a working connector (see evictClientsOverCap).
      client_id INTEGER REFERENCES mcp_clients(id) ON DELETE SET NULL,
      name TEXT NOT NULL,
      scopes TEXT NOT NULL,
      refresh_token_hash TEXT UNIQUE,
      expires_at INTEGER NOT NULL,
      refresh_expires_at INTEGER,
      revoked_at INTEGER,
      last_used_at INTEGER,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS mcp_tokens_user ON mcp_tokens(user_id, client_id);

    -- Credentials for the INTERNAL listener only (service-tokens.ts). Separate
    -- from mcp_tokens so no OAuth path (refresh reuse, revoke-all) can touch
    -- them, and no service-token path can touch a grant.
    CREATE TABLE IF NOT EXISTS mcp_service_tokens (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,       -- sha256, never the token itself
      user_id INTEGER NOT NULL,              -- the app's users.id
      google_sub TEXT NOT NULL,              -- pins it to that Google account
      email TEXT NOT NULL,                   -- for list/rotate; the check reads the app's row
      scopes TEXT NOT NULL,                  -- space-separated, re-read every call
      created_at INTEGER NOT NULL,
      last_used_at INTEGER,
      expires_at INTEGER,
      revoked_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS mcp_service_tokens_name ON mcp_service_tokens(name);

    CREATE TABLE IF NOT EXISTS mcp_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at INTEGER NOT NULL,
      jti TEXT,
      user_id INTEGER,
      tool TEXT NOT NULL,
      args_digest TEXT NOT NULL,
      outcome TEXT NOT NULL,                 -- ok | error | denied
      detail TEXT,
      duration_ms INTEGER
    );
  `)
  return db
}
