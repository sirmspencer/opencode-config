import assert from "node:assert/strict"
import test from "node:test"
import { addServer, checkServer, parsePairs, parseSnippet, resolveEnv, serverNames, splitCommand, type Checks } from "./mcp-config.ts"
import { ConfigWriteError } from "./safe-write.ts"

const checks = (overrides: Partial<Checks> = {}): Checks => ({
  which: (command) => ["npx", "uvx", "node"].includes(command),
  exists: (file) => file === "/usr/local/bin/server" || file === "/srv",
  env: { EXAMPLE_TOKEN: "example-value" },
  ...overrides,
})

const mixed = () => ({
  model: "a/m",
  mcp: {
    legacy: { type: "local", command: ["npx", "legacy"], enabled: true },
    timeout: 5000,
    servers: { modern: { type: "remote", url: "https://example.com/mcp" } },
  },
})

test("reads server names from V1 and V2 entries", () => {
  assert.deepEqual([...serverNames(mixed())].sort(), ["legacy", "modern"])
  assert.deepEqual([...serverNames({ mcp: { servers: { type: "local", command: ["x"] } } })], ["servers"])
  assert.equal(serverNames({}).size, 0)
})

test("parses a Claude Desktop snippet", () => {
  const { servers } = parseSnippet(`{
    "mcpServers": {
      "files": { "command": "npx", "args": ["-y", "@example/files", "/srv"], "env": { "API_KEY": "{env:EXAMPLE_TOKEN}" } },
      "web": { "url": "https://example.com/mcp", "headers": { "Authorization": "Bearer {env:EXAMPLE_TOKEN}" } }
    }
  }`)
  assert.deepEqual(servers, [
    {
      name: "files",
      server: { type: "local", command: ["npx", "-y", "@example/files", "/srv"], environment: { API_KEY: "{env:EXAMPLE_TOKEN}" } },
      ignored: [],
    },
    { name: "web", server: { type: "remote", url: "https://example.com/mcp", headers: { Authorization: "Bearer {env:EXAMPLE_TOKEN}" } }, ignored: [] },
  ])
})

test("parses VS Code servers and reports ignored keys", () => {
  const { servers } = parseSnippet(`{"servers": {"a": {"type": "stdio", "command": "uvx", "args": ["a"], "alwaysAllow": ["x"]}, "b": {"type": "http", "url": "https://example.com"}}}`)
  assert.deepEqual(servers, [
    { name: "a", server: { type: "local", command: ["uvx", "a"] }, ignored: ["alwaysAllow"] },
    { name: "b", server: { type: "remote", url: "https://example.com" }, ignored: [] },
  ])
})

test("parses OpenCode V1 and V2 snippets, including V1 enabled and env", () => {
  const v1 = parseSnippet(`{"mcp": {"one": {"type": "local", "command": ["npx", "one"], "enabled": false, "env": {"A": "1"}}}}`)
  assert.deepEqual(v1.servers, [{ name: "one", server: { type: "local", command: ["npx", "one"], environment: { A: "1" }, disabled: true }, ignored: [] }])
  const v2 = parseSnippet(`{"mcp": {"servers": {"two": {"type": "remote", "url": "https://example.com", "disabled": true}}}}`)
  assert.deepEqual(v2.servers, [{ name: "two", server: { type: "remote", url: "https://example.com", disabled: true }, ignored: [] }])
})

test("parses a lone server and a fragment without braces", () => {
  assert.deepEqual(parseSnippet(`{"command": "node", "args": ["server.js"]}`).servers, [
    { server: { type: "local", command: ["node", "server.js"] }, ignored: [] },
  ])
  assert.deepEqual(parseSnippet(`"files": {"command": "npx", "args": ["files"]}`).servers[0].name, "files")
})

test("reports text that is not a snippet", () => {
  assert.match(parseSnippet("not json").error ?? "", /Not valid JSON/)
  assert.match(parseSnippet(`{"theme": "dark"}`).error ?? "", /No MCP servers/)
})

test("splits command lines and pairs", () => {
  assert.deepEqual(splitCommand(`npx -y "@example/server" '/path with space'`), ["npx", "-y", "@example/server", "/path with space"])
  assert.deepEqual(parsePairs(`A=1 B="two words"\nC={env:X}`), { A: "1", B: "two words", C: "{env:X}" })
  assert.equal(parsePairs("A=1 nope"), "invalid")
})

