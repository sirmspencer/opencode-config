import assert from "node:assert/strict"
import test from "node:test"
import { parseBuffer, parseCount, readSetting, SETTINGS, writeSetting } from "./fields.ts"

test("reads V1 autoupdate as update", () => {
  assert.equal(readSetting({ autoupdate: false }, SETTINGS.update), "disable")
  assert.equal(readSetting({ autoupdate: "notify" }, SETTINGS.update), "notify")
  assert.equal(readSetting({ autoupdate: true }, SETTINGS.update), "auto")
  assert.equal(readSetting({ autoupdate: true, update: "notify" }, SETTINGS.update), "notify")
})

test("reads V1 autoshare as share", () => {
  assert.equal(readSetting({ autoshare: true }, SETTINGS.share), "auto")
  assert.equal(readSetting({ autoshare: false }, SETTINGS.share), undefined)
  assert.equal(readSetting({ autoshare: true, share: "disabled" }, SETTINGS.share), "disabled")
})

test("reads V1 snapshot and compaction names", () => {
  assert.equal(readSetting({ snapshot: false }, SETTINGS.snapshots), false)
  assert.equal(readSetting({ compaction: { reserved: 2000 } }, SETTINGS.compactionBuffer), 2000)
  assert.equal(readSetting({ compaction: { preserve_recent_tokens: 500 } }, SETTINGS.compactionKeep), 500)
  assert.equal(readSetting({ compaction: { reserved: 2000, buffer: "20%" } }, SETTINGS.compactionBuffer), "20%")
  assert.equal(readSetting({ snapshot: false, snapshots: true }, SETTINGS.snapshots), true)
  assert.equal(readSetting({ compaction: { preserve_recent_tokens: 500, keep: { tokens: 10 } } }, SETTINGS.compactionKeep), 10)
})

test("reads V1 skills paths and urls as one list", () => {
  const data = { skills: { paths: ["./skills"], urls: ["https://example.com/skills"] } }
  assert.deepEqual(readSetting(data, SETTINGS.skills), ["./skills", "https://example.com/skills"])
  assert.deepEqual(readSetting({ skills: ["./a"] }, SETTINGS.skills), ["./a"])
})

test("writes V2 and removes the V1 names", () => {
  const data: Record<string, unknown> = {
    autoupdate: true,
    update: "auto",
    autoshare: true,
    snapshot: true,
    compaction: { reserved: 100, buffer: 50, auto: true },
  }
  writeSetting(data, SETTINGS.share, "manual")
  writeSetting(data, SETTINGS.update, "notify")
  writeSetting(data, SETTINGS.snapshots, false)
  writeSetting(data, SETTINGS.compactionBuffer, "15%")
  assert.deepEqual(data, { update: "notify", share: "manual", snapshots: false, compaction: { auto: true, buffer: "15%" } })

  const skills: Record<string, unknown> = { skills: { paths: ["./a"] } }
  writeSetting(skills, SETTINGS.skills, ["./a", "./b"])
  assert.deepEqual(skills, { skills: ["./a", "./b"] })
})

test("clearing removes both names and empty parents", () => {
  const data: Record<string, unknown> = { compaction: { preserve_recent_tokens: 5, keep: { tokens: 10 } } }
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
