import assert from "node:assert/strict"
import test from "node:test"
import { readRules, writeRules, type Rule } from "./permissions-config.ts"
import { ConfigWriteError } from "./safe-write.ts"

const rule = (action: string, resource: string, effect: Rule["effect"]): Rule => ({ action, resource, effect })

test("reads rules in order, skipping entries that are not rules", () => {
  const data = { permissions: [rule("read", "*", "allow"), { action: "edit" }, rule("shell", "git *", "ask")] }
  assert.deepEqual(readRules(data), [rule("read", "*", "allow"), rule("shell", "git *", "ask")])
  assert.deepEqual(readRules({}), [])
})

test("writes rules and removes an empty list", () => {
  const data: Record<string, unknown> = { model: "a/m" }
  writeRules(data, [rule("read", "*", "deny")])
  assert.deepEqual(data, { model: "a/m", permissions: [rule("read", "*", "deny")] })
  writeRules(data, [])
  assert.deepEqual(data, { model: "a/m" })
})

test("refuses to rewrite a list it cannot fully read", () => {
  assert.throws(() => writeRules({ permissions: "allow" }, []), ConfigWriteError)
  assert.throws(() => writeRules({ permissions: [{ action: "read" }] }, []), ConfigWriteError)
})
