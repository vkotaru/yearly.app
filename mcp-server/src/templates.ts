// Plain server-rendered HTML — no framework, no bundle. The one script on the
// consent page is Google's sign-in button plus a few lines of ours, both
// allowed by a per-response CSP nonce (oauth.ts).

import { OFFLINE_ACCESS } from "./scopes.js"

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
}

const STYLE = `
  :root { color-scheme: light dark; --bg:#f8fafc; --card:#fff; --text:#0f172a; --muted:#475569;
          --line:#e2e8f0; --accent:#2563eb; --soft:#f1f5f9; --err:#b91c1c; }
  @media (prefers-color-scheme: dark) {
    :root { --bg:#0b1120; --card:#111827; --text:#e2e8f0; --muted:#94a3b8; --line:#1e293b;
            --accent:#60a5fa; --soft:#0f172a; --err:#fca5a5; }
  }
  * { box-sizing: border-box; }
  body { margin:0; min-height:100dvh; display:flex; align-items:center; justify-content:center;
         padding:24px 16px; font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;
         background:var(--bg); color:var(--text); }
  .card { width:100%; max-width:480px; background:var(--card); border:1px solid var(--line);
          border-radius:16px; padding:28px; }
  h1 { font-size:20px; margin:0 0 4px; }
  .sub { color:var(--muted); font-size:14px; margin:0 0 16px; }
  .client { background:var(--soft); border-radius:10px; padding:12px 14px; margin-bottom:16px;
            font-size:14px; word-break:break-all; }
  ul { padding-left:20px; margin:0 0 16px; font-size:14px; }
  li { margin:6px 0; }
  .note { font-size:13px; color:var(--muted); border-left:3px solid var(--accent);
          padding:10px 12px; margin-bottom:20px; background:var(--soft); border-radius:6px; }
  .err { color:var(--err); border-left:3px solid var(--err); padding:10px 12px; margin-bottom:16px;
         font-size:14px; background:var(--soft); border-radius:6px; }
  .actions { display:flex; flex-direction:column; align-items:center; gap:12px; }
  button.deny { background:none; border:1px solid var(--line); color:var(--muted); border-radius:999px;
                padding:9px 20px; font-size:14px; cursor:pointer; touch-action:manipulation; }
  code { background:var(--soft); padding:1px 5px; border-radius:4px; font-size:13px; }
`

export function page(title: string, inner: string): string {
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>${escapeHtml(title)}</title>
<style>${STYLE}</style></head>
<body><div class="card"><h1>${escapeHtml(title)}</h1>${inner}</div></body></html>`
}

export function errorPage(title: string, detail: string): string {
  return page(title, `<p class="err">${escapeHtml(detail)}</p>`)
}

export interface ConsentView {
  clientName: string
  redirectUri: string
  scopes: string[]
  scopeDescriptions: Record<string, string>
  hiddenFields: Record<string, string>
  googleClientId: string
  googleNonce: string
  scriptNonce: string
  error?: string
}

/**
 * The consent screen is the only place the user sees what they are sharing,
 * so it says it in plain words. Approving and authenticating are one act: the
 * Google sign-in IS the "Allow" button, so there is no session to steal between
 * the two steps.
 */
export function consentPage(v: ConsentView): string {
  const scopeList = v.scopes.map((s) => `<li>${escapeHtml(v.scopeDescriptions[s] ?? s)}</li>`).join("")
  const hidden = Object.entries(v.hiddenFields)
    .map(([k, val]) => `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(val)}">`)
    .join("")
  const staysConnected = v.scopes.includes(OFFLINE_ACCESS)

  return page(
    "Connect to Yearly",
    `
    ${v.error ? `<p class="err">${escapeHtml(v.error)}</p>` : ""}
    <p class="sub">An application is asking for access to your Yearly planner.</p>
    <div class="client"><b>${escapeHtml(v.clientName)}</b><br>
      redirects to <code>${escapeHtml(v.redirectUri)}</code></div>
    <p class="sub">It is asking to:</p>
    <ul>${scopeList}</ul>
    <div class="note">
      This access is <b>read-only</b>: it can never create, change or delete an entry.
      It sees exactly what you see in the app, including the full text of descriptions
      and comments, and never your other members' private entries.
      ${
        staysConnected
          ? "It stays connected until it goes 30 days unused or is revoked."
          : "Its access lasts one hour."
      }
    </div>
    <form id="consent" method="POST">
      ${hidden}
      <div class="actions">
        <div id="g_id_onload"
             data-client_id="${escapeHtml(v.googleClientId)}"
             data-nonce="${escapeHtml(v.googleNonce)}"
             data-callback="yearlyApprove"
             data-context="use"
             data-ux_mode="popup"
             data-auto_prompt="false"></div>
        <div class="g_id_signin" data-type="standard" data-text="continue_with"
             data-shape="pill" data-size="large"></div>
        <noscript><p class="err">Sign in with Google needs JavaScript.</p></noscript>
        <button class="deny" type="submit" name="decision" value="deny">Deny</button>
      </div>
    </form>
    <script nonce="${escapeHtml(v.scriptNonce)}">
      // Signing in with Google is the approval: put the ID token in the form and submit.
      window.yearlyApprove = function (response) {
        var form = document.getElementById("consent");
        var add = function (name, value) {
          var input = document.createElement("input");
          input.type = "hidden"; input.name = name; input.value = value;
          form.appendChild(input);
        };
        add("decision", "allow");
        add("google_credential", response.credential);
        form.submit();
      };
    </script>
    <script nonce="${escapeHtml(v.scriptNonce)}" src="https://accounts.google.com/gsi/client" async></script>`
  )
}
