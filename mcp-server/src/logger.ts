// One-line JSON to stdout, dependency-free: this process faces the internet,
// and a log shipper would be one more parser of untrusted bytes inside it.

type Level = "info" | "warn" | "error"

function emit(level: Level, message: string, context?: Record<string, unknown>) {
  const line = JSON.stringify({ level, time: new Date().toISOString(), message, ...context })
  if (level === "error") console.error(line)
  else if (level === "warn") console.warn(line)
  else console.log(line)
}

export const logger = {
  info: (m: string, c?: Record<string, unknown>) => emit("info", m, c),
  warn: (m: string, c?: Record<string, unknown>) => emit("warn", m, c),
  error: (m: string, c?: Record<string, unknown>) => emit("error", m, c),
}
