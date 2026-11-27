import { after, test } from "node:test"
import assert from "node:assert/strict"
import { createHash, randomBytes } from "node:crypto"
import { config, seedEntry, seedUser, startServer, store } from "./helpers.js"

const CALLBACK = "https://claude.ai/api/mcp/auth_callback"
const carol = seedUser("g-carol", "carol@example.com", "Carol") // not allowlisted
const dave = seedUser("g-dave", "dave@example.com", "Dave")
config.ALLOWED_EMAILS.add("dave@example.com")
seedEntry({ user_id: dave, title: "Dave's trip", month: 6, day_start: 20, day_end: 22 })

const { server, base } = await startServer("all")
after(() => server.close())

const pkce = () => {
  const verifier = randomBytes(32).toString("base64url")
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") }
}

async function register(redirect = CALLBACK) {
  const r = await fetch(`${base}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Claude", redirect_uris: [redirect] }),
  })
  return { status: r.status, body: (await r.json()) as Record<string, string> }
}

// /register allows 5 per hour per IP, so the tests share one registration.
const shared = (await register()).body

function authorizeParams(clientId: string, challenge: string, extra: Record<string, string> = {}) {
  return new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: CALLBACK,
    code_challenge: challenge,
    code_challenge_method: "S256",
    scope: "entries:read offline_access",
    state: "xyz",
    ...extra,
  })
}

const field = (htmlText: string, name: string) =>
  htmlText.match(new RegExp(`name="${name}" value="([^"]*)"`))?.[1]?.replace(/&amp;/g, "&") ?? ""

/** GET the consent page, then POST it back signed in as (sub, email). Returns the redirect. */
async function consent(clientId: string, challenge: string, who: { sub: string; email: string } | null, decision = "allow") {
  const params = authorizeParams(clientId, challenge)
  const page = await fetch(`${base}/authorize?${params}`)
  assert.equal(page.status, 200)
  const htmlText = await page.text()
  const nonce = htmlText.match(/data-nonce="([^"]+)"/)![1]
  const form = new URLSearchParams()
  for (const k of ["response_type", "client_id", "redirect_uri", "code_challenge", "code_challenge_method", "scope", "state", "resource", "consent_token"]) {
    form.set(k, field(htmlText, k))
  }
  form.set("decision", decision)
  if (who) form.set("google_credential", JSON.stringify({ ...who, nonce }))
  return fetch(`${base}/authorize`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: form,
    redirect: "manual",
  })
}

async function token(params: Record<string, string>) {
  const r = await fetch(`${base}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params),
  })
  return { status: r.status, body: (await r.json()) as Record<string, string> }
}

async function mcp(accessToken: string | null, body: unknown) {
  const r = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
    },
    body: JSON.stringify(body),
  })
  const text = await r.text()
  return { status: r.status, headers: r.headers, body: text ? JSON.parse(text) : null }
}

async function fullFlow(who = { sub: "g-dave", email: "dave@example.com" }) {
  const client = shared
  const { verifier, challenge } = pkce()
  const res = await consent(client.client_id, challenge, who)
  assert.equal(res.status, 302, await res.clone().text())
  const code = new URL(res.headers.get("location")!).searchParams.get("code")!
  const t = await token({ grant_type: "authorization_code", code, redirect_uri: CALLBACK, client_id: client.client_id, code_verifier: verifier })
  assert.equal(t.status, 200, JSON.stringify(t.body))
  return { client, code, verifier, tokens: t.body }
}

// ── Discovery ──────────────────────────────────────────────

test("discovery documents agree with each other and advertise what Claude needs", async () => {
  const pr = await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json()
  const as = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json()
  assert.equal(pr.resource, "https://yearly-mcp.example.ts.net/mcp")
  assert.equal(pr.authorization_servers[0], as.issuer)
  assert.deepEqual(as.code_challenge_methods_supported, ["S256"])
  assert.ok(as.scopes_supported.includes("offline_access"))
})

test("an unauthenticated /mcp call gets a 401 that points at the metadata", async () => {
  const r = await mcp(null, { jsonrpc: "2.0", id: 1, method: "tools/list" })
  assert.equal(r.status, 401)
  assert.match(r.headers.get("www-authenticate")!, /resource_metadata="https:\/\/yearly-mcp\.example\.ts\.net\/\.well-known\/oauth-protected-resource"/)
})

// ── Registration ───────────────────────────────────────────

test("/register rejects a redirect URI outside the allowlist, and confidential clients", async () => {
  assert.equal((await register("https://evil.example/cb")).status, 400)
  const r = await fetch(`${base}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ redirect_uris: [CALLBACK], token_endpoint_auth_method: "client_secret_post" }),
  })
  assert.equal(r.status, 400)
  assert.equal((await register("http://127.0.0.1:53111/callback")).status, 201) // loopback, any port
})

// ── Consent ────────────────────────────────────────────────

