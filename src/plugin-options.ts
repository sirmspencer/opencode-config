// Plugin options in cli.json, and the registry plugins use to describe them.
//
// A plugin's options are the `options` of its `plugins` entry in cli.json; OpenCode restarts the plugin when they
// change. Plugins cannot write them, so a plugin that wants a settings form describes its options in a registry shared
// through a global symbol, and this plugin edits the file:
//
//   const registry = ((globalThis as any)[Symbol.for("opencode-config.plugins")] ??= new Map())
//   registry.set(import.meta.url, { version: 1, title: "My plugin", options: [...] })
//   return () => registry.delete(import.meta.url)
//
// The module URL ties a description to its cli.json entry: a local entry contains the file, and a package entry
// appears in the path as node_modules/<name>/.

import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { ConfigWriteError, getPath, setPath, type Json } from "./safe-write.ts"

export const REGISTRY_KEY = Symbol.for("opencode-config.plugins")

/** `readonly` marks values shown but not edited, such as mixed arrays in options without a description. */
type Base = { key: string[]; label: string; description?: string; default?: unknown; readonly?: boolean }
export type ValueField =
  | (Base & { type: "number"; min?: number; max?: number })
  | (Base & { type: "boolean" | "string" | "list" })
  | (Base & { type: "choice"; options: { value: string; title?: string; description?: string }[] })
/**
 * Named entries that share fields, such as limits per model pattern. `keyType: "model"` adds entries from the model
 * list, with typed patterns still allowed; other key types fall back to typing the name.
 */
export type RecordField = Base & { type: "record"; keyLabel?: string; keyType?: "model"; fields: ValueField[] }
export type OptionField = ValueField | RecordField
export type Descriptor = { version: 1; title: string; description?: string; options: OptionField[] }

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value)

const VALUE_TYPES = ["number", "boolean", "string", "list", "choice"]
function validField(field: unknown, nested: boolean): field is OptionField {
  if (!isObject(field) || typeof field.label !== "string") return false
  if (!Array.isArray(field.key) || !field.key.length || !field.key.every((part) => typeof part === "string")) return false
  if (field.type === "record") return !nested && Array.isArray(field.fields) && field.fields.every((item) => validField(item, true))
  if (field.type === "choice") return Array.isArray(field.options) && field.options.every((item) => isObject(item) && typeof item.value === "string")
  return VALUE_TYPES.includes(field.type as string)
}

/** Descriptions in a registry, keyed by module URL. Entries this version does not understand are skipped. */
export function readRegistry(registry: unknown): Map<string, Descriptor> {
  const result = new Map<string, Descriptor>()
  if (!(registry instanceof Map)) return result
  for (const [url, value] of registry) {
    if (typeof url !== "string" || !isObject(value) || value.version !== 1 || typeof value.title !== "string") continue
    if (!Array.isArray(value.options) || !value.options.every((field) => validField(field, false))) continue
    result.set(url, value as Descriptor)
  }
  return result
}

export type Entry = { index: number; spec: string; options?: Json; local?: string; name: string }

/** "@scope/name@1.2" and "name@^1" without the version. */
export function packageName(spec: string) {
  const at = spec.indexOf("@", spec.startsWith("@") ? 1 : 0)
  return at === -1 ? spec : spec.slice(0, at)
}

/** Local specs follow OpenCode: file URLs, ./ and ../ paths relative to cli.json, ~ paths, and absolute paths. */
function localPath(spec: string, dir: string) {
  if (spec.startsWith("file://")) return fileURLToPath(spec)
  if (spec === "~" || spec.startsWith("~/")) return path.join(os.homedir(), spec.slice(1))
  if (spec.startsWith("./") || spec.startsWith("../") || path.isAbsolute(spec)) return path.resolve(dir, spec)
  return undefined
}

export function pluginEntries(data: unknown, dir: string): Entry[] {
  const list = getPath(data, ["plugins"])
  if (!Array.isArray(list)) return []
  return list.flatMap((item, index): Entry[] => {
    const spec = typeof item === "string" ? item : isObject(item) && typeof item.package === "string" ? item.package : undefined
    if (!spec) return []
    const options = isObject(item) && isObject(item.options) ? item.options : undefined
    const local = localPath(spec, dir)
    return [{ index, spec, options, local, name: local ? path.basename(local) : packageName(spec) }]
  })
}

/** The entry a module belongs to. `real` resolves symlinks; it defaults to returning the path unchanged. */
export function entryFor(entries: Entry[], moduleUrl: string, real: (file: string) => string = (file) => file) {
  let file: string
  try {
    const url = new URL(moduleUrl)
    // Reloads add a query string to the module URL.
    url.search = ""
    file = real(fileURLToPath(url))
  } catch {
    return undefined
  }
  return entries.find((entry) => {
    if (entry.local) {
      const root = real(entry.local)
      return file === root || file.startsWith(root + path.sep)
    }
    return file.includes(`${path.sep}node_modules${path.sep}${packageName(entry.spec).split("/").join(path.sep)}${path.sep}`)
  })
}

/**
 * Sets one option of a plugin entry, or removes it when `value` is undefined. The entry must still be at `index` with
 * the same spec, so an entry list read earlier cannot write to the wrong plugin. A string entry becomes an object, and
 * an object left without options becomes a string again.
 */
export function setPluginOption(data: Json, index: number, spec: string, key: string[], value: unknown, keep?: string[]) {
  const list = getPath(data, ["plugins"])
  const item = Array.isArray(list) ? list[index] : undefined
  const current = typeof item === "string" ? item : isObject(item) ? item.package : undefined
  if (current !== spec) throw new ConfigWriteError("The plugin list changed since it was opened; reopen it and try again")
  const options: Json = isObject(item) && isObject(item.options) ? structuredClone(item.options) : {}
  setPath(options, key, value)
  // Clearing removes empty parents; `keep` names one that should stay, such as a record entry being edited.
  if (keep && getPath(options, keep) === undefined) setPath(options, keep, {})
  const rest = isObject(item) ? Object.fromEntries(Object.entries(item).filter(([name]) => name !== "package" && name !== "options")) : {}
  ;(list as unknown[])[index] =
    Object.keys(options).length || Object.keys(rest).length ? { package: spec, ...rest, ...(Object.keys(options).length ? { options } : {}) } : spec
}

/** Fields for options without a description: every value already set, typed by its current value. */
export function inferFields(options: Json | undefined, prefix: string[] = []): ValueField[] {
  if (!options) return []
  return Object.entries(options).flatMap(([name, value]): ValueField[] => {
    const key = [...prefix, name]
    const label = key.join(".")
    if (isObject(value)) return inferFields(value, key)
    if (typeof value === "number") return [{ key, label, type: "number" }]
    if (typeof value === "boolean") return [{ key, label, type: "boolean" }]
    if (typeof value === "string") return [{ key, label, type: "string" }]
    if (Array.isArray(value) && value.every((item) => typeof item === "string")) return [{ key, label, type: "list" }]
    // Mixed arrays and null are shown but not edited.
    return [{ key, label, type: "string", readonly: true }]
  })
}

/** Parses typed input for a number field: blank clears, otherwise it must be a number within min and max. */
export function parseNumber(field: { min?: number; max?: number }, text: string): number | undefined | "invalid" {
  const trimmed = text.trim()
  if (!trimmed) return undefined
  const value = Number(trimmed)
  if (!Number.isFinite(value)) return "invalid"
  if (field.min !== undefined && value < field.min) return "invalid"
  if (field.max !== undefined && value > field.max) return "invalid"
  return value
}
