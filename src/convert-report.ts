// Why toV2 leaves something out, for the /convert-config preview. Reasons follow OpenCode's own V1 migration, which
// drops the same things.

import { providerID } from "./v1-to-v2.ts"

type Json = Record<string, unknown>
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value)

const UNSUPPORTED_MODEL = new Set(["release_date", "attachment", "reasoning", "temperature", "experimental"])
const V2_KEY: Record<string, string> = { agent: "agents", mode: "agents", provider: "providers", command: "commands", reference: "references" }

/** A short reason `path` (from toV2's `dropped`) is not copied, given the file it came from. */
export function explain(path: string, input: Json): string {
  const parts = path.split(".")
  const [section, name, key] = parts
  const last = parts[parts.length - 1]

  if (section === "mcp") {
    if (parts.length === 3 && key === "env") return "env is not an OpenCode MCP key; OpenCode reads environment"
    if (parts.length === 3) return `${key} is not an OpenCode MCP setting`
    const raw = isObject(input.mcp) ? input.mcp[name] : undefined
    if (isObject(raw) && !("type" in raw) && typeof raw.enabled === "boolean") return "only turns a server on or off; V2 keeps that per server"
    const native = isObject(input.mcp) && isObject(input.mcp.servers) ? input.mcp.servers : {}
    if (name in native) return "mcp.servers has a server with the same name, which replaces it"
    return "not a local or remote server"
  }

  if (section === "experimental") return `experimental.${name} was removed from OpenCode`
  if (section === "compaction") return `compaction.${name} has no V2 setting`
  if (section === "small_model") return "not a provider/model value"

  if (path.includes(".models.")) {
    if (UNSUPPORTED_MODEL.has(last)) return `${last} has no V2 model setting`
    if (last === "status") return 'only status "deprecated" carries over, as disabled'
    if (last === "interleaved") return "interleaved: true has no V2 setting; only { field } carries over"
  }
  if (section === "provider" && parts.length === 3 && (key === "id" || key === "whitelist")) return `${key} has no V2 provider setting`
  if ((section === "agent" || section === "mode") && parts.length === 3 && key === "name") return "agents are named by their key; name is not a V2 setting"
  if ((section === "agent" || section === "mode") && parts.length === 3 && key === "model") return "not a provider/model value"
  if (section === "permission" || parts.includes("permission")) return "not allow, ask or deny"

  if (parts.length === 2 && V2_KEY[section]) {
    const raw = isObject(input[section]) ? input[section][name] : undefined
    const v2Name = section === "provider" ? providerID(name) : name
    const native = isObject(input[V2_KEY[section]]) ? (input[V2_KEY[section]] as Json) : {}
    if (section === "provider" && v2Name !== name && isObject(input.provider) && v2Name in input.provider)
      return `renamed to ${v2Name}, which is already set`
    if (v2Name in native) return `${V2_KEY[section]} has an entry with the same name, which replaces it`
    if (section === "agent" && isObject(input.mode) && name in input.mode) return "mode has an entry with the same name, which replaces it"
    if (section === "command" && isObject(raw) && typeof raw.template !== "string") return "has no template"
    return "not a valid entry"
  }
  return "not read by OpenCode"
}