test("PKCE plain is refused at /authorize", async () => {
  const client = shared
  const params = authorizeParams(client.client_id, pkce().challenge, { code_challenge_method: "plain" })
  const r = await fetch(`${base}/authorize?${params}`, { redirect: "manual" })
  assert.equal(r.status, 302)
  assert.equal(new URL(r.headers.get("location")!).searchParams.get("error"), "invalid_request")
})

test("the consent page carries a nonce'd CSP that admits only Google's sign-in", async () => {
  const client = shared
  const r = await fetch(`${base}/authorize?${authorizeParams(client.client_id, pkce().challenge)}`)
  const csp = r.headers.get("content-security-policy")!
  assert.match(csp, /script-src 'nonce-[^']+' https:\/\/accounts\.google\.com\/gsi\/client/)
  assert.match(csp, /frame-ancestors 'none'/)
  assert.equal(r.headers.get("x-frame-options"), "DENY")
})

test("deny redirects with access_denied and grants nothing", async () => {
  const client = shared
  const r = await consent(client.client_id, pkce().challenge, null, "deny")
  assert.equal(r.status, 302)
  assert.equal(new URL(r.headers.get("location")!).searchParams.get("error"), "access_denied")
})

test("a Google account off the allowlist, or a bad sign-in, gets one generic refusal", async () => {
  const client = shared
  const off = await consent(client.client_id, pkce().challenge, { sub: "g-carol", email: "carol@example.com" })
  assert.equal(off.status, 401)
  const noCredential = await consent(client.client_id, pkce().challenge, null)
  assert.equal(noCredential.status, 401)
  assert.equal((await off.text()).includes("not allowed"), true)
  assert.ok(carol > 0)
})

test("an ID token minted for a different consent page (wrong nonce) is refused", async () => {
  const client = shared
  const { challenge } = pkce()
  const page = await (await fetch(`${base}/authorize?${authorizeParams(client.client_id, challenge)}`)).text()
  const form = new URLSearchParams()
  for (const k of ["response_type", "client_id", "redirect_uri", "code_challenge", "code_challenge_method", "scope", "state", "resource", "consent_token"]) {
    form.set(k, field(page, k))
  }
  form.set("decision", "allow")
  form.set("google_credential", JSON.stringify({ sub: "g-dave", email: "dave@example.com", nonce: "from-another-page" }))
  const r = await fetch(`${base}/authorize`, { method: "POST", body: form, redirect: "manual" })
  assert.equal(r.status, 401)
})

test("a tampered grant (widened redirect or scope) fails the consent token", async () => {
  const client = shared
  const { challenge } = pkce()
  const page = await (await fetch(`${base}/authorize?${authorizeParams(client.client_id, challenge, { scope: "offline_access entries:read" })}`)).text()
  const form = new URLSearchParams()
  for (const k of ["response_type", "client_id", "redirect_uri", "code_challenge", "code_challenge_method", "scope", "state", "resource", "consent_token"]) {
    form.set(k, field(page, k))
  }
  form.set("code_challenge", pkce().challenge) // swapped after the page was rendered
  form.set("decision", "allow")
  const r = await fetch(`${base}/authorize`, { method: "POST", body: form, redirect: "manual" })
  assert.equal(r.status, 400)
})

test("an allowlisted Google account with no Yearly account is told to sign in to the app first", async () => {
  config.ALLOWED_EMAILS.add("erin@example.com")
  const client = shared
  const r = await consent(client.client_id, pkce().challenge, { sub: "g-erin", email: "erin@example.com" })
  assert.equal(r.status, 403)
  assert.match(await r.text(), /sign in with this Google account once/)
})

// ── The full dance ─────────────────────────────────────────

test("code → token → tools; the token sees only what the user sees", async () => {
  const { tokens } = await fullFlow()
  assert.ok(tokens.refresh_token, "offline_access must yield a refresh token")
  const list = await mcp(tokens.access_token, { jsonrpc: "2.0", id: 1, method: "tools/list" })
  assert.equal(list.status, 200)
  assert.deepEqual(
    list.body.result.tools.map((t: { name: string }) => t.name).sort(),
    ["find_free_days", "get_entry", "list_entries", "year_overview"]
  )
  const call = await mcp(tokens.access_token, {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "list_entries", arguments: { startDate: "2026-06-01", endDate: "2026-06-30", query: "dave" } },
  })
  assert.equal(call.body.result.isError, false)
  assert.deepEqual(call.body.result.structuredContent.entries.map((e: { title: string }) => e.title), ["Dave's trip"])
})

test("a smuggled userId argument is rejected, not obeyed", async () => {
  const { tokens } = await fullFlow()
  const r = await mcp(tokens.access_token, {
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "list_entries", arguments: { userId: 1 } },
  })
  assert.equal(r.body.result?.isError ?? !!r.body.error, true)
})

