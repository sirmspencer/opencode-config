// Compares the readers, fed through toV2, with OpenCode's own normalizer output in fixtures/v2 (see scripts/golden.ts), and
// flags when OpenCode's conversion code has changed since those files were generated.

import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"
import { agentModel, modelString } from "../src/agents-config.ts"
import { readSetting, SETTINGS } from "../src/fields.ts"
import { convertServer, serverNames } from "../src/mcp-config.ts"
import { hiddenModels } from "../src/models-config.ts"
import { readRules } from "../src/permissions-config.ts"
import { getPath } from "../src/safe-write.ts"
import { providerID, toV2 } from "../src/v1-to-v2.ts"
import { hashSources } from "../scripts/opencode-sources.ts"

const root = path.resolve(import.meta.dirname, "..")
const load = (name: string) => ({
  v1: JSON.parse(readFileSync(path.join(root, "fixtures", "v1", name), "utf8")) as Record<string, unknown>,
  v2: (JSON.parse(readFileSync(path.join(root, "fixtures", "v2", name), "utf8")) as { encoded: Record<string, unknown> }).encoded,
})
const FIXTURES = ["agents.json", "conflicts.json", "fields.json", "mcp.json", "models.json", "permissions.json"]

// The editors only see V2: every read goes through toV2 first.
const read = (v1: Record<string, unknown>) => toV2(v1).data

test("agent models read through toV2 match OpenCode", () => {
  for (const name of FIXTURES) {
    const { v1, v2 } = load(name)
    const agents = (v2.agents ?? {}) as Record<string, { model?: unknown }>
    for (const [id, agent] of Object.entries(agents)) assert.equal(agentModel(read(v1), id), modelString(agent.model), `${name}: ${id}`)
    // The V1 small model becomes the title agent's model.
    assert.equal(agentModel(read(v1), "title"), modelString(agents.title?.model), `${name}: title`)
  }
})

test("plain settings read through toV2 match OpenCode", () => {
  for (const name of FIXTURES) {
    const { v1, v2 } = load(name)
    for (const [id, setting] of Object.entries(SETTINGS))
      assert.deepEqual(readSetting(read(v1), setting), getPath(v2, setting.keys), `${name}: ${id}`)
  }
})

test("permission rules read through toV2 match OpenCode, in order", () => {
  for (const name of FIXTURES) {
    const { v1, v2 } = load(name)
    assert.deepEqual(readRules(read(v1)), v2.permissions ?? [], name)
  }
})

test("MCP server names read through toV2, and pasted V1 servers, match OpenCode", () => {
  for (const name of FIXTURES) {
    const { v1, v2 } = load(name)
    const servers = (getPath(v2, ["mcp", "servers"]) ?? {}) as Record<string, Record<string, unknown>>
    assert.deepEqual([...serverNames(read(v1))].sort(), Object.keys(servers).sort(), name)
    const legacy = (v1.mcp ?? {}) as Record<string, Record<string, unknown>>
    for (const [server, raw] of Object.entries(legacy)) {
      if (server === "servers") continue
      // Deliberate difference: pasted snippets use `env` (Claude Desktop, VS Code), so this plugin keeps it. OpenCode's V1
      // format only knows `environment` and drops `env`.
      const { env: _env, ...known } = raw
      assert.deepEqual(convertServer(known)?.server, servers[server], `${name}: ${server}`)
    }
  }
})

test("hidden models read through toV2 match OpenCode, plus V1 blacklists on purpose", () => {
  for (const name of FIXTURES) {
    const { v1, v2 } = load(name)
    const providers = (v2.providers ?? {}) as Record<string, { models?: Record<string, { disabled?: boolean }> }>
    const expected = new Set<string>()
    for (const [provider, entry] of Object.entries(providers))
      for (const [model, info] of Object.entries(entry.models ?? {})) if (info.disabled) expected.add(`${provider}/${model}`)
    // OpenCode ignores V1 blacklists. toV2 keeps them as the user's intent to hide those models, as V2 `disabled`,
    // unless a V2 entry for the provider replaces the V1 one.
    const legacy = (v1.provider ?? {}) as Record<string, { blacklist?: unknown }>
    const native = (v1.providers ?? {}) as Record<string, unknown>
    for (const [provider, entry] of Object.entries(legacy))
      if (Array.isArray(entry.blacklist) && !(providerID(provider) in native)) for (const model of entry.blacklist) expected.add(`${providerID(provider)}/${model}`)
    assert.deepEqual([...hiddenModels(read(v1))].sort(), [...expected].sort(), name)
  }
})

test("OpenCode's conversion code is unchanged since the fixtures were generated", (context) => {
  const recorded = JSON.parse(readFileSync(path.join(root, "fixtures", "opencode.json"), "utf8")) as {
    commit: string
    files: Record<string, string>
  }
  const packages = path.resolve(process.env.OPENCODE_SOURCE ?? path.join(root, "..", "opencode"), "packages")
  if (!existsSync(packages)) {
    context.skip(`no OpenCode checkout at ${packages}`)
    return
  }
  const changed = Object.entries(hashSources(packages))
    .filter(([file, hash]) => recorded.files[file] !== hash)
    .map(([file]) => file)
  assert.deepEqual(
    changed,
    [],
    `OpenCode's config conversion changed since the fixtures were generated (commit ${recorded.commit.slice(0, 12)}). ` +
      "Review the diff, run `bun scripts/golden.ts`, and check whether these tests still pass.",
  )
})
