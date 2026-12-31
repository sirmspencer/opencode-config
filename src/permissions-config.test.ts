import assert from "node:assert/strict"
import test from "node:test"
import { legacyRuleCount, readRules, writeRules, type Rule } from "./permissions-config.ts"
import { ConfigWriteError } from "./safe-write.ts"

const rule = (action: string, resource: string, effect: Rule["effect"]): Rule => ({ action, resource, effect })

const mixed = () => ({
  tools: { write: false, webfetch: true },
  permission: { read: "allow", bash: { "*": "ask", "git status": "allow" }, task: "deny" },
  permissions: [{ action: "read", resource: "*/.env*", effect: "deny" }],
  model: "a/m",
})

test("reads V1 tools, V1 permission and V2 permissions in OpenCode's order", () => {
  assert.deepEqual(readRules(mixed()), [
    rule("edit", "*", "deny"),
    rule("webfetch", "*", "allow"),
    rule("read", "*", "allow"),
    rule("shell", "*", "ask"),
    rule("shell", "git status", "allow"),
    rule("subagent", "*", "deny"),
    rule("read", "*/.env*", "deny"),
  ])
  assert.equal(legacyRuleCount(mixed()), 6)
})

test("reads a single V1 effect as a rule for everything", () => {
  assert.deepEqual(readRules({ permission: "ask", permissions: [rule("shell", "ls", "allow")] }), [
    rule("*", "*", "ask"),
    rule("shell", "ls", "allow"),
  ])
})

test("renames old media tool names in V2 rules", () => {
  assert.deepEqual(readRules({ permissions: [rule("experimental_image_generate", "*", "deny")] }), [rule("generate_image", "*", "deny")])
})

test("ignores invalid V1 entries", () => {
  assert.deepEqual(readRules({ tools: { a: "yes" }, permission: { b: "maybe", c: { x: 1 } } }), [])
})

test("writing converts everything to V2 and keeps other settings", () => {
  const data: Record<string, unknown> = mixed()
  const rules = readRules(data)
  writeRules(data, rules, [...rules, rule("shell", "ls", "allow")])
  assert.deepEqual(data, { model: "a/m", permissions: [...rules, rule("shell", "ls", "allow")] })
  assert.equal(legacyRuleCount(data), 0)
})

test("writing no rules removes every permission key", () => {
  const data: Record<string, unknown> = mixed()
  writeRules(data, readRules(data), [])
  assert.deepEqual(data, { model: "a/m" })
})

test("refuses when the file changed since the list was read", () => {
  const data: Record<string, unknown> = mixed()
  const stale = readRules({ permission: { read: "allow" } })
  assert.throws(() => writeRules(data, stale, []), ConfigWriteError)
  assert.deepEqual(data, mixed())
})

test("refuses to drop V2 entries it cannot read", () => {
  const data: Record<string, unknown> = { permission: { read: "allow" }, permissions: [rule("shell", "ls", "allow"), { action: "x" }] }
  assert.throws(() => writeRules(data, readRules(data), []), ConfigWriteError)
})
