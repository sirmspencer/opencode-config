import path from "node:path"
import os from "node:os"
import assert from "node:assert/strict"
import test from "node:test"
import { entryFor, inferFields, packageName, parseNumber, pluginEntries, readRegistry, setPluginOption } from "./plugin-options.ts"
import { ConfigWriteError } from "./safe-write.ts"

const cli = () => ({
  theme: { name: "opencode" },
  plugins: [
    "/home/test/plugins/plain",
    { package: "/home/test/plugins/limits", options: { default: { total: { warn: 2 } } } },
    "./relative",
    "@scope/remote@1.2.0",
    { package: "remote-two@^2" },
  ],
})

test("lists entries with local paths and package names", () => {
  const entries = pluginEntries(cli(), "/home/test/.config/opencode")
  assert.deepEqual(
    entries.map((entry) => [entry.index, entry.name, entry.local]),
    [
      [0, "plain", "/home/test/plugins/plain"],
      [1, "limits", "/home/test/plugins/limits"],
      [2, "relative", "/home/test/.config/opencode/relative"],
      [3, "@scope/remote", undefined],
      [4, "remote-two", undefined],
    ],
  )
  assert.deepEqual(entries[1].options, { default: { total: { warn: 2 } } })
})

test("strips package versions", () => {
  assert.equal(packageName("@scope/name@1.2"), "@scope/name")
  assert.equal(packageName("@scope/name"), "@scope/name")
  assert.equal(packageName("name@^1"), "name")
})

test("matches a module to its entry", () => {
  const entries = pluginEntries(cli(), "/home/test/.config/opencode")
  assert.equal(entryFor(entries, "file:///home/test/plugins/limits/src/tui.tsx?__opencode_reload=3")?.index, 1)
  assert.equal(entryFor(entries, "file:///home/test/plugins/plain/index.js")?.index, 0)
  assert.equal(entryFor(entries, "file:///cache/node_modules/@scope/remote/dist/tui.js")?.index, 3)
  assert.equal(entryFor(entries, "file:///cache/node_modules/remote-two/tui.js")?.index, 4)
  // A sibling directory with a longer name is not a match.
  assert.equal(entryFor(entries, "file:///home/test/plugins/plain-extra/index.js"), undefined)
  assert.equal(entryFor(entries, "not a url"), undefined)
})

test("matches through symlinks", () => {
  const entries = pluginEntries({ plugins: ["/link/plugin"] }, "/")
  const real = (file: string) => file.replace(/^\/link\//, "/real/")
  assert.equal(entryFor(entries, "file:///real/plugin/tui.tsx", real)?.index, 0)
})

test("sets options on string and object entries", () => {
  const data: Record<string, unknown> = cli()
  setPluginOption(data, 0, "/home/test/plugins/plain", ["enabled"], false)
  setPluginOption(data, 1, "/home/test/plugins/limits", ["default", "total", "stop"], 5)
  const plugins = data.plugins as unknown[]
  assert.deepEqual(plugins[0], { package: "/home/test/plugins/plain", options: { enabled: false } })
  assert.deepEqual(plugins[1], { package: "/home/test/plugins/limits", options: { default: { total: { warn: 2, stop: 5 } } } })
  assert.deepEqual(data.theme, { name: "opencode" })
})

test("clearing the last option turns the entry back into a string", () => {
  const data: Record<string, unknown> = cli()
  setPluginOption(data, 1, "/home/test/plugins/limits", ["default", "total", "warn"], undefined)
  assert.equal((data.plugins as unknown[])[1], "/home/test/plugins/limits")
})

test("keeps other entry fields when clearing options", () => {
  const data: Record<string, unknown> = { plugins: [{ package: "p", options: { a: 1 }, note: "kept" }] }
  setPluginOption(data, 0, "p", ["a"], undefined)
  assert.deepEqual(data.plugins, [{ package: "p", note: "kept" }])
})

test("refuses when the entry moved", () => {
  const data: Record<string, unknown> = cli()
  assert.throws(() => setPluginOption(data, 0, "/home/test/plugins/limits", ["a"], 1), ConfigWriteError)
  assert.deepEqual(data, cli())
})

test("reads only valid version 1 descriptions", () => {
  const registry = new Map<unknown, unknown>([
    ["file:///a/tui.tsx", { version: 1, title: "A", options: [{ key: ["x"], type: "number", label: "X" }] }],
    ["file:///b/tui.tsx", { version: 2, title: "B", options: [] }],
    ["file:///c/tui.tsx", { version: 1, title: "C", options: [{ key: ["x"], type: "unknown", label: "X" }] }],
    [
      "file:///d/tui.tsx",
      {
        version: 1,
        title: "D",
        options: [
          { key: ["models"], type: "record", label: "Models", keyType: "model", fields: [{ key: ["warn"], type: "number", label: "Warn" }] },
        ],
      },
    ],
    [
      "file:///e/tui.tsx",
      { version: 1, title: "E", options: [{ key: ["r"], type: "record", label: "R", fields: [{ key: ["n"], type: "record", label: "N", fields: [] }] }] },
    ],
  ])
  assert.deepEqual([...readRegistry(registry).keys()], ["file:///a/tui.tsx", "file:///d/tui.tsx"])
  const record = readRegistry(registry).get("file:///d/tui.tsx")?.options[0]
  assert.equal(record?.type === "record" && record.keyType, "model")
  assert.equal(readRegistry(undefined).size, 0)
})

test("infers fields from options that are set", () => {
  const fields = inferFields({ default: { total: { warn: 2 } }, on: true, name: "x", tags: ["a"], mixed: [1, "a"] })
  assert.deepEqual(
    fields.map((field) => [field.label, field.type, field.readonly ?? false]),
    [
      ["default.total.warn", "number", false],
      ["on", "boolean", false],
      ["name", "string", false],
      ["tags", "list", false],
      ["mixed", "string", true],
    ],
  )
})

test("parses numbers within bounds", () => {
  assert.equal(parseNumber({}, " 2.5 "), 2.5)
  assert.equal(parseNumber({}, ""), undefined)
  assert.equal(parseNumber({}, "abc"), "invalid")
  assert.equal(parseNumber({ min: 0, max: 100 }, "120"), "invalid")
  assert.equal(parseNumber({ min: 0 }, "-1"), "invalid")
})

test("keeps a named parent when its last option is cleared", () => {
  const data: Record<string, unknown> = { plugins: [{ package: "p", options: { models: { "a/*": { total: { stop: 5 } } } } }] }
  setPluginOption(data, 0, "p", ["models", "a/*", "total", "stop"], undefined, ["models", "a/*"])
  assert.deepEqual(data.plugins, [{ package: "p", options: { models: { "a/*": {} } } }])
})

test("reads ~ paths as local plugins", () => {
  const [entry] = pluginEntries({ plugins: ["~/code/opencode-example"] }, "/config")
  assert.equal(entry.local, path.join(os.homedir(), "code", "opencode-example"))
  assert.equal(entry.name, "opencode-example")
})
