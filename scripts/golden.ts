// Runs each fixture in fixtures/v1 through OpenCode's own config normalizer and writes the V2 result to fixtures/v2.
// The tests compare this plugin's helpers against these files, and fixtures/opencode.json records the OpenCode commit and
// file hashes they came from so a test can flag when OpenCode's conversion changes.
//
// OpenCode is not a library, so its source is loaded from a checkout (default ../opencode, or OPENCODE_SOURCE). Its
// workspace imports are mapped to that checkout's source folders and everything else resolves from this repo's
// node_modules, so the checkout needs no install.
//
//   bun scripts/golden.ts

import { plugin } from "bun"
import { execFileSync } from "node:child_process"
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { hashSources, SOURCES } from "./opencode-sources.ts"

const root = path.resolve(import.meta.dir, "..")
const source = path.resolve(process.env.OPENCODE_SOURCE ?? path.join(root, "..", "opencode"))
const packages = path.join(source, "packages")

plugin({
  name: "opencode-source",
  setup(build) {
    build.onResolve({ filter: /^@opencode\/(schema|util)(\/.*)?$/ }, (args) => {
      const [, name, rest] = /^@opencode\/(schema|util)(?:\/(.*))?$/.exec(args.path)!
      return { path: path.join(packages, name, "src", `${rest ?? "index"}.ts`) }
    })
    // Bare imports from OpenCode's files would look for its node_modules; use this repo's instead.
    build.onResolve({ filter: /^[^./@][^:]*$|^@(?!opencode\/)[^:]*$/ }, (args) => {
      if (!args.importer.startsWith(packages)) return undefined
      return { path: Bun.resolveSync(args.path, root) }
    })
  },
})

const { normalize } = await import(path.join(packages, "core", "src", "config", "normalize.ts"))

const input = path.join(root, "fixtures", "v1")
const output = path.join(root, "fixtures", "v2")
mkdirSync(output, { recursive: true })
for (const name of readdirSync(input).filter((file) => file.endsWith(".json")).sort()) {
  const result = normalize(JSON.parse(readFileSync(path.join(input, name), "utf8")))
  writeFileSync(path.join(output, name), `${JSON.stringify(result, null, 2)}\n`)
  console.log(`${name}: ${result.type}, ${result.diagnostics.length} diagnostics`)
}

const commit = execFileSync("git", ["-C", source, "rev-parse", "HEAD"], { encoding: "utf8" }).trim()
writeFileSync(
  path.join(root, "fixtures", "opencode.json"),
  `${JSON.stringify({ commit, files: hashSources(packages) }, null, 2)}\n`,
)
console.log(`Recorded ${SOURCES.length} OpenCode files at ${commit.slice(0, 12)}`)
