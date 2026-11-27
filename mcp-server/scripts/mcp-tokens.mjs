// Operator tool for the connector's grants. Runs inside the mcp container:
//
//   docker compose exec mcp node scripts/mcp-tokens.mjs list
//   docker compose exec mcp node scripts/mcp-tokens.mjs revoke <jti>
//   docker compose exec mcp node scripts/mcp-tokens.mjs revoke-all
//
// Revocation takes effect on the next tool call (every call looks the token up).
// This does not need the token in hand, so it works when the client is the
// thing being cut off.
import Database from "better-sqlite3"

const path = process.env.MCP_STORE_PATH
if (!path) {
  console.error("MCP_STORE_PATH is not set (run this inside the mcp container).")
  process.exit(1)
}
const db = new Database(path, { fileMustExist: true })
const [cmd, arg] = process.argv.slice(2)
const iso = (ms) => (ms ? new Date(ms).toISOString().replace(/\.\d+Z$/, "Z") : "-")

if (cmd === "list") {
  const rows = db
    .prepare(
      `SELECT t.jti, t.user_id, t.name, t.scopes, t.created_at, t.last_used_at, t.refresh_expires_at
       FROM mcp_tokens t WHERE t.revoked_at IS NULL ORDER BY t.created_at DESC`
    )
    .all()
  if (rows.length === 0) console.log("No live grants.")
  for (const r of rows) {
    console.log(
      `${r.jti}  user ${r.user_id}  ${r.name}\n    scopes: ${r.scopes}\n    created ${iso(r.created_at)}  ` +
        `last used ${iso(r.last_used_at)}  refresh until ${iso(r.refresh_expires_at)}`
    )
  }
} else if (cmd === "revoke" && arg) {
  const n = db.prepare(`UPDATE mcp_tokens SET revoked_at = ? WHERE jti = ? AND revoked_at IS NULL`).run(Date.now(), arg)
  console.log(n.changes ? `Revoked ${arg}.` : `No live token with jti ${arg}.`)
} else if (cmd === "revoke-all") {
  const n = db.prepare(`UPDATE mcp_tokens SET revoked_at = ? WHERE revoked_at IS NULL`).run(Date.now())
  console.log(`Revoked ${n.changes} token(s). Every client must re-authorize.`)
} else {
  console.log("usage: mcp-tokens.mjs list | revoke <jti> | revoke-all")
  process.exit(1)
}
