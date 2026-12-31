import assert from "node:assert/strict"
import test from "node:test"
import { hiddenModels, migrateBlacklists, setModelDisabled } from "./models-config.ts"
import { ConfigWriteError } from "./safe-write.ts"

const custom = { npm: "@ai-sdk/openai-compatible", name: "Local", models: { small: { name: "Small" } } }

test("reads V1 blacklists and V2 disabled models", () => {
  const hidden = hiddenModels({
    provider: { a: { blacklist: ["old", "both"] } },
    providers: { a: { models: { both: { disabled: true }, fresh: { disabled: true } } } },
  })
  assert.deepEqual(Object.fromEntries(hidden), { "a/old": "blacklisted", "a/both": "disabled", "a/fresh": "disabled" })
})

test("a V2 entry without disabled overrides a V1 blacklist", () => {
  const hidden = hiddenModels({
    provider: { a: { blacklist: ["m"] } },
    providers: { a: { models: { m: { name: "M" } } } },
  })
  assert.equal(hidden.size, 0)
})

test("hiding a model writes V2 and converts that provider's blacklist", () => {
  const data = { provider: { a: { blacklist: ["old"] }, b: { blacklist: ["x"] } } }
  setModelDisabled(data, "a", "new", true)
  assert.deepEqual(data, {
    provider: { b: { blacklist: ["x"] } },
    providers: { a: { models: { old: { disabled: true }, new: { disabled: true } } } },
  })
})

test("showing a model removes its V2 entry and empty parents", () => {
  const data: Record<string, unknown> = { providers: { a: { models: { m: { disabled: true } } } } }
  setModelDisabled(data, "a", "m", false)
  assert.deepEqual(data, {})
})

test("showing a blacklisted model converts the blacklist without it", () => {
  const data: Record<string, unknown> = { provider: { a: { blacklist: ["m", "n"] } } }
  setModelDisabled(data, "a", "m", false)
  assert.deepEqual(data, { providers: { a: { models: { n: { disabled: true } } } } })
})

test("keeps other V2 model settings when toggling", () => {
  const data = { providers: { a: { models: { m: { name: "M" } } } } }
  setModelDisabled(data, "a", "m", true)
  assert.deepEqual(data, { providers: { a: { models: { m: { name: "M", disabled: true } } } } })
  setModelDisabled(data, "a", "m", false)
  assert.deepEqual(data, { providers: { a: { models: { m: { name: "M" } } } } })
})

test("refuses to write a provider whose V1 entry has other settings", () => {
  const data = { provider: { local: { ...custom, blacklist: ["small"] } } }
  assert.throws(() => setModelDisabled(data, "local", "small", false), ConfigWriteError)
  assert.deepEqual(data, { provider: { local: { ...custom, blacklist: ["small"] } } })
})

test("migrates blacklist-only providers and leaves others", () => {
  const data = {
    provider: { a: { blacklist: ["x"] }, local: { ...custom, blacklist: ["small"] }, plain: custom },
    providers: { a: { models: { x: { disabled: false } } } },
  }
  assert.deepEqual(migrateBlacklists(data), { converted: ["a"], skipped: ["local"] })
  assert.deepEqual(data, {
    provider: { local: { ...custom, blacklist: ["small"] }, plain: custom },
    // An existing V2 setting wins over the converted blacklist entry.
    providers: { a: { models: { x: { disabled: false } } } },
  })
})
