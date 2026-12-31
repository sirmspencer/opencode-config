import assert from "node:assert/strict"
import test from "node:test"
import { agentModel, setAgentModel } from "./agents-config.ts"
import { ConfigWriteError } from "./safe-write.ts"

test("reads a V1 agent model with its variant", () => {
  assert.equal(agentModel({ agent: { plan: { model: "a/one", variant: "high" } } }, "plan"), "a/one#high")
  assert.equal(agentModel({ agent: { plan: { model: "a/one#low", variant: "high" } } }, "plan"), "a/one#low")
})

test("reads a V1 mode entry over a V1 agent entry", () => {
  const data = { agent: { plan: { model: "a/agent" } }, mode: { plan: { model: "a/mode" } } }
  assert.equal(agentModel(data, "plan"), "a/mode")
})

test("reads V1 small_model as the title model", () => {
  assert.equal(agentModel({ small_model: "a/small" }, "title"), "a/small")
  assert.equal(agentModel({ small_model: "a/small", agent: { title: { model: "a/agent" } } }, "title"), "a/agent")
  assert.equal(agentModel({ small_model: "a/small" }, "plan"), undefined)
})

test("a V2 entry replaces V1 entries even without a model", () => {
  const data = { agent: { plan: { model: "a/v1" } }, small_model: "a/small", agents: { plan: { steps: 3 }, title: {} } }
  assert.equal(agentModel(data, "plan"), undefined)
  assert.equal(agentModel(data, "title"), undefined)
  assert.equal(agentModel({ agents: { plan: { model: "a/v2#high" } } }, "plan"), "a/v2#high")
})

test("reads decoded model objects", () => {
  const data = { agents: { plan: { model: { providerID: "a", model: "m", variant: "v" } } } }
  assert.equal(agentModel(data, "plan"), "a/m#v")
})

test("writes V2 and converts model-only V1 entries", () => {
  const data = { agent: { plan: { model: "a/old", variant: "high" }, build: { model: "a/b" } }, mode: { plan: { model: "a/m" } } }
  setAgentModel(data, "plan", "a/new")
  assert.deepEqual(data, { agent: { build: { model: "a/b" } }, agents: { plan: { model: "a/new" } } })
})

test("writing the title model removes small_model", () => {
  const data: Record<string, unknown> = { small_model: "a/small", model: "a/main" }
  setAgentModel(data, "title", "a/new")
  assert.deepEqual(data, { model: "a/main", agents: { title: { model: "a/new" } } })
})

test("clearing removes the V2 model and the converted V1 entries", () => {
  const data = { agent: { plan: { model: "a/old" } }, agents: { plan: { model: "a/v2", steps: 3 } } }
  setAgentModel(data, "plan", undefined)
  assert.deepEqual(data, { agents: { plan: { steps: 3 } } })

  const small: Record<string, unknown> = { small_model: "a/small" }
  setAgentModel(small, "title", undefined)
  assert.deepEqual(small, {})
})

test("refuses to shadow a V1 entry with other settings", () => {
  const data = { agent: { plan: { model: "a/old", prompt: "Plan carefully" } } }
  assert.throws(() => setAgentModel(data, "plan", "a/new"), ConfigWriteError)
  assert.deepEqual(data, { agent: { plan: { model: "a/old", prompt: "Plan carefully" } } })
})

test("leaves an already shadowed V1 entry alone", () => {
  const data = { agent: { plan: { prompt: "Ignored by V2" } }, agents: { plan: { steps: 3 } } }
  setAgentModel(data, "plan", "a/new")
  assert.deepEqual(data, { agent: { plan: { prompt: "Ignored by V2" } }, agents: { plan: { steps: 3, model: "a/new" } } })
})
