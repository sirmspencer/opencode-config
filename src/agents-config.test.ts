import assert from "node:assert/strict"
import test from "node:test"
import { agentModel, modelString, setAgentModel } from "./agents-config.ts"

test("reads an agent model", () => {
  assert.equal(agentModel({ agents: { build: { model: "a/m#fast" } } }, "build"), "a/m#fast")
  assert.equal(agentModel({ agents: { build: {} } }, "build"), undefined)
  assert.equal(agentModel({}, "title"), undefined)
})

test("reads decoded model objects", () => {
  assert.equal(modelString({ providerID: "a", model: "m", variant: "fast" }), "a/m#fast")
  assert.equal(modelString({ providerID: "a", model: "m" }), "a/m")
})

test("writes and clears an agent model, keeping other agent settings", () => {
  const data: Record<string, unknown> = { agents: { build: { steps: 3 } } }
  setAgentModel(data, "build", "a/m")
  assert.deepEqual(data, { agents: { build: { steps: 3, model: "a/m" } } })
  setAgentModel(data, "build", undefined)
  assert.deepEqual(data, { agents: { build: { steps: 3 } } })
})

test("clearing the only setting removes empty parents", () => {
  const data: Record<string, unknown> = { agents: { title: { model: "a/m" } } }
  setAgentModel(data, "title", undefined)
  assert.deepEqual(data, {})
})
