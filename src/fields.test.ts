import assert from "node:assert/strict"
import test from "node:test"
import { parseBuffer, parseCount, readSetting, SETTINGS, writeSetting } from "./fields.ts"

test("reads and writes a nested setting", () => {
  const data: Record<string, unknown> = { compaction: { auto: false } }
  assert.equal(readSetting(data, SETTINGS.compactionAuto), false)
  writeSetting(data, SETTINGS.compactionKeep, 4000)
  assert.deepEqual(data, { compaction: { auto: false, keep: { tokens: 4000 } } })
})

test("clearing removes empty parents", () => {
  const data: Record<string, unknown> = { compaction: { keep: { tokens: 4000 } } }
  writeSetting(data, SETTINGS.compactionKeep, undefined)
  assert.deepEqual(data, {})
})

test("parses counts and buffers", () => {
  assert.equal(parseCount(" 12 "), 12)
  assert.equal(parseCount(""), undefined)
  assert.equal(parseCount("-1"), "invalid")
  assert.equal(parseCount("1.5"), "invalid")
  assert.equal(parseBuffer("20%"), "20%")
  assert.equal(parseBuffer("12.5%"), "12.5%")
  assert.equal(parseBuffer("100%"), "invalid")
  assert.equal(parseBuffer("0%"), "invalid")
  assert.equal(parseBuffer("4000"), 4000)
})
