// Converts an opencode.json file to the V2 format, following OpenCode's own V1 migration (core/src/config/normalize.ts
// and core/src/v1/config/migrate.ts). Every save converts the whole file first, so the editors only deal with V2.
//
// The conversion works on the file as written, so {env:VAR} and {file:path} references stay as they are. V2 keys are
// kept as written. Where a V1 entry and a V2 entry share a name, the V2 one wins, as it does when OpenCode loads the
// file. Two choices differ from OpenCode, on purpose:
//
// - A V1 provider blacklist becomes `disabled` on those models instead of being dropped, keeping the intent.
// - Keys OpenCode ignores entirely (logLevel, server, subagent_depth, layout) are kept rather than deleted.
//
// Anything else V2 cannot hold is dropped, as OpenCode drops it, and listed in `dropped` so the user can be told.

type Json = Record<string, unknown>

export type Conversion = {
  data: Json
  /** Top-level V1 keys that were converted. Empty when the file was already V2. */
  converted: string[]
  /** Paths of V1 settings V2 cannot hold, dropped by the conversion. */
  dropped: string[]
  /** Keys OpenCode ignores, kept as written. */
  ignored: string[]
}

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value)
const own = (value: Json, key: string) => Object.prototype.hasOwnProperty.call(value, key)
const isEffect = (value: unknown): value is "allow" | "ask" | "deny" => value === "allow" || value === "ask" || value === "deny"
const strings = (value: unknown) => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [])

/** Drops undefined values and empty objects that only held them, like OpenCode's canonical encoding. */
function clean<T>(value: T): T {
  if (Array.isArray(value)) return value.map(clean) as T
  if (!isObject(value)) return value
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, item]) => (item === undefined ? [] : [[key, clean(item)]])),
  ) as T
}

const IGNORED_TOP_LEVEL = ["logLevel", "server", "subagent_depth", "layout"]
const UNSUPPORTED_EXPERIMENTAL = ["disable_paste_summary", "batch_tool", "openTelemetry", "primary_tools", "continue_loop_on_deny"]

/** V1 action and tool names as V2 names. */
export function normalizeAction(action: string) {
  if (action === "write" || action === "patch" || action === "apply_patch") return "edit"
  if (action === "task") return "subagent"
  if (action === "bash") return "shell"
  return renamedTool(action)
}

function renamedTool(action: string) {
  if (action === "experimental_image_generate") return "generate_image"
  if (action === "experimental_video_generate") return "generate_video"
  return action
}

/** Retired provider IDs. */
export function providerID(id: string) {
  if (id === "azure-cognitive-services") return "azure"
  if (id === "google-vertex-anthropic") return "google-vertex"
  return id
}

