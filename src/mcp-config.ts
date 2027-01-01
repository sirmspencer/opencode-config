// MCP servers in opencode.json: reading the names in use, converting pasted snippets, checking a server before it is
// saved, and writing it.
//
// V2 lists servers under `mcp.servers`. V1 listed them directly under `mcp`, which OpenCode still reads. New servers are
// always written as V2. Pasted snippets may use the Claude Desktop / Cursor (`mcpServers`), VS Code (`servers`) or
// OpenCode V1 and V2 formats.

import { ConfigWriteError, getPath, setPath, type Json } from "./safe-write.ts"

export type Local = {
  type: "local"
  command: string[]
  cwd?: string
  environment?: Record<string, string>
  disabled?: boolean
}
export type Remote = { type: "remote"; url: string; headers?: Record<string, string>; disabled?: boolean }
export type Server = Local | Remote
export type Parsed = { name?: string; server: Server; ignored: string[] }

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value)

/** A V1 server sits directly under `mcp`; "servers" and "timeout" are V1 server names only when shaped like one. */
const isServerShape = (value: unknown) => isObject(value) && typeof value.type === "string"

/** Names already in use, in either format. */
export function serverNames(data: unknown): Set<string> {
  const names = new Set<string>()
  const mcp = getPath(data, ["mcp"])
  if (!isObject(mcp)) return names
  for (const [name, value] of Object.entries(mcp)) {
    if ((name === "servers" || name === "timeout") && !isServerShape(value)) continue
    names.add(name)
  }
  const servers = mcp.servers
  if (isObject(servers) && !isServerShape(servers)) for (const name of Object.keys(servers)) names.add(name)
  return names
}

const strings = (value: unknown): Record<string, string> | undefined => {
  if (!isObject(value)) return undefined
  const entries = Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string")
  return entries.length ? Object.fromEntries(entries) : undefined
}

// Keys each format uses for things this module converts. Anything else is reported as ignored.
const KNOWN = new Set(["type", "command", "args", "env", "environment", "cwd", "url", "headers", "enabled", "disabled"])

/** One server object in any supported format, or undefined when it is neither local nor remote. */
export function convertServer(raw: unknown): { server: Server; ignored: string[] } | undefined {
  if (!isObject(raw)) return undefined
  const ignored = Object.keys(raw).filter((key) => !KNOWN.has(key))
  const disabled = raw.disabled === true || raw.enabled === false ? true : undefined
  const type = typeof raw.type === "string" ? raw.type : undefined
  if (typeof raw.url === "string" && type !== "local" && type !== "stdio") {
    const server: Remote = { type: "remote", url: raw.url }
    const headers = strings(raw.headers)
    if (headers) server.headers = headers
    if (disabled) server.disabled = true
    return { server, ignored }
  }
  const args = Array.isArray(raw.args) ? raw.args.filter((item): item is string => typeof item === "string") : []
  const command = Array.isArray(raw.command)
    ? raw.command.filter((item): item is string => typeof item === "string")
    : typeof raw.command === "string"
      ? [raw.command]
      : []
  if (!command.length) return undefined
  const server: Local = { type: "local", command: [...command, ...args] }
  if (typeof raw.cwd === "string" && raw.cwd) server.cwd = raw.cwd
  // OpenCode's V1 format named this `environment`; `env` is the Claude Desktop and VS Code name.
  const environment = { ...strings(raw.env), ...strings(raw.environment) }
  if (Object.keys(environment).length) server.environment = environment
  if (disabled) server.disabled = true
  return { server, ignored }
}

/** Servers in pasted text. A lone server object has no name; the caller asks for one. */
export function parseSnippet(text: string): { servers: Parsed[]; error?: string } {
  let value: unknown
  try {
    // README snippets are often a fragment like `"name": { ... }`; wrapping makes them an object.
    const trimmed = text.trim()
    value = JSON.parse(trimmed.startsWith("{") ? trimmed : `{${trimmed}}`)
  } catch {
    return { servers: [], error: "Not valid JSON. Paste the server's config object from its README." }
  }
  if (!isObject(value)) return { servers: [], error: "Expected a JSON object" }

  const single = convertServer(value)
  if (single && (typeof value.command !== "undefined" || typeof value.url === "string"))
    return { servers: [{ server: single.server, ignored: single.ignored }] }

  const mcp = isObject(value.mcp) ? value.mcp : undefined
  const map =
    (isObject(value.mcpServers) && value.mcpServers) ||
    (isObject(value.servers) && value.servers) ||
    (mcp && isObject(mcp.servers) && !isServerShape(mcp.servers) && mcp.servers) ||
    mcp ||
    value
  const servers = Object.entries(map).flatMap(([name, raw]): Parsed[] => {
    const converted = convertServer(raw)
    return converted ? [{ name, ...converted }] : []
  })
  return servers.length ? { servers } : { servers, error: "No MCP servers found in the pasted text" }
}

