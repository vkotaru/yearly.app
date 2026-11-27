// ──────────────────────────────────────────────────────────
// MCP scopes, enforced server-side per tool from the token's ROW, never from
// what the client claims.
//
// `offline_access` grants no data: it is what a client must be able to ask for
// to be issued a refresh token. Leaving it out of `scopes_supported` is why a
// connector works for exactly one hour and then dies silently.
//
// A scope's meaning never widens after people have consented to it. Write
// tools, if they ever exist, get a new scope (`entries:write`) that old grants
// simply do not hold.
// ──────────────────────────────────────────────────────────

export const TOOL_SCOPES = ["entries:read"] as const
export type ToolScope = (typeof TOOL_SCOPES)[number]

export const OFFLINE_ACCESS = "offline_access"
export const SUPPORTED_SCOPES = [...TOOL_SCOPES, OFFLINE_ACCESS] as const
export const DEFAULT_SCOPES: string[] = ["entries:read", OFFLINE_ACCESS]

const KNOWN = new Set<string>(SUPPORTED_SCOPES)

/**
 * Parse a space-delimited `scope`. Unknown scopes are DROPPED, not rejected
 * (RFC 6749 §3.3 allows a narrower grant), so the failure mode is less access
 * than asked for. A grant that could read nothing gets the defaults.
 */
export function parseScopes(raw: string | null | undefined): string[] {
  const requested = Array.from(
    new Set(
      (raw ?? "")
        .split(/\s+/)
        .map((s) => s.trim())
        .filter((s) => KNOWN.has(s))
    )
  )
  if (requested.length === 0 || requested.every((s) => s === OFFLINE_ACCESS)) return [...DEFAULT_SCOPES]
  return requested
}

export function serializeScopes(scopes: readonly string[]): string {
  return scopes.join(" ")
}

/** Plain-words consent copy. The consent screen is the only place the user sees it. */
export const SCOPE_DESCRIPTIONS: Record<string, string> = {
  "entries:read":
    "Read every planner entry you can see in Yearly — yours, and the ones others shared with you — " +
    "including titles, descriptions, links, travel times, checklists and comments",
  [OFFLINE_ACCESS]: "Stay connected without asking you again (refresh its own access)",
}
