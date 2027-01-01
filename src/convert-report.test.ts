import assert from "node:assert/strict"
import test from "node:test"
import { explain } from "./convert-report.ts"
import { toV2 } from "./v1-to-v2.ts"

test("explains each kind of dropped entry", () => {
  const input = {
    mcp: {
      files: { type: "local", command: ["npx", "files"], env: { MODE: "debug" }, extra: 1 },
      toggle: { enabled: false },
      bad: "x",
      dup: { type: "remote", url: "https://example.com/a" },
      servers: { dup: { type: "remote", url: "https://example.com/b" } },
    },
    experimental: { batch_tool: true },
    compaction: { tail_turns: 2 },
    provider: {
      a: { whitelist: ["m"], models: { m: { attachment: true, status: "beta" } } },
      b: { name: "B" },
    },
    providers: { b: { name: "B2" } },
    agent: { build: { name: "Build" }, dup: { model: "a/m" } },
    agents: { dup: { model: "a/n" } },
    command: { broken: { description: "no template" } },
  }
  const { dropped } = toV2(input)
  const reasons = Object.fromEntries(dropped.map((path) => [path, explain(path, input)]))
  assert.deepEqual(reasons, {
    "mcp.files.env": "env is not an OpenCode MCP key; OpenCode reads environment",
    "mcp.files.extra": "extra is not an OpenCode MCP setting",
    "mcp.toggle": "only turns a server on or off; V2 keeps that per server",
    "mcp.bad": "not a local or remote server",
    "mcp.dup": "mcp.servers has a server with the same name, which replaces it",
    "experimental.batch_tool": "experimental.batch_tool was removed from OpenCode",
    "compaction.tail_turns": "compaction.tail_turns has no V2 setting",
    "provider.a.whitelist": "whitelist has no V2 provider setting",
    "provider.a.models.m.attachment": "attachment has no V2 model setting",
    "provider.a.models.m.status": 'only status "deprecated" carries over, as disabled',
    "provider.b": "providers has an entry with the same name, which replaces it",
    "agent.build.name": "agents are named by their key; name is not a V2 setting",
    "agent.dup": "agents has an entry with the same name, which replaces it",
    "command.broken": "has no template",
  })
})
