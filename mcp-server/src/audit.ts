import { createHash } from "node:crypto"
import { logger } from "./logger.js"
import type { Store } from "./store.js"

// One row per tool call that reaches a handler: ok, error or denied. Arguments
// are recorded as a digest plus their key names, never verbatim — a search
// query can be as personal as the entries it finds.

export type AuditOutcome = "ok" | "denied" | "error"

function canonicalize(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null"
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`
  return `{${Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${JSON.stringify(k)}:${canonicalize(v)}`)
    .join(",")}}`
}

export function recordToolCall(
  store: Store,
  params: {
    jti: string
    userId: number
    tool: string
    args: Record<string, unknown>
    outcome: AuditOutcome
    detail?: string
    durationMs?: number
  }
): void {
  const digest = createHash("sha256").update(canonicalize(params.args)).digest("hex")
  const keys = Object.keys(params.args).sort().join(",")
  // The structured log lands even when the database write is what is failing.
  logger.info("mcp_tool_call", {
    jti: params.jti,
    userId: params.userId,
    tool: params.tool,
    argsDigest: digest,
    argKeys: keys,
    outcome: params.outcome,
    detail: params.detail,
    durationMs: params.durationMs,
  })
  try {
    store
      .prepare(
        `INSERT INTO mcp_audit (at, jti, user_id, tool, args_digest, outcome, detail, duration_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        Date.now(),
        params.jti,
        params.userId,
        params.tool,
        digest,
        params.outcome,
        params.detail ? params.detail.slice(0, 500) : keys ? `args:${keys}` : null,
        params.durationMs ?? null
      )
  } catch (err) {
    // Never turn a successful tool call into an error over an audit write.
    logger.error("mcp_audit_write_failed", { tool: params.tool, error: err instanceof Error ? err.message : String(err) })
  }
}
