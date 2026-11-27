// Build gate: the tool layer runs no SQL of its own. Visibility (soft-delete,
// private entries) is enforced only in src/queries.ts, and that stays true only
// while tools.ts never reaches past it. Comments are stripped first so prose
// about `.prepare(` does not trip the check.
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, resolve } from "node:path"

const here = dirname(fileURLToPath(import.meta.url))
const targets = ["src/tools.ts"]
const FORBIDDEN = [
  { re: /\.\s*(prepare|exec|pragma|transaction|iterate)\s*\(/g, what: "a direct database call" },
  { re: /\bfrom\s+["']better-sqlite3["']/g, what: "a better-sqlite3 import" },
]

const stripComments = (src) =>
  src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1")

let failed = false
for (const file of targets) {
  const code = stripComments(readFileSync(resolve(here, "..", file), "utf8"))
  for (const { re, what } of FORBIDDEN) {
    for (const m of code.matchAll(re)) {
      failed = true
      const line = code.slice(0, m.index).split("\n").length
      console.log(`  ${file}:${line}  ${what}: ${m[0]}`)
    }
  }
}
console.log(failed ? "\nCHOKEPOINT BROKEN — route the read through src/queries.ts" : "chokepoint holds")
process.exit(failed ? 1 : 0)
