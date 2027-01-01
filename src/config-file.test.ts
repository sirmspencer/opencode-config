import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { converts, load, save } from "./config-file.ts"
import { listBackups } from "./safe-write.ts"

const temp = () => path.join(mkdtempSync(path.join(os.tmpdir(), "config-file-")), "opencode.json")
const text = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`
const readJson = (file: string) => JSON.parse(readFileSync(file, "utf8"))

test("load normalizes a V1 file and reports the conversion", () => {
  const file = temp()
  writeFileSync(file, text({ autoshare: true, small_model: "a/small" }))
  const loaded = load(file)
  assert.deepEqual(loaded.data, { share: "auto", agents: { title: { model: "a/small" } } })
  assert.ok(converts(loaded))
})

test("load of a V2 file converts nothing", () => {
  const file = temp()
  writeFileSync(file, text({ share: "auto" }))
  assert.equal(converts(load(file)), false)
})

test("a missing file loads as empty and saves as a new file", async () => {
  const file = temp()
  const loaded = load(file)
  assert.equal(loaded.text, undefined)
  const { backup } = await save(loaded, (data) => (data.share = "manual"))
  assert.equal(backup, undefined)
  assert.deepEqual(readJson(file), { share: "manual" })
})

test("the first save writes the whole file as V2", async () => {
  const file = temp()
  writeFileSync(file, text({ autoshare: true, snapshot: false }))
  const { backup, loaded } = await save(load(file), (data) => (data.shell = "/bin/zsh"))
  assert.deepEqual(readJson(file), { share: "auto", snapshots: false, shell: "/bin/zsh" })
  assert.equal(converts(loaded), false)
  assert.ok(backup)
  assert.deepEqual(readJson(backup), { autoshare: true, snapshot: false })
})

test("a change made after loading is kept, with the edit applied on top", async () => {
  const file = temp()
  writeFileSync(file, text({ share: "auto" }))
  const loaded = load(file)
  // Someone else writes the file, in V1, while the dialog is open.
  writeFileSync(file, text({ share: "auto", autoupdate: false }))
  await save(loaded, (data) => (data.shell = "/bin/zsh"))
  assert.deepEqual(readJson(file), { share: "auto", update: "disable", shell: "/bin/zsh" })
  // The rolled-back first attempt leaves no backup behind; the kept one holds the other writer's version.
  const backups = await listBackups(file)
  assert.equal(backups.length, 1)
  assert.deepEqual(readJson(backups[0].path), { share: "auto", autoupdate: false })
})

test("a save can follow the previous one without reloading", async () => {
  const file = temp()
  writeFileSync(file, text({}))
  const first = await save(load(file), (data) => (data.share = "auto"))
  await save(first.loaded, (data) => (data.shell = "/bin/zsh"))
  assert.deepEqual(readJson(file), { share: "auto", shell: "/bin/zsh" })
  assert.equal((await listBackups(file)).length, 2)
})
