// The OpenCode files the golden fixtures depend on, relative to its packages folder, and their hashes.

import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import path from "node:path"

export const SOURCES = [
  "core/src/config/normalize.ts",
  "core/src/v1/config/agent.ts",
  "core/src/v1/config/command.ts",
  "core/src/v1/config/mcp.ts",
  "core/src/v1/config/migrate.ts",
  "core/src/v1/config/permission.ts",
  "core/src/v1/config/plugin.ts",
  "core/src/v1/config/provider-options.ts",
  "core/src/v1/config/provider.ts",
  "schema/src/config.ts",
  "schema/src/config/agent.ts",
  "schema/src/config/compaction.ts",
  "schema/src/config/mcp.ts",
  "schema/src/config/model.ts",
  "schema/src/config/provider.ts",
  "schema/src/mcp.ts",
  "schema/src/permission.ts",
]

export function hashSources(packages: string): Record<string, string> {
  return Object.fromEntries(
    SOURCES.map((file) => [file, createHash("sha256").update(readFileSync(path.join(packages, file))).digest("hex")]),
  )
}
