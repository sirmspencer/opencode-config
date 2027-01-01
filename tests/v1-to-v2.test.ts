// Checks the full V1 to V2 conversion against OpenCode's own normalizer output in fixtures/v2 (see scripts/golden.ts).

import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"
import { toV2 } from "../src/v1-to-v2.ts"

const root = path.resolve(import.meta.dirname, "..")
type Golden = { encoded: Record<string, unknown>; diagnostics: { kind: string; path: string[] }[] }
const fixtures = readdirSync(path.join(root, "fixtures", "v1")).filter((name) => name.endsWith(".json"))
const load = (name: string) => ({
  v1: JSON.parse(readFileSync(path.join(root, "fixtures", "v1", name), "utf8")) as Record<string, unknown>,
  golden: JSON.parse(readFileSync(path.join(root, "fixtures", "v2", name), "utf8")) as Golden,
})

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** OpenCode's output holds models as { providerID, model, variant }; the file form is "provider/model#variant". */
function modelStrings(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(modelStrings)
  if (!isObject(value)) return value
  if (typeof value.providerID === "string" && typeof value.model === "string" && Object.keys(value).every((key) => ["providerID", "model", "variant"].includes(key)))
    return `${value.providerID}/${value.model}${value.variant ? `#${value.variant}` : ""}`
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, modelStrings(item)]))
}

/** OpenCode's result with this plugin's deliberate difference applied: V1 blacklists hide those models. */
function expected(v1: Record<string, unknown>, golden: Golden) {
  const result = structuredClone(modelStrings(golden.encoded)) as Record<string, unknown>
  const legacy = isObject(v1.provider) ? v1.provider : {}
  const native = isObject(v1.providers) ? v1.providers : {}
  for (const [id, entry] of Object.entries(legacy)) {
    if (!isObject(entry) || !Array.isArray(entry.blacklist) || id in native) continue
    const providers = (result.providers ??= {}) as Record<string, Record<string, unknown>>
    const target = (providers[id] ??= {})
    const models = (target.models ??= {}) as Record<string, Record<string, unknown>>
    for (const name of entry.blacklist as string[]) models[name] = { ...models[name], disabled: true }
  }
  return result
}

for (const name of fixtures)
  test(`converts ${name} like OpenCode`, () => {
    const { v1, golden } = load(name)
    const { data } = toV2(v1)
    assert.deepEqual(modelStrings(data), expected(v1, golden))
  })

test("reports what OpenCode drops", () => {
  for (const name of fixtures) {
    const { v1, golden } = load(name)
    const { dropped } = toV2(v1)
    const reported = new Set(dropped)
    // Blacklists are converted on purpose, and conflicts are reported by the V1 name they replace.
    const lost = golden.diagnostics
      .filter((item) => item.kind !== "conflict" && item.path.at(-1) !== "blacklist")
      .map((item) => item.path.join("."))
    for (const item of lost) assert.ok([...reported].some((entry) => item.startsWith(entry) || entry.startsWith(item)), `${name}: ${item}`)
  }
})

test("leaves a V2 file unchanged", () => {
  const { v1, golden } = load("agents-full.json")
  const once = toV2(v1).data
  const twice = toV2(once)
  assert.deepEqual(twice.data, once)
  assert.deepEqual(twice.converted, [])
  assert.ok(golden)
})

test("keeps keys OpenCode ignores and references as written", () => {
  const { data, ignored } = toV2({ logLevel: "debug", layout: "auto", mcp: { a: { type: "local", command: ["x"], environment: { K: "{env:EXAMPLE_KEY}" } } } })
  assert.deepEqual(ignored, ["logLevel", "layout"])
  assert.equal(data.logLevel, "debug")
  assert.deepEqual(data.mcp, { servers: { a: { type: "local", command: ["x"], environment: { K: "{env:EXAMPLE_KEY}" } } } })
})
