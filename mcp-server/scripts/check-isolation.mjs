// Build gate: the internet-facing connector's dependency tree contains none of
// the app's. It checks WHERE a module resolves from, because Node walks up the
// directory tree: during local development the app's server/node_modules is not
// on that path, but the repo-root node_modules is. In the image (--strict) the
// forbidden modules must be entirely unresolvable.
import { fileURLToPath } from "node:url"
import { dirname, resolve as resolvePath, sep } from "node:path"

const here = dirname(fileURLToPath(import.meta.url))
const pkgRoot = resolvePath(here, "..")
const strict = process.argv.includes("--strict")

const mustImport = ["@modelcontextprotocol/sdk/server/mcp.js", "jose", "zod", "better-sqlite3"]
// The app's own dependencies. Not express/cors: the MCP SDK depends on them for
// its optional server helpers, which nothing here imports (src/ uses node:http).
const mustNotImport = ["cookie-parser", "google-auth-library", "dotenv", "@libsql/client", "react", "dexie", "vite-plugin-pwa"]

const inOurTree = (p) => p.startsWith(pkgRoot + sep)
let failed = false

for (const m of mustImport) {
  try {
    const p = fileURLToPath(import.meta.resolve(m))
    if (inOurTree(p)) console.log(`  ok          ${m}`)
    else {
      failed = true
      console.log(`  WRONG TREE  ${m}\n              -> ${p}`)
    }
  } catch (e) {
    failed = true
    console.log(`  MISSING     ${m} — ${e.message.split("\n")[0]}`)
  }
}

for (const m of mustNotImport) {
  let resolved = null
  try {
    resolved = fileURLToPath(import.meta.resolve(m))
  } catch {
    /* unresolvable: good */
  }
  if (resolved === null) console.log(`  absent      ${m}`)
  else if (inOurTree(resolved)) {
    failed = true
    console.log(`  LEAKED      ${m} is IN the connector's own tree\n              -> ${resolved}`)
  } else if (strict) {
    failed = true
    console.log(`  RESOLVABLE  ${m} (strict) -> ${resolved}`)
  } else console.log(`  outside     ${m} (app tree; absent in the image)`)
}

console.log(failed ? "\nISOLATION BROKEN" : `\nisolation holds${strict ? " (strict)" : ""}`)
process.exit(failed ? 1 : 0)
