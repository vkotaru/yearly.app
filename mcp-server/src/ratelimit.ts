// ──────────────────────────────────────────────────────────
// Fixed-window limiter, keyed by (bucket, identifier).
//
// §5.1 / §11.5 — THE KEY IS (client_ip, identifier), NOT EITHER ALONE, AND THE
// REASONING IS THE OPPOSITE OF THE APP'S.
//
// Inside the app, everything arrives through one sidecar and shares one source
// address, so an IP-keyed limit would be a single global bucket and the app's
// own throttles are identifier-only for that reason. Out here the caller is the
// public internet and the IP is the only thing that distinguishes two attackers
// — so it goes back in.
//
// But whether Tailscale Funnel forwards a real client IP is UNVERIFIED (§11.5).
// If it does not, every IP-keyed limiter silently degrades to one global bucket
// with no error anywhere. That is why the composite key exists: with a useless
// IP the limit still bites per identifier, and with a useful one it bites per
// (attacker, identifier) rather than letting one IP exhaust everyone's budget.
//
// In-memory on purpose. One process, one instance; a Redis dependency in the
// internet-facing container would be a second network parser for no gain here.
// ──────────────────────────────────────────────────────────

interface WindowState {
  count: number
  resetAt: number
}

export interface BucketConfig {
  bucket: string
  limit: number
  windowMs: number
}

export interface RateLimitResult {
  ok: boolean
  remaining: number
  resetInSeconds: number
}

const state = new Map<string, Map<string, WindowState>>()

const EVICT_INTERVAL_MS = 60_000
let evictTimer: NodeJS.Timeout | null = null
function scheduleEviction() {
  if (evictTimer) return
  evictTimer = setInterval(() => {
    const now = Date.now()
    for (const bucket of state.values()) {
      for (const [key, window] of bucket) {
        if (window.resetAt <= now) bucket.delete(key)
      }
    }
  }, EVICT_INTERVAL_MS)
  evictTimer.unref?.()
}

/**
 * @param identifier the thing being protected — a client id, a jti, a user id.
 *        Pass "" only where there genuinely is none.
 * @param clientIp   the caller. Composed with the identifier; see the note above.
 */
export function rateLimit(
  config: BucketConfig,
  identifier: string,
  clientIp: string
): RateLimitResult {
  scheduleEviction()

  let bucket = state.get(config.bucket)
  if (!bucket) {
    bucket = new Map()
    state.set(config.bucket, bucket)
  }

  const key = `${clientIp}\0${identifier}`
  const now = Date.now()
  const existing = bucket.get(key)

  if (!existing || existing.resetAt <= now) {
    bucket.set(key, { count: 1, resetAt: now + config.windowMs })
    return { ok: true, remaining: config.limit - 1, resetInSeconds: Math.ceil(config.windowMs / 1000) }
  }

  existing.count += 1
  return {
    ok: existing.count <= config.limit,
    remaining: Math.max(0, config.limit - existing.count),
    resetInSeconds: Math.max(1, Math.ceil((existing.resetAt - now) / 1000)),
  }
}

export const LIMITS = {
  /** Tool calls, per token. A runaway agent must not spend the account's budget. */
  tool: { bucket: "tool", limit: 60, windowMs: 60_000 },
  /** Tool calls, per account, across every token it has issued. */
  account: { bucket: "account", limit: 120, windowMs: 60_000 },
  /** Token exchange and revocation. Unauthenticated and internet-facing. */
  token: { bucket: "token", limit: 30, windowMs: 60_000 },
  /** Dynamic client registration. A legitimate client registers about once. */
  register: { bucket: "register", limit: 5, windowMs: 60 * 60_000 },
  /**
   * Consent-form submissions. There is no password to guess here — approval is
   * a Google sign-in, verified against Google's keys — so this only stops one
   * caller from making us verify ID tokens in a loop.
   */
  authorize: { bucket: "authorize", limit: 20, windowMs: 60_000 },
} as const