/** "provider/model#variant" with a separate V1 variant folded in, or undefined when the reference is invalid. */
export function modelSelection(input: unknown, variant?: unknown): string | undefined {
  if (typeof input !== "string") return undefined
  const match = /^([^/#]+)\/([^#]+)(?:#([^#]+))?$/.exec(input)
  if (!match) return undefined
  const selected = match[3] ?? (typeof variant === "string" ? variant : undefined)
  const keep = selected !== undefined && selected.length > 0 && !selected.includes("#")
  return `${providerID(match[1])}/${match[2]}${keep ? `#${selected}` : ""}`
}

type Rule = { action: string; resource: string; effect: "allow" | "ask" | "deny" }

/** V1 `permission`: an effect, or action to an effect or to resource-to-effect pairs, in written order. */
function permissionRules(value: unknown, dropped: string[], path: string): Rule[] {
  if (isEffect(value)) return [{ action: "*", resource: "*", effect: value }]
  if (!isObject(value)) {
    if (value !== undefined) dropped.push(path)
    return []
  }
  return Object.entries(value).flatMap(([action, raw]): Rule[] => {
    if (isEffect(raw)) return [{ action: normalizeAction(action), resource: "*", effect: raw }]
    if (!isObject(raw)) {
      dropped.push(`${path}.${action}`)
      return []
    }
    return Object.entries(raw).flatMap(([resource, effect]) => {
      if (isEffect(effect)) return [{ action: normalizeAction(action), resource, effect }]
      dropped.push(`${path}.${action}.${resource}`)
      return []
    })
  })
}

const AGENT_KEYS = new Set([
  "name",
  "model",
  "variant",
  "temperature",
  "top_p",
  "prompt",
  "tools",
  "disable",
  "description",
  "mode",
  "hidden",
  "options",
  "color",
  "steps",
  "maxSteps",
  "permission",
])

/** One V1 agent. Unknown keys were V1 model options; `tools` and `permission` become ordered rules. */
function agent(raw: Json, path: string, dropped: string[], mode?: "primary"): Json {
  const options: Json = { ...(isObject(raw.options) ? raw.options : {}) }
  for (const [key, value] of Object.entries(raw)) if (!AGENT_KEYS.has(key)) options[key] = value
  if (own(raw, "name")) dropped.push(`${path}.name`)
  if (typeof raw.model === "string" && !modelSelection(raw.model)) dropped.push(`${path}.model`)

  // A tool switch and a permission for the same action share one position, the first one written.
  const permission = new Map<string, unknown>()
  if (isObject(raw.tools))
    for (const [tool, enabled] of Object.entries(raw.tools))
      if (typeof enabled === "boolean") permission.set(tool === "write" || tool === "patch" ? "edit" : tool, enabled ? "allow" : "deny")
  const written = isEffect(raw.permission) ? { "*": raw.permission } : isObject(raw.permission) ? raw.permission : {}
  for (const [key, rule] of Object.entries(written)) permission.set(key, rule)
  const rules = permissionRules(Object.fromEntries(permission), dropped, `${path}.permission`)

  const body = {
    ...options,
    ...(typeof raw.temperature === "number" ? { temperature: raw.temperature } : {}),
    ...(typeof raw.top_p === "number" ? { top_p: raw.top_p } : {}),
  }
  const color = typeof raw.color === "string" ? (raw.color.startsWith("#") ? raw.color : "#aaaaaa") : undefined
  return clean({
    model: modelSelection(raw.model, raw.variant),
    request: Object.keys(body).length ? { body } : undefined,
    system: typeof raw.prompt === "string" ? raw.prompt : undefined,
    description: raw.description,
    mode: mode ?? raw.mode,
    hidden: raw.hidden,
    color,
    steps: raw.steps ?? raw.maxSteps,
    disabled: raw.disable,
    permissions: rules.length ? rules : undefined,
  })
}

function command(raw: Json): Json {
  return clean({
    template: raw.template,
    description: raw.description,
    agent: raw.agent,
    model: modelSelection(raw.model, raw.variant),
    subagent: raw.subtask,
  })
}

/** One OpenCode server entry, V1 or V2, as V2. V2-only keys are left to the caller. */
export function mcpServer(raw: Json): Json {
  const disabled = typeof raw.enabled === "boolean" ? !raw.enabled : undefined
  const timeout = typeof raw.timeout === "number" ? { startup: raw.timeout, catalog: raw.timeout, execution: raw.timeout } : raw.timeout
  if (raw.type === "local")
    return clean({
      type: "local",
      command: raw.command,
      cwd: raw.cwd,
      environment: raw.environment,
      disabled,
      codemode: raw.codemode,
      timeout,
      protocol: raw.protocol,
    })
  const oauth = isObject(raw.oauth)
    ? clean({
        client_id: raw.oauth.clientId ?? raw.oauth.client_id,
        client_secret: raw.oauth.clientSecret ?? raw.oauth.client_secret,
        scope: raw.oauth.scope,
        callback_port: raw.oauth.callbackPort ?? raw.oauth.callback_port,
        redirect_uri: raw.oauth.redirectUri ?? raw.oauth.redirect_uri,
      })
    : raw.oauth
  return clean({
    type: "remote",
    url: raw.url,
    headers: raw.headers,
    oauth,
    disabled,
    codemode: raw.codemode,
    timeout,
    protocol: raw.protocol,
  })
}

const MCP_LOCAL_KEYS = new Set(["type", "command", "cwd", "environment", "enabled", "codemode", "timeout", "protocol"])
const MCP_REMOTE_KEYS = new Set(["type", "url", "enabled", "codemode", "headers", "oauth", "timeout", "protocol"])

// Provider packages: native routes are kept, npm packages load through the AI SDK.
const AISDK = "aisdk:"
function packageSpecifier(npm: string) {
  const name = npm.startsWith("@opencode-ai/ai/") ? npm.replace("@opencode-ai/", "@opencode/") : npm.startsWith(AISDK) ? npm.slice(AISDK.length) : npm
  return name.startsWith("@opencode/ai/") ? name : `${AISDK}${name}`
}

const COMPATIBLE_KEYS = new Set([
  "apiKey",
  "baseURL",
  "headers",
  "body",
  "extraBody",
  "timeout",
  "chunkTimeout",
  "headerTimeout",
  "disabled",
  "reasoningEffort",
  "textVerbosity",
  "user",
  "strictJsonSchema",
])

const UNSUPPORTED_MODEL = ["release_date", "attachment", "reasoning", "temperature", "experimental"]

function model(raw: Json, npm: string | undefined, path: string, dropped: string[]): Json {
  for (const key of UNSUPPORTED_MODEL) if (own(raw, key)) dropped.push(`${path}.${key}`)
  if (own(raw, "status") && raw.status !== "deprecated") dropped.push(`${path}.status`)
  if (typeof raw.interleaved === "boolean") dropped.push(`${path}.interleaved`)

  const options: Json | undefined = isObject(raw.options) ? { ...raw.options } : undefined
  const blockBinding = (key: string) => isObject(options?.[key]) && (options![key] as Json).blockBinding === false
  const noBlockBinding = blockBinding("thinking") || blockBinding("reasoningConfig")
  if (options && noBlockBinding)
    for (const key of ["thinking", "reasoningConfig"]) {
      if (!blockBinding(key)) continue
      const { blockBinding: _, ...rest } = options[key] as Json
      if (Object.keys(rest).length) options[key] = rest
      else delete options[key]
    }

  const provider = isObject(raw.provider) ? raw.provider : undefined
  const compatible = ((provider?.npm as string | undefined) ?? npm) === "@ai-sdk/openai-compatible"
  const split = (input: Json) => {
    if (!compatible) return { settings: { ...input }, body: undefined }
    const entries = Object.entries(input)
    const body = Object.fromEntries(entries.filter(([key]) => !COMPATIBLE_KEYS.has(key)))
    return { settings: Object.fromEntries(entries.filter(([key]) => COMPATIBLE_KEYS.has(key))), body: Object.keys(body).length ? body : undefined }
  }
  const migrated = options && split(options)
  const reasoning =
    typeof raw.interleaved === "string"
      ? { reasoningField: raw.interleaved }
      : isObject(raw.interleaved) && typeof raw.interleaved.field === "string"
        ? { reasoningField: raw.interleaved.field }
        : undefined
  const cost = isObject(raw.cost) ? raw.cost : undefined
  const over = cost && isObject(cost.context_over_200k) ? cost.context_over_200k : undefined
  const modalities = isObject(raw.modalities) ? raw.modalities : undefined
  const limit = isObject(raw.limit) ? raw.limit : undefined
  const int = (value: unknown) => (typeof value === "number" ? Math.trunc(value) : undefined)
  return clean({
    modelID: raw.id,
    family: raw.family,
    name: raw.name,
    compatibility: noBlockBinding ? { ...reasoning, supportsThinkingBlockBinding: false } : reasoning,
    package: typeof provider?.npm === "string" ? packageSpecifier(provider.npm) : undefined,
    settings: typeof provider?.api === "string" ? { ...migrated?.settings, baseURL: provider.api } : migrated?.settings,
    capabilities:
      raw.tool_call !== undefined || modalities?.input !== undefined || modalities?.output !== undefined
        ? { tools: raw.tool_call, input: modalities?.input, output: modalities?.output }
        : undefined,
    headers: raw.headers,
    body: migrated?.body,
    // V1 `disabled` on a variant hid it from the picker; it is not a provider option.
    variants: isObject(raw.variants)
      ? Object.entries(raw.variants).map(([id, value]) => {
          const { disabled: _, ...rest } = isObject(value) ? value : {}
          return { id, ...split(rest) }
        })
      : undefined,
    cost: cost && [
      { input: cost.input, output: cost.output, cache: { read: cost.cache_read, write: cost.cache_write } },
      ...(over
        ? [
            {
              tier: { type: "context", size: 200_000 },
              input: over.input,
              output: over.output,
              cache: { read: over.cache_read, write: over.cache_write },
            },
          ]
        : []),
    ],
    disabled: raw.status === "deprecated" ? true : undefined,
    limit: limit && { context: int(limit.context), input: int(limit.input), output: int(limit.output) },
  })
}

function provider(id: string, raw: Json, dropped: string[]): Json {
  const path = `provider.${id}`
  if (own(raw, "id")) dropped.push(`${path}.id`)
  if (own(raw, "whitelist")) dropped.push(`${path}.whitelist`)
  const npm = typeof raw.npm === "string" ? raw.npm : undefined
  const rawOptions = isObject(raw.options) ? raw.options : undefined
  const { setCacheKey, enterpriseUrl: _, headers, body, ...settings } = rawOptions ?? {}
  const result: Json = clean({
    name: raw.name,
    env: raw.env,
    package: npm ? packageSpecifier(npm) : undefined,
    compatibility: setCacheKey === undefined ? undefined : { supportsPromptCacheKey: setCacheKey },
    settings: typeof raw.api === "string" ? { ...settings, baseURL: settings.baseURL || raw.api } : rawOptions ? settings : undefined,
    headers: rawOptions && isObject(headers) ? Object.fromEntries(Object.entries(headers).filter(([, value]) => typeof value === "string")) : undefined,
    body: rawOptions && isObject(body) ? { ...body } : undefined,
    models: isObject(raw.models)
      ? Object.fromEntries(
          Object.entries(raw.models).map(([name, value]) => [name, model(isObject(value) ? value : {}, npm, `${path}.models.${name}`, dropped)]),
        )
      : undefined,
  })

  if (id === "azure-cognitive-services") {
    if (Array.isArray(result.env)) result.env = result.env.filter((name) => name !== "AZURE_COGNITIVE_SERVICES_RESOURCE_NAME")
    if (npm === "@ai-sdk/openai-compatible" && !raw.api)
      result.settings = { ...(isObject(result.settings) ? result.settings : {}), baseURL: "https://${AZURE_COGNITIVE_SERVICES_RESOURCE_NAME}.cognitiveservices.azure.com/openai" }
  }
  if (id === "google-vertex-anthropic") {
    const packageName = (result.package as string | undefined) ?? `${AISDK}@ai-sdk/google-vertex/anthropic`
    delete result.package
    if (isObject(result.models))
      result.models = Object.fromEntries(
        Object.entries(result.models).map(([name, value]) => [name, isObject(value) && value.package ? value : { ...(value as Json), package: packageName }]),
      )
  }

  // Deliberate difference: the blacklist hides those models instead of being dropped.
  for (const name of strings(raw.blacklist)) {
    const models = (result.models = isObject(result.models) ? result.models : {}) as Json
    models[name] = { ...(isObject(models[name]) ? (models[name] as Json) : {}), disabled: true }
  }
  return result
}

/** Merges V1 entries into a V2 map, the V2 entry winning wholesale. Returns the names V2 replaced. */
function mergeInto(data: Json, key: string, legacy: Json): string[] {
  const native = isObject(data[key]) ? (data[key] as Json) : {}
  const replaced = Object.keys(legacy).filter((name) => own(native, name))
  data[key] = { ...legacy, ...native }
  return replaced
}

/** Converts the file to V2. A file that is already V2 comes back unchanged, with `converted` empty. */
export function toV2(input: Json): Conversion {
  const data: Json = structuredClone(input)
  const converted: string[] = []
  const dropped: string[] = []
  const ignored = IGNORED_TOP_LEVEL.filter((key) => own(data, key))
  const take = (key: string) => {
    const value = data[key]
    delete data[key]
    converted.push(key)
    return value
  }

  if (own(data, "snapshot")) {
    const value = take("snapshot")
    if (typeof value === "boolean" && !own(data, "snapshots")) data.snapshots = value
  }
  if (own(data, "autoupdate")) {
    const value = take("autoupdate")
    const update = value === false ? "disable" : value === "notify" ? "notify" : value === true ? "auto" : undefined
    if (update && !own(data, "update")) data.update = update
  }
  if (own(data, "autoshare")) {
    if (take("autoshare") === true && !own(data, "share")) data.share = "auto"
  }
  if (own(data, "attachment")) {
    const value = take("attachment")
    if (isObject(value) && !own(data, "media")) data.media = value
  }
  if (own(data, "reference")) {
    const value = take("reference")
    if (isObject(value)) for (const name of mergeInto(data, "references", value)) dropped.push(`reference.${name}`)
  }
  if (own(data, "command")) {
    const value = take("command")
    if (isObject(value)) {
      const commands = Object.fromEntries(
        Object.entries(value).flatMap(([name, raw]) => {
          if (isObject(raw) && typeof raw.template === "string") return [[name, command(raw)]]
          dropped.push(`command.${name}`)
          return []
        }),
      )
      for (const name of mergeInto(data, "commands", commands)) dropped.push(`command.${name}`)
    }
  }

  // Agents: `mode` entries replace `agent` entries of the same name, and `small_model` is the title agent's model.
  if (own(data, "agent") || own(data, "mode") || own(data, "small_model")) {
    const legacy: Json = {}
    const agents = own(data, "agent") ? take("agent") : undefined
    if (isObject(agents))
      for (const [name, raw] of Object.entries(agents)) {
        if (isObject(raw)) legacy[name] = agent(raw, `agent.${name}`, dropped)
        else dropped.push(`agent.${name}`)
      }
    if (own(data, "small_model")) {
      const small = take("small_model")
      const selection = modelSelection(small)
      if (selection) legacy.title = { model: selection, ...(isObject(legacy.title) ? legacy.title : {}) }
      else dropped.push("small_model")
    }
    const modes = own(data, "mode") ? take("mode") : undefined
    if (isObject(modes))
      for (const [name, raw] of Object.entries(modes)) {
        if (isObject(raw)) legacy[name] = agent(raw, `mode.${name}`, dropped, "primary")
        else dropped.push(`mode.${name}`)
      }
    for (const name of mergeInto(data, "agents", legacy)) dropped.push(`agent.${name}`)
  }

  if (own(data, "provider")) {
    const value = take("provider")
    if (isObject(value)) {
      const legacy: Json = {}
      // A renamed provider yields to one already written under its new name.
      const names = Object.keys(value)
      for (const [name, raw] of Object.entries(value)) {
        if (!isObject(raw)) {
          dropped.push(`provider.${name}`)
          continue
        }
        const destination = providerID(name)
        if (destination !== name && names.includes(destination)) {
          dropped.push(`provider.${name}`)
          continue
        }
        legacy[destination] = provider(name, raw, dropped)
      }
      for (const name of mergeInto(data, "providers", legacy)) dropped.push(`provider.${name}`)
    }
  }

  if (own(data, "tools") || own(data, "permission")) {
    const tools = own(data, "tools") ? take("tools") : undefined
    const toolRules: Rule[] = isObject(tools)
      ? Object.entries(tools).flatMap(([action, enabled]) =>
          typeof enabled === "boolean" ? [{ action: normalizeAction(action), resource: "*", effect: enabled ? ("allow" as const) : ("deny" as const) }] : [],
        )
      : []
    const permission = own(data, "permission") ? permissionRules(take("permission"), dropped, "permission") : []
    const native = Array.isArray(data.permissions) ? data.permissions : []
    data.permissions = [...toolRules, ...permission, ...native]
  }
  if (Array.isArray(data.permissions))
    data.permissions = data.permissions.map((rule) => (isObject(rule) && typeof rule.action === "string" ? { ...rule, action: renamedTool(rule.action) } : rule))

  if (own(data, "plugin")) {
    const value = take("plugin")
    const legacy = Array.isArray(value)
      ? value.flatMap((item) =>
          typeof item === "string" ? [item] : Array.isArray(item) && typeof item[0] === "string" ? [{ package: item[0], options: item[1] }] : [],
        )
      : []
    data.plugins = [...legacy, ...(Array.isArray(data.plugins) ? data.plugins : [])]
  }

  if (isObject(data.skills)) {
    data.skills = [...strings(data.skills.paths), ...strings(data.skills.urls)]
    converted.push("skills")
  }

  if (isObject(data.mcp)) {
    const mcp = data.mcp
    const legacy: Json = {}
    let changed = false
    for (const [name, raw] of Object.entries(mcp)) {
      if ((name === "servers" || name === "timeout") && !(isObject(raw) && (raw.type === "local" || raw.type === "remote"))) continue
      changed = true
      delete mcp[name]
      if (isObject(raw) && !own(raw, "type") && typeof raw.enabled === "boolean") {
        dropped.push(`mcp.${name}`)
        continue
      }
      if (!isObject(raw) || (raw.type !== "local" && raw.type !== "remote")) {
        dropped.push(`mcp.${name}`)
        continue
      }
      const known = raw.type === "local" ? MCP_LOCAL_KEYS : MCP_REMOTE_KEYS
      for (const key of Object.keys(raw)) if (!known.has(key)) dropped.push(`mcp.${name}.${key}`)
      legacy[name] = mcpServer(raw)
    }
    if (typeof mcp.timeout === "number") {
      mcp.timeout = { startup: mcp.timeout, catalog: mcp.timeout, execution: mcp.timeout }
      changed = true
    }
    if (Object.keys(legacy).length) {
      const native = isObject(mcp.servers) ? mcp.servers : {}
      for (const name of Object.keys(legacy)) if (own(native, name)) dropped.push(`mcp.${name}`)
      mcp.servers = { ...legacy, ...native }
    }
    if (changed) converted.push("mcp")
  }

  if (isObject(data.compaction)) {
    const compaction = data.compaction
    let changed = false
    for (const key of ["tail_turns", "prune"])
      if (own(compaction, key)) {
        delete compaction[key]
        dropped.push(`compaction.${key}`)
        changed = true
      }
    if (own(compaction, "preserve_recent_tokens")) {
      const tokens = compaction.preserve_recent_tokens
      delete compaction.preserve_recent_tokens
      const keep = isObject(compaction.keep) ? compaction.keep : {}
      if (!own(keep, "tokens")) compaction.keep = { ...keep, tokens }
      changed = true
    }
    if (own(compaction, "reserved")) {
      const reserved = compaction.reserved
      delete compaction.reserved
      if (!own(compaction, "buffer")) compaction.buffer = reserved
      changed = true
    }
    if (changed) converted.push("compaction")
  }

  // Provider lists and experimental policies become top-level policies, generated ones first.
  if (own(data, "enabled_providers") || own(data, "disabled_providers") || (isObject(data.experimental) && own(data.experimental, "policies"))) {
    const generated: Json[] = []
    if (own(data, "enabled_providers")) {
      const value = take("enabled_providers")
      if (Array.isArray(value)) {
        const names = strings(value)
        if (!value.length || names.length) {
          generated.push({ action: "provider.use", resource: "*", effect: "deny" })
          for (const name of names) generated.push({ action: "provider.use", resource: providerID(name), effect: "allow" })
        }
      }
    }
    if (own(data, "disabled_providers")) {
      const value = take("disabled_providers")
      for (const name of strings(value)) generated.push({ action: "provider.use", resource: providerID(name), effect: "deny" })
    }
    let experimental: unknown[] = []
    if (isObject(data.experimental) && own(data.experimental, "policies")) {
      experimental = Array.isArray(data.experimental.policies) ? data.experimental.policies : []
      delete data.experimental.policies
      converted.push("experimental.policies")
    }
    data.policies = [...generated, ...experimental, ...(Array.isArray(data.policies) ? data.policies : [])]
  }

  if (isObject(data.experimental)) {
    const experimental = data.experimental
    for (const key of [...UNSUPPORTED_EXPERIMENTAL, "automations", "schedules"])
      if (own(experimental, key)) {
        delete experimental[key]
        dropped.push(`experimental.${key}`)
      }
    if (own(experimental, "mcp_timeout")) {
      const value = experimental.mcp_timeout
      delete experimental.mcp_timeout
      converted.push("experimental.mcp_timeout")
      // V1 never applied this to connecting, unlike a per-server timeout. A V2 timeout wins.
      if (typeof value === "number") {
        const mcp = (data.mcp = isObject(data.mcp) ? data.mcp : {}) as Json
        const timeout = isObject(mcp.timeout) ? mcp.timeout : {}
        mcp.timeout = { catalog: value, execution: value, ...timeout }
      }
    }
    if (!Object.keys(experimental).length && converted.some((key) => key.startsWith("experimental"))) delete data.experimental
  }

  if (typeof data.model === "string") {
    const renamed = modelSelection(data.model)
    if (renamed && renamed !== data.model) {
      data.model = renamed
      converted.push("model")
    }
  }

  return { data, converted, dropped, ignored }
}
