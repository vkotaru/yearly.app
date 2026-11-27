import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import { recordToolCall } from "./audit.js"
import { TIMEZONE, VERSION } from "./config.js"
import type { Deps } from "./deps.js"
import type { Ctx } from "./http.js"
import { logger } from "./logger.js"
import type { AuthContext } from "./tokens.js"
import { TOOLS, ToolError, UNTRUSTED_NOTICE, toolContext } from "./tools.js"

// ──────────────────────────────────────────────────────────
// The MCP endpoint, on the SDK, stateless: a fresh server and transport per
// POST, no sessions, no SSE. Every request carries its own bearer token, which
// removes session fixation and stream hijacking from the one endpoint here that
// is on the public internet.
//
// The SDK's DNS-rebinding protection is OFF ON PURPOSE. It reads `Host`, which
// behind a unix-socket Serve backend is always `localhost`, so it would pass
// everything. The real check is in http.ts and reads X-Forwarded-Host.
// ──────────────────────────────────────────────────────────

const SERVER_INFO = { name: "yearly", title: "Yearly (year-at-a-glance planner)", version: VERSION }

const INSTRUCTIONS =
  "Yearly is a shared year-at-a-glance planner: multi-day entries such as trips, events, " +
  "holidays and work blocks, each with optional times, a checklist and comments. You see " +
  "the user's own entries plus entries other household members shared; `mine` and " +
  "`createdBy` say whose each one is. Access is read-only. " +
  UNTRUSTED_NOTICE +
  " Dates are calendar days, YYYY-MM-DD; lengthDays counts both ends. Start with " +
  "year_overview for a whole year, list_entries for a date range or a search, " +
  "get_entry for one entry's full text, todos and comments, and find_free_days to " +
  "suggest when something could fit."

/** Argument keys that would mean "act as somebody else". Schemas are strict anyway. */
const SUBJECT_KEYS = /^(user_?id|owner_?id|account_?id|email|sub)$/i

function errorResult(message: string) {
  return { content: [{ type: "text" as const, text: message }], isError: true }
}

function buildServer(deps: Deps, auth: AuthContext): McpServer {
  const server = new McpServer(SERVER_INFO, {
    capabilities: { tools: { listChanged: false } },
    instructions: INSTRUCTIONS,
  })

  for (const tool of TOOLS) {
    // A tool the token's scopes do not allow is never registered, so the agent
    // never sees one it would be refused.
    if (!auth.scopes.has(tool.scope)) continue

    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        inputSchema: tool.schema as any,
        annotations: {
          title: tool.title,
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (async (args: any) => {
        const received = (args ?? {}) as Record<string, unknown>
        const audit = (outcome: "ok" | "error" | "denied", extra: { detail?: string; durationMs?: number } = {}) =>
          recordToolCall(deps.store, {
            jti: auth.jti,
            userId: auth.userId,
            tool: tool.name,
            args: received,
            outcome,
            ...extra,
          })

        for (const key of Object.keys(received)) {
          if (SUBJECT_KEYS.test(key)) {
            audit("denied", { detail: `subject override attempted via '${key}'` })
            return errorResult(`'${key}' is not accepted. The account is determined by the access token.`)
          }
        }

        const started = Date.now()
        try {
          const result = tool.run(deps.appDb(), auth.userId, received, toolContext(TIMEZONE, deps.now?.()))
          audit("ok", { durationMs: Date.now() - started })
          return {
            content: [{ type: "text" as const, text: `${UNTRUSTED_NOTICE}\n\n${JSON.stringify(result, null, 2)}` }],
            structuredContent: result,
            isError: false,
          }
        } catch (err) {
          // ONLY ToolError's message crosses the wire. A SQLite error message
          // can carry the failing SQL; everything else is logged here and
          // reported generically.
          const expected = err instanceof ToolError
          const message = expected ? (err as ToolError).message : "The tool failed; the failure has been logged. It is safe to retry."
          audit("error", { detail: expected ? message : "internal error", durationMs: Date.now() - started })
          if (!expected) {
            logger.error("mcp_tool_unhandled_error", {
              jti: auth.jti,
              tool: tool.name,
              error: err instanceof Error ? err.message : String(err),
              stack: err instanceof Error ? err.stack : undefined,
            })
          }
          return errorResult(message)
        }
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      }) as any
    )
  }
  return server
}

export async function handleMcpRequest(deps: Deps, ctx: Ctx, auth: AuthContext, parsedBody: unknown): Promise<void> {
  const server = buildServer(deps, auth)
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
    enableDnsRebindingProtection: false,
  })
  // Must precede handleRequest: an unconnected transport dispatches nothing.
  await server.connect(transport)
  ctx.res.on("close", () => {
    void transport.close().catch(() => {})
    void server.close().catch(() => {})
  })
  await transport.handleRequest(ctx.req, ctx.res, parsedBody)
}
