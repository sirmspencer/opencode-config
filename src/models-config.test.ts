import assert from "node:assert/strict"
import test from "node:test"
import { hiddenModels, setModelDisabled } from "./models-config.ts"

test("reads disabled models", () => {
  const hidden = hiddenModels({
    providers: { a: { models: { off: { disabled: true }, on: { name: "On" }, open: { disabled: false } } }, b: "bad" },
  })
  assert.deepEqual([...hidden], ["a/off"])
})

test("hides a model, keeping its other settings", () => {
  const data: Record<string, unknown> = { providers: { a: { name: "A", models: { m: { name: "M" } } } } }
  setModelDisabled(data, "a", "m", true)
  assert.deepEqual(data, { providers: { a: { name: "A", models: { m: { name: "M", disabled: true } } } } })
})

test("showing a model removes empty parents", () => {
  const data: Record<string, unknown> = { providers: { a: { models: { m: { disabled: true } } } } }
  setModelDisabled(data, "a", "m", false)
  assert.deepEqual(data, {})
})