/** Splits a command line on spaces, keeping quoted parts together. */
export function splitCommand(line: string): string[] {
  const parts: string[] = []
  const pattern = /"([^"]*)"|'([^']*)'|(\S+)/g
  for (const match of line.matchAll(pattern)) parts.push(match[1] ?? match[2] ?? match[3])
  return parts
}

/** "KEY=value" pairs separated by spaces or new lines. Values may be quoted. */
export function parsePairs(text: string): Record<string, string> | "invalid" {
  const result: Record<string, string> = {}
  const pair = /([^\s=]+)=(?:"([^"]*)"|'([^']*)'|(\S*))/g
  // Anything outside a pair is a mistake, such as a word without "=".
  if (text.replace(pair, "").trim()) return "invalid"
  for (const match of text.matchAll(pair)) result[match[1]] = match[2] ?? match[3] ?? match[4]
  return result
}

export type Checks = {
  /** Resolves a bare command name on PATH. */
  which: (command: string) => boolean
  exists: (file: string) => boolean
  env: Record<string, string | undefined>
}
export type Report = { errors: string[]; warnings: string[] }

const ENV_REFERENCE = /\{env:([^}]+)\}/g
const SECRET_NAME = /token|secret|key|password|auth/i

/** A literal value that is probably a credential: a secret-sounding name or a long token-like value. */
export function looksSecret(name: string, value: string) {
  if (value.includes("{env:") || value.includes("{file:")) return false
  return SECRET_NAME.test(name) || /^[A-Za-z0-9_\-]{24,}$/.test(value) || /^bearer\s/i.test(value)
}

function checkValues(kind: string, values: Record<string, string> | undefined, checks: Checks, report: Report) {
  for (const [name, value] of Object.entries(values ?? {})) {
    for (const match of value.matchAll(ENV_REFERENCE))
      if (checks.env[match[1]] === undefined) report.errors.push(`${kind} ${name}: environment variable ${match[1]} is not set`)
    if (looksSecret(name, value)) report.warnings.push(`${kind} ${name} looks like a secret written into the file; {env:VAR} keeps it out`)
  }
}

/** Problems that block saving, and warnings that do not. */
export function checkServer(name: string, server: Server, names: Set<string>, checks: Checks): Report {
  const report: Report = { errors: [], warnings: [] }
  if (!/^[A-Za-z0-9_.-]+$/.test(name)) report.errors.push("Name may only use letters, digits, dots, dashes and underscores")
  else if (name === "servers" || name === "timeout") report.errors.push(`"${name}" is reserved`)
  else if (names.has(name)) report.errors.push(`A server named ${name} already exists`)

  if (server.type === "local") {
    const program = server.command[0]
    if (!program) report.errors.push("Command is empty")
    else if (program.includes("/")) {
      if (!checks.exists(program)) report.errors.push(`Command not found: ${program}`)
    } else if (!checks.which(program)) report.errors.push(`${program} is not on PATH`)
    // Relative paths resolve from the workspace, which differs by project.
    if (server.cwd && server.cwd.startsWith("/") && !checks.exists(server.cwd))
      report.errors.push(`Working directory not found: ${server.cwd}`)
    checkValues("Environment variable", server.environment, checks, report)
  } else {
    let url: URL | undefined
    try {
      url = new URL(server.url)
    } catch {
      report.errors.push(`Not a valid URL: ${server.url}`)
    }
    if (url && url.protocol !== "https:" && url.protocol !== "http:") report.errors.push("URL must start with http:// or https://")
    else if (url?.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
      report.warnings.push("The URL is not https, so traffic to it is not encrypted")
    checkValues("Header", server.headers, checks, report)
  }
  return report
}

/** The server with {env:VAR} references replaced, for a runtime test. The file keeps the references. */
export function resolveEnv(server: Server, env: Record<string, string | undefined>): Server {
  const resolve = (values?: Record<string, string>) =>
    values && Object.fromEntries(Object.entries(values).map(([key, value]) => [key, value.replace(ENV_REFERENCE, (_, name) => env[name] ?? "")]))
  return server.type === "local"
    ? { ...server, ...(server.environment ? { environment: resolve(server.environment) } : {}) }
    : { ...server, ...(server.headers ? { headers: resolve(server.headers) } : {}) }
}

/** Adds a server as V2 under `mcp.servers`. */
export function addServer(data: Json, name: string, server: Server) {
  if (serverNames(data).has(name)) throw new ConfigWriteError(`A server named ${name} already exists`)
  const servers = getPath(data, ["mcp", "servers"])
  if (servers !== undefined && (!isObject(servers) || isServerShape(servers)))
    throw new ConfigWriteError('"mcp.servers" is a V1 server named "servers"; rename it before adding servers')
  setPath(data, ["mcp", "servers", name], server)
}