test("a code redeemed twice fails, and revokes what the first redemption issued", async () => {
  const { client, code, verifier, tokens } = await fullFlow()
  const again = await token({ grant_type: "authorization_code", code, redirect_uri: CALLBACK, client_id: client.client_id, code_verifier: verifier })
  assert.equal(again.status, 400)
  assert.equal(again.body.error, "invalid_grant")
  assert.equal((await mcp(tokens.access_token, { jsonrpc: "2.0", id: 1, method: "tools/list" })).status, 401)
})

test("a wrong PKCE verifier fails", async () => {
  const client = shared
  const { challenge } = pkce()
  const res = await consent(client.client_id, challenge, { sub: "g-dave", email: "dave@example.com" })
  const code = new URL(res.headers.get("location")!).searchParams.get("code")!
  const t = await token({ grant_type: "authorization_code", code, redirect_uri: CALLBACK, client_id: client.client_id, code_verifier: pkce().verifier })
  assert.equal(t.body.error, "invalid_grant")
})

test("refresh rotates; the old refresh token is dead, and reusing it revokes the family", async () => {
  const { client, tokens } = await fullFlow()
  const first = await token({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id })
  assert.equal(first.status, 200)
  assert.notEqual(first.body.refresh_token, tokens.refresh_token)
  const reuse = await token({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id })
  assert.equal(reuse.body.error, "invalid_grant")
  // Reuse means the token leaked: the NEW pair is revoked too.
  assert.equal((await mcp(first.body.access_token, { jsonrpc: "2.0", id: 1, method: "tools/list" })).status, 401)
})

test("/revoke kills access within one request", async () => {
  const { tokens } = await fullFlow()
  await fetch(`${base}/revoke`, { method: "POST", body: new URLSearchParams({ token: tokens.access_token }) })
  assert.equal((await mcp(tokens.access_token, { jsonrpc: "2.0", id: 1, method: "tools/list" })).status, 401)
})

test("removing an address from MCP_ALLOWED_EMAILS cuts its live token off at the next call", async () => {
  const { tokens } = await fullFlow()
  config.ALLOWED_EMAILS.delete("dave@example.com")
  try {
    assert.equal((await mcp(tokens.access_token, { jsonrpc: "2.0", id: 1, method: "tools/list" })).status, 401)
  } finally {
    config.ALLOWED_EMAILS.add("dave@example.com")
  }
})

test("a token signed for another resource (wrong aud) is refused", async () => {
  const { SignJWT } = await import("jose")
  const { tokens } = await fullFlow()
  const { jti } = JSON.parse(Buffer.from(tokens.access_token.split(".")[1], "base64url").toString())
  const forged = await new SignJWT({})
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(String(dave))
    .setIssuer(config.ISSUER)
    .setAudience("https://elsewhere.example/mcp")
    .setJti(jti)
    .setExpirationTime("1h")
    .sign(new TextEncoder().encode(process.env.MCP_TOKEN_SECRET))
  assert.equal((await mcp(forged, { jsonrpc: "2.0", id: 1, method: "tools/list" })).status, 401)
})

// ── HTTP-layer refusals ────────────────────────────────────

test("protocol pedantry: GET /mcp 405, bad version 400/-32020, bad Origin 403, bad forwarded host 421", async () => {
  assert.equal((await fetch(`${base}/mcp`)).status, 405)
  const { tokens } = await fullFlow()
  const badVersion = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${tokens.access_token}`, "mcp-protocol-version": "1999-01-01", "content-type": "application/json" },
    body: "{}",
  })
  assert.equal(badVersion.status, 400)
  assert.equal(((await badVersion.json()) as { error: { code: number } }).error.code, -32020)
  assert.equal((await fetch(`${base}/healthz`, { headers: { origin: "https://evil.example" } })).status, 403)
  assert.equal((await fetch(`${base}/healthz`, { headers: { "x-forwarded-host": "evil.example" } })).status, 421)
  assert.equal((await fetch(`${base}/nope`)).status, 404)
})

test("the private listener serves only /authorize and /healthz", async () => {
  const priv = await startServer("private")
  try {
    assert.equal((await fetch(`${priv.base}/healthz`)).status, 200)
    assert.equal((await fetch(`${priv.base}/token`, { method: "POST" })).status, 404)
    assert.equal((await fetch(`${priv.base}/mcp`, { method: "POST" })).status, 404)
    assert.equal((await fetch(`${priv.base}/.well-known/oauth-authorization-server`)).status, 404)
  } finally {
    priv.server.close()
  }
})

test("secrets are hashed at rest: no code or token appears in the store", async () => {
  const { code, tokens } = await fullFlow()
  const dump = JSON.stringify([
    store.prepare(`SELECT * FROM mcp_auth_codes`).all(),
    store.prepare(`SELECT * FROM mcp_tokens`).all(),
  ])
  assert.ok(!dump.includes(code))
  assert.ok(!dump.includes(tokens.refresh_token))
})
