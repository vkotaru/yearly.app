import type { AppDb } from "./appdb.js"
import type { VerifyGoogle } from "./google.js"
import type { Store } from "./store.js"

/** Everything a request handler needs, injected so tests can supply fakes. */
export interface Deps {
  /** The connector's own OAuth/audit database (read-write). */
  store: Store
  /** The app's database, read-only. A function: it is opened lazily (appdb.ts). */
  appDb: () => AppDb
  verifyGoogle: VerifyGoogle
  /** Overridable clock for "today" in tools. */
  now?: () => Date
}
