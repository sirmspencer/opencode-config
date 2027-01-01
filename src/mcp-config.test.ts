import assert from "node:assert/strict"
import test from "node:test"
import {
  addServer,
  checkServer,
  parsePairs,
  parseInput,
  parseSnippet,
  removeServer,
  resolveEnv,
  serverNames,
  setServerValue,
  splitCommand,
  suggestName,
  type Checks,
} from "./mcp-config.ts"
import { ConfigWriteError, getPath } from "./safe-write.ts"

const checks = (overrides: Partial<Checks> = {}): Checks => ({
  which: (command) => ["npx", "uvx", "node"].includes(command),
  exists: (file) => file === "/usr/local/bin/server" || file === "/srv",
  env: { EXAMPLE_TOKEN: "example-value" },
  ...overrides,
})

const v2 = () => ({
  model: "a/m",
  mcp: {
    timeout: { startup: 5000 },
    servers: { modern: { type: "remote", url: "https://example.com/mcp" }, other: { type: "local", command: ["npx", "other"] } },
  },
})

test("reads server names from mcp.servers", () => {
  assert.deepEqual([...serverNames(v2())].sort(), ["modern", "other"])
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

test("checks names", () => {
  const names = serverNames(v2())
  const local = { type: "local" as const, command: ["npx", "x"] }
  assert.deepEqual(checkServer("modern", local, names, checks()).errors, ["A server named modern already exists"])
  assert.deepEqual(checkServer("bad name", local, names, checks()).errors.length, 1)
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

test("adds, edits and removes servers", () => {
  const data: Record<string, unknown> = v2()
  addServer(data, "fresh", { type: "local", command: ["npx", "fresh"] })
  assert.deepEqual(getPath(data, ["mcp", "servers", "fresh"]), { type: "local", command: ["npx", "fresh"] })
  setServerValue(data, "fresh", "local", ["timeout", "startup"], 5000)
  assert.deepEqual(getPath(data, ["mcp", "servers", "fresh", "timeout"]), { startup: 5000 })
  assert.throws(() => setServerValue(data, "fresh", "remote", ["url"], "https://example.com"), ConfigWriteError)
  assert.throws(() => setServerValue(data, "gone", "local", ["cwd"], "/srv"), ConfigWriteError)
  removeServer(data, "fresh")
  assert.deepEqual([...serverNames(data)].sort(), ["modern", "other"])

  const empty: Record<string, unknown> = {}
  addServer(empty, "first", { type: "remote", url: "https://example.com" })
  assert.deepEqual(empty, { mcp: { servers: { first: { type: "remote", url: "https://example.com" } } } })
})

test("refuses duplicates", () => {
  assert.throws(() => addServer(v2(), "modern", { type: "local", command: ["x"] }), ConfigWriteError)
})

test("keeps V2-only keys from an OpenCode snippet and converts V1 OAuth names", () => {
  const { servers } = parseSnippet(
    JSON.stringify({
      mcp: {
        servers: {
          remote: {
            type: "remote",
            url: "https://example.com/mcp",
            pool: false,
            identity: "work",
            oauth: { clientId: "example-id", auth_server_metadata_url: "https://example.com/.well-known" },
            timeout: 2000,
            disabled: true,
          },
        },
      },
    }),
  )
  assert.deepEqual(servers, [
    {
      name: "remote",
      ignored: [],
      server: {
        type: "remote",
        url: "https://example.com/mcp",
        oauth: { client_id: "example-id", auth_server_metadata_url: "https://example.com/.well-known" },
        timeout: { startup: 2000, catalog: 2000, execution: 2000 },
        disabled: true,
        pool: false,
        identity: "work",
      },
    },
  ])
})

test("reads a package name, command, URL or snippet from one input", () => {
  const which = (command: string) => command === "docker"
  const commands = (text: string) => parseInput(text, which).candidates.map((item) => (item.server.type === "local" ? item.server.command.join(" ") : item.server.url))
  assert.deepEqual(commands("@modelcontextprotocol/server-everything"), ["npx -y @modelcontextprotocol/server-everything"])
  assert.deepEqual(commands("mcp-server-fetch"), ["npx -y mcp-server-fetch", "uvx mcp-server-fetch"])
  assert.deepEqual(commands("docker"), ["docker", "npx -y docker", "uvx docker"])
  assert.deepEqual(commands("uvx mcp-server-fetch --flag"), ["uvx mcp-server-fetch --flag"])
  assert.deepEqual(commands("https://example.com/mcp"), ["https://example.com/mcp"])
  assert.deepEqual(commands('{"command": "npx", "args": ["x"]}'), ["npx x"])
  assert.ok(parseInput("  ", which).error)
})

test("suggests a name from the package or host", () => {
  assert.equal(suggestName({ type: "local", command: ["npx", "-y", "@modelcontextprotocol/server-everything"] }), "everything")
  assert.equal(suggestName({ type: "local", command: ["uvx", "mcp-server-fetch"] }), "fetch")
  assert.equal(suggestName({ type: "local", command: ["npx", "-y", "@example/files-mcp@1.2.0"] }), "files")
  assert.equal(suggestName({ type: "remote", url: "https://mcp.example.com/sse" }), "example")
})
