import assert from "node:assert/strict"
import { chmod, mkdtemp, readdir, readFile, stat, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { ConfigWriteError, getPath, listBackups, restoreBackup, setPath, updateJsonFile } from "./safe-write.ts"

async function fixture(content?: string) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "opencode-config-"))
  const file = path.join(dir, "opencode.json")
  if (content !== undefined) await writeFile(file, content)
  const list = async () => (await readdir(dir)).sort()
  const json = async () => JSON.parse(await readFile(file, "utf8"))
  return { dir, file, list, json }
}

test("changes one key, keeps the rest, and leaves a backup", async () => {
  const { file, list, json } = await fixture(JSON.stringify({ model: "a", lsp: true }))
  const { backup } = await updateJsonFile(file, (data) => (data.model = "b"))
  assert.deepEqual(await json(), { model: "b", lsp: true })
  assert.ok(backup)
  assert.deepEqual(JSON.parse(await readFile(backup!, "utf8")), { model: "a", lsp: true })
  const names = await list()
  assert.equal(names.length, 2)
  assert.ok(names.every((name) => !name.includes(".tmp-")))
})

test("creates a missing file without a backup", async () => {
  const { file, list, json } = await fixture()
  const { backup } = await updateJsonFile(file, (data) => (data.model = "a"))
  assert.equal(backup, undefined)
  assert.deepEqual(await json(), { model: "a" })
  assert.deepEqual(await list(), ["opencode.json"])
})

test("keeps only the newest backups", async () => {
  const { file, list } = await fixture("{}")
  for (let i = 0; i < 7; i++) await updateJsonFile(file, (data) => (data.n = i), { backups: 3 })
  assert.equal((await list()).filter((name) => name.includes(".bak.")).length, 3)
})

test("ignores manual backups with other names", async () => {
  const { dir, file, list } = await fixture("{}")
  await writeFile(path.join(dir, "opencode.json.bak-manual"), "{}")
  for (let i = 0; i < 3; i++) await updateJsonFile(file, (data) => (data.n = i), { backups: 1 })
  assert.ok((await list()).includes("opencode.json.bak-manual"))
})

test("refuses files that are not plain JSON and leaves them untouched", async () => {
  const text = '{\n  // comment\n  "model": "a"\n}\n'
  const { file, list } = await fixture(text)
  await assert.rejects(updateJsonFile(file, (data) => (data.model = "b")), ConfigWriteError)
  assert.equal(await readFile(file, "utf8"), text)
  assert.deepEqual(await list(), ["opencode.json"])
})

test("a write between the read and the backup is kept and the change is reapplied", async () => {
  const { file, json } = await fixture(JSON.stringify({ model: "a" }))
  await updateJsonFile(file, (data) => (data.model = "b"), {
    beforeBackup: async (attempt) => {
      if (attempt === 1) await writeFile(file, JSON.stringify({ model: "a", theirs: true }))
    },
  })
  assert.deepEqual(await json(), { model: "b", theirs: true })
})

test("gives up when the file keeps changing", async () => {
  const { file } = await fixture("{}")
  let n = 0
  await assert.rejects(
    updateJsonFile(file, (data) => (data.mine = true), {
      attempts: 2,
      beforeBackup: async () => writeFile(file, JSON.stringify({ theirs: n++ })),
    }),
    /kept changing/,
  )
})

test("setPath creates, replaces, and removes nested values", () => {
  const data: Record<string, unknown> = { agent: { build: { temperature: 1 } } }
  setPath(data, ["agent", "plan", "model"], "x")
  assert.equal(getPath(data, ["agent", "plan", "model"]), "x")
  setPath(data, ["agent", "plan", "model"], undefined)
  assert.deepEqual(data, { agent: { build: { temperature: 1 } } })
  setPath(data, ["agent", "build", "temperature"], undefined)
  assert.deepEqual(data, {})
  setPath(data, ["missing", "key"], undefined)
  assert.deepEqual(data, {})
})

test("keeps 10 backups by default", async () => {
  const { file, list } = await fixture(JSON.stringify({ n: -1 }))
  for (let i = 0; i < 12; i++) await updateJsonFile(file, (data) => (data.n = i))
  assert.equal((await list()).filter((name) => name.includes(".bak.")).length, 10)
})

test("lists backups newest first with their times", async () => {
  const { dir, file } = await fixture(JSON.stringify({ n: 0 }))
  await writeFile(path.join(dir, "opencode.json.bak.2026-01-01T10-00-00-000Z"), "{}")
  await writeFile(path.join(dir, "opencode.json.bak.2026-02-01T10-00-00-000Z"), '{"a":1}')
  await writeFile(path.join(dir, "opencode.json.bak-manual"), "{}")
  const backups = await listBackups(file)
  assert.deepEqual(
    backups.map((backup) => backup.name),
    ["opencode.json.bak.2026-02-01T10-00-00-000Z", "opencode.json.bak.2026-01-01T10-00-00-000Z"],
  )
  assert.equal(backups[0].date?.toISOString(), "2026-02-01T10:00:00.000Z")
  assert.equal(backups[0].size, 7)
})

test("restores a backup and backs up the current version first", async () => {
  const { file, json } = await fixture(JSON.stringify({ model: "a", lsp: true }))
  const { backup } = await updateJsonFile(file, (data) => {
    data.model = "b"
    delete data.lsp
    data.extra = 1
  })
  const { backup: undo } = await restoreBackup(file, backup!)
  assert.deepEqual(await json(), { model: "a", lsp: true })
  assert.deepEqual(JSON.parse(await readFile(undo!, "utf8")), { model: "b", extra: 1 })
})

test("refuses to restore a backup that is not a JSON object", async () => {
  const { dir, file, json } = await fixture(JSON.stringify({ model: "a" }))
  const bad = path.join(dir, "opencode.json.bak.2026-01-01T10-00-00-000Z")
  await writeFile(bad, "[1, 2]")
  await assert.rejects(restoreBackup(file, bad), ConfigWriteError)
  assert.deepEqual(await json(), { model: "a" })
})

test("keeps the file's permissions and creates new files as 0600", async () => {
  const { file } = await fixture(JSON.stringify({ a: 1 }))
  await chmod(file, 0o640)
  await updateJsonFile(file, (data) => (data.a = 2))
  assert.equal((await stat(file)).mode & 0o777, 0o640)

  const { file: fresh } = await fixture()
  await updateJsonFile(fresh, (data) => (data.a = 1))
  assert.equal((await stat(fresh)).mode & 0o777, 0o600)
})
