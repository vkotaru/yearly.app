import { createHash } from "node:crypto"
import { createRemoteJWKSet, jwtVerify } from "jose"
import { GOOGLE_CLIENT_ID } from "./config.js"
import { logger } from "./logger.js"

// ──────────────────────────────────────────────────────────
// Who is approving a grant: a Google ID token from Sign in with Google on the
// consent screen — the same identity, client ID and allowlist the app itself
// logs in with. Yearly has no passwords, so there is nothing else to type.
//
// Verified here with Google's published keys rather than google-auth-library,
// which is the app's dependency and stays out of this tree. The checks are the
// ones Google documents: signature, issuer, audience = our client ID, expiry,
// email_verified — plus a NONCE derived from the consent form's own token, so
// an ID token minted for one consent page cannot approve a different grant.
// ──────────────────────────────────────────────────────────

export interface GoogleIdentity {
  sub: string
  email: string
}

export type VerifyGoogle = (idToken: string, expectedNonce: string) => Promise<GoogleIdentity | null>

const GOOGLE_ISSUERS = ["https://accounts.google.com", "accounts.google.com"]
let jwks: ReturnType<typeof createRemoteJWKSet> | null = null

/** The nonce the consent page hands Google, bound to that page's consent token. */
export function googleNonceFor(consentToken: string): string {
  return createHash("sha256").update(`yearly-mcp-consent:${consentToken}`).digest("base64url")
}

export const verifyGoogleIdToken: VerifyGoogle = async (idToken, expectedNonce) => {
  jwks ??= createRemoteJWKSet(new URL("https://www.googleapis.com/oauth2/v3/certs"))
  try {
    const { payload } = await jwtVerify(idToken, jwks, {
      issuer: GOOGLE_ISSUERS,
      audience: GOOGLE_CLIENT_ID,
      // The token is used the moment it is minted; an old one is a replay.
      maxTokenAge: "10m",
    })
    if (payload.nonce !== expectedNonce) {
      logger.warn("google_nonce_mismatch")
      return null
    }
    if (payload.email_verified !== true || typeof payload.email !== "string" || typeof payload.sub !== "string") {
      return null
    }
    return { sub: payload.sub, email: payload.email.toLowerCase() }
  } catch (err) {
    logger.warn("google_id_token_rejected", { error: err instanceof Error ? err.message : String(err) })
    return null
  }
}
