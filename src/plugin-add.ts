// Adding and removing plugin entries, and working out which config a plugin belongs in.
//
// OpenCode's rule (cli `plugin add`): a package with a server or GUI part is listed in opencode.json `plugins`, and the
// TUI loads its TUI part from that list. Only a TUI-only package is listed in cli.json. A server part is a `./server`
// export or the package root; a TUI part is a `./tui` export.
//
// OpenCode installs npm and Git packages itself when it loads the config, so adding one only writes the entry.

import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { packageName } from "./plugin-options.ts"
import { ConfigWriteError, getPath, type Json } from "./safe-write.ts"

export type Kind = "local" | "git" | "npm"
export type Target = "tui" | "server"
export type Parts = { server: boolean; tui: boolean; gui: boolean }

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value)

// An npm registry spec: name or @scope/name, with an optional version, range or tag.
const NPM = /^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*(@[\w.^~<>=*| -]+)?$/i
const GIT = /^(github:|gitlab:|bitbucket:|git\+|git:\/\/|git@)|^https?:\/\/.+\.git(#.*)?$|^[\w.-]+\/[\w.-]+(#.*)?$/

/** What kind of plugin spec `spec` is, or undefined when it is none of them. */
export function specKind(spec: string): Kind | undefined {
  if (/^(\.{1,2}\/|\/|~\/|file:\/\/)/.test(spec) || spec === "~") return "local"
  if (GIT.test(spec)) return "git"
  if (NPM.test(spec)) return "npm"
  return undefined
}

/** A local spec as a path OpenCode would load: file URLs, ~, and paths relative to `base`. */
export function localPath(spec: string, base: string) {
  if (spec.startsWith("file://")) return fileURLToPath(spec)
  if (spec === "~" || spec.startsWith("~/")) return path.join(os.homedir(), spec.slice(1))
  return path.resolve(base, spec)
}

/** Parts from package.json `exports` and `main`, as npm view or a local package.json reports them. */
export function partsFromManifest(manifest: { exports?: unknown; main?: unknown }): Parts {
  const { exports } = manifest
  if (typeof exports === "string") return { server: true, tui: false, gui: false }
  if (isObject(exports)) {
    const keys = Object.keys(exports)
    // Conditional exports ({ import, require }) describe the root.
    if (keys.length && keys.every((key) => !key.startsWith("."))) return { server: true, tui: false, gui: false }
    return { server: "." in exports || "./server" in exports, tui: "./tui" in exports, gui: "./gui-experimental" in exports }
  }
  return { server: typeof manifest.main === "string", tui: false, gui: false }
}

const SOURCE = /\.(js|mjs|cjs|ts|tsx|jsx)$/

/** Parts of a local plugin directory: its package.json exports, or files named server, index and tui. */
export function localParts(dir: string): Parts {
  const manifestFile = path.join(dir, "package.json")
  if (existsSync(manifestFile)) {
    try {
      const manifest = JSON.parse(readFileSync(manifestFile, "utf8"))
      if (isObject(manifest) && (manifest.exports !== undefined || manifest.main !== undefined)) return partsFromManifest(manifest)
    } catch {
      // A broken package.json falls back to the file names.
    }
  }
  const files = readdirSync(dir).filter((name) => SOURCE.test(name)).map((name) => name.replace(SOURCE, ""))
  return {
    server: files.includes("server") || files.includes("index"),
    tui: files.includes("tui"),
    gui: existsSync(path.join(dir, "plugin.toml")),
  }
}

export const targetOf = (parts: Parts): Target | undefined => (parts.server || parts.gui ? "server" : parts.tui ? "tui" : undefined)

/**
 * `exports` and `main` from `npm view <spec> name exports main --json`. npm prints an object when more than one field
 * exists and the bare value when only `name` does, which means neither. A range lists every matching version; the last
 * is the newest.
 */
export function parseNpmView(output: string): { exports?: unknown; main?: unknown } | undefined {
  let value: unknown
  try {
    value = JSON.parse(output || "{}")
  } catch {
    return undefined
  }
  if (Array.isArray(value)) value = value[value.length - 1]
  return isObject(value) ? { exports: value.exports, main: value.main } : { exports: undefined, main: undefined }
}

export type Inspection = { kind: Kind; parts?: Parts; target?: Target; errors: string[]; warnings: string[] }

/** Checks a local spec. `base` resolves relative paths. */
export function inspectLocal(spec: string, base: string): Inspection {
  const result: Inspection = { kind: "local", errors: [], warnings: [] }
  const dir = localPath(spec, base)
  if (!existsSync(dir)) {
    result.errors.push(`Not found: ${dir}`)
    return result
  }
  if (!statSync(dir).isDirectory()) {
    result.errors.push("OpenCode loads a local plugin from its directory; give the folder, not a file")
    return result
  }
  result.parts = localParts(dir)
  result.target = targetOf(result.parts)
  if (!result.target) result.errors.push("No plugin entry point found: no ./tui or ./server export, and no tui, server or index file")
  return result
}

const realPath = (file: string) => {
  try {
    return realpathSync(file)
  } catch {
    return path.resolve(file)
  }
}

/**
 * The entry for `spec` in a `plugins` list. `same` is true for the same spec or, for local plugins, the same folder
 * however it is written; otherwise the match is another version of the same npm package. `dir` is the config's folder,
 * which relative entries resolve from.
 */
export function findPlugin(data: Json, spec: string, dir: string): { index: number; spec: string; same: boolean } | undefined {
  const list = getPath(data, ["plugins"])
  if (!Array.isArray(list)) return undefined
  const specs = list.map((item) => (typeof item === "string" ? item : isObject(item) && typeof item.package === "string" ? item.package : undefined))
  const exact = specs.indexOf(spec)
  if (exact >= 0) return { index: exact, spec, same: true }
  const kind = specKind(spec)
  if (kind === "local") {
    const folder = realPath(localPath(spec, dir))
    const index = specs.findIndex((item) => item !== undefined && specKind(item) === "local" && realPath(localPath(item, dir)) === folder)
    return index >= 0 ? { index, spec: specs[index] as string, same: true } : undefined
  }
  if (kind !== "npm") return undefined
  const name = packageName(spec)
  const index = specs.findIndex((item) => item !== undefined && specKind(item) === "npm" && packageName(item) === name)
  return index >= 0 ? { index, spec: specs[index] as string, same: false } : undefined
}

export type PathStyle = "home" | "absolute" | "relative" | "url"

const styleOf = (spec: string): PathStyle =>
  spec.startsWith("file://") ? "url" : spec === "~" || spec.startsWith("~/") ? "home" : path.isAbsolute(spec) ? "absolute" : "relative"

/** How the local entries in a `plugins` list are written, by majority; undefined when there are none. */
export function pathStyle(data: Json): PathStyle | undefined {
  const list = getPath(data, ["plugins"])
  if (!Array.isArray(list)) return undefined
  const counts = new Map<PathStyle, number>()
  for (const item of list) {
    const spec = typeof item === "string" ? item : isObject(item) && typeof item.package === "string" ? item.package : undefined
    if (spec && specKind(spec) === "local") counts.set(styleOf(spec), (counts.get(styleOf(spec)) ?? 0) + 1)
  }
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0]
}

