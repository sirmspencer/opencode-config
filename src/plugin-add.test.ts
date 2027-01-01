import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { addPlugin, findPlugin, inspectLocal, inStyle, parseNpmView, partsFromManifest, pathStyle, removePlugin, specKind, targetOf } from "./plugin-add.ts"
import { ConfigWriteError } from "./safe-write.ts"

test("tells local, Git and npm specs apart", () => {
  assert.equal(specKind("./plugin"), "local")
  assert.equal(specKind("~/code/plugin"), "local")
  assert.equal(specKind("/abs/plugin"), "local")
  assert.equal(specKind("file:///abs/plugin"), "local")
  assert.equal(specKind("github:example/plugin"), "git")
  assert.equal(specKind("example/plugin"), "git")
  assert.equal(specKind("git+https://example.com/plugin.git"), "git")
  assert.equal(specKind("opencode-example"), "npm")
  assert.equal(specKind("@example/plugin@^1.2"), "npm")
  assert.equal(specKind("not a spec"), undefined)
})

test("classifies packages the way OpenCode does", () => {
  assert.equal(targetOf(partsFromManifest({ exports: { "./tui": "./tui.js" } })), "tui")
  assert.equal(targetOf(partsFromManifest({ exports: { ".": "./index.js", "./tui": "./tui.js" } })), "server")
  assert.equal(targetOf(partsFromManifest({ exports: { "./server": "./server.js" } })), "server")
  assert.equal(targetOf(partsFromManifest({ exports: { import: "./index.mjs" } })), "server")
  assert.equal(targetOf(partsFromManifest({ main: "index.js" })), "server")
  assert.equal(targetOf(partsFromManifest({ exports: { "./gui-experimental": "./plugin.toml" } })), "server")
  assert.equal(targetOf(partsFromManifest({})), undefined)
})

test("reads npm view output, including a list of versions", () => {
  assert.deepEqual(parseNpmView('{"exports":{"./tui":"./tui.js"}}'), { exports: { "./tui": "./tui.js" }, main: undefined })
  assert.deepEqual(parseNpmView('[{"main":"a.js"},{"main":"b.js"}]'), { exports: undefined, main: "b.js" })
  assert.deepEqual(parseNpmView(""), { exports: undefined, main: undefined })
  // Only `name` exists: npm prints the bare value.
  assert.deepEqual(parseNpmView('"some-package"'), { exports: undefined, main: undefined })
  assert.equal(parseNpmView("not json"), undefined)
})

test("inspects local plugin folders", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "plugin-add-"))
  const tui = path.join(root, "tui-only")
  mkdirSync(tui)
  writeFileSync(path.join(tui, "package.json"), JSON.stringify({ name: "x", exports: { "./tui": "./tui.js" } }))
  assert.equal(inspectLocal(tui, root).target, "tui")

  const files = path.join(root, "files")
  mkdirSync(files)
  writeFileSync(path.join(files, "server.ts"), "")
  assert.equal(inspectLocal("./files", root).target, "server")

  const empty = path.join(root, "empty")
  mkdirSync(empty)
  assert.equal(inspectLocal(empty, root).errors.length, 1)
  assert.match(inspectLocal(path.join(files, "server.ts"), root).errors[0], /directory/)
  assert.match(inspectLocal("./missing", root).errors[0], /Not found/)
})

test("adds, replaces another version, and removes", () => {
  const data: Record<string, unknown> = { plugins: ["a", { package: "@example/b@1.0.0", options: { on: true } }] }
  addPlugin(data, "c", "/config")
  addPlugin(data, "@example/b@2.0.0", "/config")
  assert.deepEqual(data.plugins, ["a", { package: "@example/b@2.0.0", options: { on: true } }, "c"])
  assert.throws(() => addPlugin(data, "a", "/config"), ConfigWriteError)
  assert.deepEqual(findPlugin(data, "@example/b", "/config"), { index: 1, spec: "@example/b@2.0.0", same: false })
  assert.throws(() => removePlugin(data, 0, "c"), ConfigWriteError)
  removePlugin(data, 2, "c")
  removePlugin(data, 1, "@example/b@2.0.0")
  removePlugin(data, 0, "a")
  assert.deepEqual(data, {})

  const fresh: Record<string, unknown> = {}
  addPlugin(fresh, "./local", "/config")
  assert.deepEqual(fresh, { plugins: ["./local"] })
})

test("finds a local plugin however its path is written", () => {
  const home = os.homedir()
  const data = { plugins: [path.join(home, "code", "plugin"), "./near"] }
  assert.deepEqual(findPlugin(data, "~/code/plugin", "/config"), { index: 0, spec: path.join(home, "code", "plugin"), same: true })
  assert.deepEqual(findPlugin(data, "/config/near", "/config"), { index: 1, spec: "./near", same: true })
  assert.deepEqual(findPlugin(data, "file:///config/near", "/config"), { index: 1, spec: "./near", same: true })
  assert.equal(findPlugin(data, "~/code/other", "/config"), undefined)
  assert.throws(() => addPlugin(data, "~/code/plugin", "/config"), ConfigWriteError)
})

test("writes a new local plugin the way the other local entries are written", () => {
  const home = os.homedir()
  const absolute = path.join(home, "code", "one")
  assert.equal(pathStyle({ plugins: [absolute, { package: path.join(home, "code", "two") }, "~/code/three", "npm-package"] }), "absolute")
  assert.equal(pathStyle({ plugins: ["~/a", "~/b"] }), "home")
  assert.equal(pathStyle({ plugins: ["npm-package"] }), undefined)

  assert.equal(inStyle("~/code/new", "absolute", "/config"), path.join(home, "code", "new"))
  assert.equal(inStyle(path.join(home, "code", "new"), "home", "/config"), "~/code/new")
  assert.equal(inStyle("/elsewhere/new", "home", "/config"), "/elsewhere/new")
  assert.equal(inStyle("/config/plugins/new", "relative", "/config"), "./plugins/new")
  assert.equal(inStyle("/config/plugins/new", "url", "/config"), "file:///config/plugins/new")
  assert.equal(inStyle("~/code/new", undefined, "/config"), "~/code/new")
  assert.equal(inStyle("npm-package", "absolute", "/config"), "npm-package")
})