test("checks names against both formats", () => {
  const names = serverNames(mixed())
  const local = { type: "local" as const, command: ["npx", "x"] }
  assert.deepEqual(checkServer("legacy", local, names, checks()).errors, ["A server named legacy already exists"])
  assert.deepEqual(checkServer("modern", local, names, checks()).errors, ["A server named modern already exists"])
  assert.deepEqual(checkServer("bad name", local, names, checks()).errors.length, 1)
  assert.deepEqual(checkServer("servers", local, names, checks()).errors, ['"servers" is reserved'])
  assert.deepEqual(checkServer("fresh", local, names, checks()), { errors: [], warnings: [] })
})

test("checks commands, directories and URLs", () => {
  const names = new Set<string>()
  assert.deepEqual(checkServer("a", { type: "local", command: ["missing-tool"] }, names, checks()).errors, ["missing-tool is not on PATH"])
  assert.deepEqual(checkServer("a", { type: "local", command: ["/usr/local/bin/server"] }, names, checks()).errors, [])
  assert.deepEqual(checkServer("a", { type: "local", command: ["/nope/server"] }, names, checks()).errors, ["Command not found: /nope/server"])
  assert.deepEqual(checkServer("a", { type: "local", command: ["npx"], cwd: "/missing" }, names, checks()).errors, ["Working directory not found: /missing"])
  assert.deepEqual(checkServer("a", { type: "local", command: ["npx"], cwd: "relative" }, names, checks()).errors, [])
  assert.deepEqual(checkServer("a", { type: "remote", url: "nope" }, names, checks()).errors, ["Not a valid URL: nope"])
  assert.deepEqual(checkServer("a", { type: "remote", url: "ftp://example.com" }, names, checks()).errors, ["URL must start with http:// or https://"])
  assert.equal(checkServer("a", { type: "remote", url: "http://example.com" }, names, checks()).warnings.length, 1)
  assert.equal(checkServer("a", { type: "remote", url: "http://localhost:3000" }, names, checks()).warnings.length, 0)
})

test("checks environment references and literal secrets", () => {
  const names = new Set<string>()
  const report = checkServer(
    "a",
    { type: "local", command: ["npx"], environment: { GOOD: "{env:EXAMPLE_TOKEN}", MISSING: "{env:NOT_SET}", API_TOKEN: "plain", MODE: "debug" } },
    names,
    checks(),
  )
  assert.deepEqual(report.errors, ["Environment variable MISSING: environment variable NOT_SET is not set"])
  assert.deepEqual(report.warnings, ["Environment variable API_TOKEN looks like a secret written into the file; {env:VAR} keeps it out"])
  const header = checkServer("b", { type: "remote", url: "https://example.com", headers: { "X-Id": "abcdefghijklmnopqrstuvwxyz123456" } }, names, checks())
  assert.equal(header.warnings.length, 1)
})

test("resolves environment references only for the test", () => {
  const server = { type: "local" as const, command: ["npx"], environment: { A: "{env:EXAMPLE_TOKEN}", B: "x-{env:NONE}" } }
  assert.deepEqual(resolveEnv(server, { EXAMPLE_TOKEN: "example-value" }).environment, { A: "example-value", B: "x-" })
  assert.deepEqual(server.environment, { A: "{env:EXAMPLE_TOKEN}", B: "x-{env:NONE}" })
})

test("adds servers as V2 next to V1 entries", () => {
  const data: Record<string, unknown> = mixed()
  addServer(data, "fresh", { type: "local", command: ["npx", "fresh"] })
  assert.deepEqual((data.mcp as Record<string, unknown>).servers, {
    modern: { type: "remote", url: "https://example.com/mcp" },
    fresh: { type: "local", command: ["npx", "fresh"] },
  })
  assert.deepEqual((data.mcp as Record<string, unknown>).legacy, { type: "local", command: ["npx", "legacy"], enabled: true })

  const empty: Record<string, unknown> = {}
  addServer(empty, "first", { type: "remote", url: "https://example.com" })
  assert.deepEqual(empty, { mcp: { servers: { first: { type: "remote", url: "https://example.com" } } } })
})

test("refuses duplicates and a V1 server named servers", () => {
  assert.throws(() => addServer(mixed(), "legacy", { type: "local", command: ["x"] }), ConfigWriteError)
  const odd = { mcp: { servers: { type: "local", command: ["x"] } } }
  assert.throws(() => addServer(odd, "new", { type: "local", command: ["x"] }), ConfigWriteError)
})