/**
 * A local spec rewritten in `style`, so a new entry matches the others. `dir` is the config's folder, which relative
 * entries resolve from. A home path is only used for folders under the home directory.
 */
export function inStyle(spec: string, style: PathStyle | undefined, dir: string): string {
  if (!style || specKind(spec) !== "local") return spec
  const full = localPath(spec, dir)
  const home = os.homedir()
  switch (style) {
    case "home":
      return full === home ? "~" : full.startsWith(home + path.sep) ? `~/${path.relative(home, full).split(path.sep).join("/")}` : full
    case "absolute":
      return full
    case "url":
      return pathToFileURL(full).href
    case "relative": {
      const relative = path.relative(dir, full).split(path.sep).join("/")
      return relative.startsWith("..") ? relative : `./${relative}`
    }
  }
}

/** Adds `spec` to `plugins`. Another version of the same npm package is replaced, keeping its options, as OpenCode does. */
export function addPlugin(data: Json, spec: string, dir: string) {
  const list = getPath(data, ["plugins"])
  if (list !== undefined && !Array.isArray(list)) throw new ConfigWriteError('"plugins" is not a list, so it was not changed')
  const plugins = (Array.isArray(list) ? list : []) as unknown[]
  const existing = findPlugin(data, spec, dir)
  if (existing?.same) throw new ConfigWriteError(`${spec} is already listed as ${existing.spec}`)
  if (existing) {
    const item = plugins[existing.index]
    plugins[existing.index] = isObject(item) ? { ...item, package: spec } : spec
  } else plugins.push(spec)
  data.plugins = plugins
}

/** Removes the entry at `index`, which must still be `spec`. */
export function removePlugin(data: Json, index: number, spec: string) {
  const list = getPath(data, ["plugins"])
  const item = Array.isArray(list) ? list[index] : undefined
  const current = typeof item === "string" ? item : isObject(item) ? item.package : undefined
  if (current !== spec) throw new ConfigWriteError("The plugin list changed since it was opened; reopen it and try again")
  ;(list as unknown[]).splice(index, 1)
  if (!(list as unknown[]).length) delete data.plugins
}
