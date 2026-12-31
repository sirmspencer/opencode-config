// Plain settings in opencode.json, read from V1 or V2 and written as V2.
//
// Each setting has a V2 path and optional V1 paths with a conversion. The V2 value wins when both are present, as it
// does when OpenCode loads the file. Writing sets the V2 path and removes the V1 paths.

import { getPath, setPath, type Json } from "./safe-write.ts"

export type Legacy = { keys: string[]; read?: (value: unknown) => unknown }
export type Setting = {
  keys: string[]
  /** Filters the V2 value, for keys whose V1 form shares the same path. */
  accept?: (value: unknown) => boolean
  legacy?: Legacy[]
}

export function readSetting(data: unknown, setting: Setting): unknown {
  const value = getPath(data, setting.keys)
  if (value !== undefined && (setting.accept?.(value) ?? true)) return value
  for (const legacy of setting.legacy ?? []) {
    const old = getPath(data, legacy.keys)
    if (old === undefined) continue
    const converted = legacy.read ? legacy.read(old) : old
    if (converted !== undefined) return converted
  }
  return undefined
}

export function writeSetting(data: Json, setting: Setting, value: unknown) {
  for (const legacy of setting.legacy ?? []) setPath(data, legacy.keys, undefined)
  setPath(data, setting.keys, value)
}

const strings = (value: unknown) => (Array.isArray(value) ? value.filter((item) => typeof item === "string") : [])

/** V1 equivalents, from OpenCode's V1 migration. */
export const SETTINGS = {
  share: { keys: ["share"], legacy: [{ keys: ["autoshare"], read: (value) => (value === true ? "auto" : undefined) }] },
  update: {
    keys: ["update"],
    legacy: [
      {
        keys: ["autoupdate"],
        read: (value) => (value === false ? "disable" : value === "notify" ? "notify" : value === true ? "auto" : undefined),
      },
    ],
  },
  snapshots: { keys: ["snapshots"], legacy: [{ keys: ["snapshot"] }] },
  automations: { keys: ["automations"] },
  shell: { keys: ["shell"] },
  lsp: { keys: ["lsp"] },
  compactionAuto: { keys: ["compaction", "auto"] },
  compactionBackground: { keys: ["compaction", "background"] },
  compactionBuffer: { keys: ["compaction", "buffer"], legacy: [{ keys: ["compaction", "reserved"] }] },
  compactionKeep: { keys: ["compaction", "keep", "tokens"], legacy: [{ keys: ["compaction", "preserve_recent_tokens"] }] },
  instructions: { keys: ["instructions"] },
  skills: {
    keys: ["skills"],
    accept: Array.isArray,
    // V1 split skills into { paths, urls }; V2 is one list.
    legacy: [{ keys: ["skills"], read: (value) => (Array.isArray(value) ? undefined : [...strings(getPath(value, ["paths"])), ...strings(getPath(value, ["urls"]))]) }],
  },
} satisfies Record<string, Setting>

/** A non-negative whole number, or "invalid". Blank means unset. */
export function parseCount(text: string): number | undefined | "invalid" {
  const trimmed = text.trim()
  if (!trimmed) return undefined
  return /^\d+$/.test(trimmed) ? Number(trimmed) : "invalid"
}

/** A share of the context window from "1%" to "99%", or a token count. Blank means unset. */
export function parseBuffer(text: string): string | number | undefined | "invalid" {
  const trimmed = text.trim()
  if (!trimmed) return undefined
  if (/^([1-9]\d?(\.\d+)?)%$/.test(trimmed)) return trimmed
  return parseCount(trimmed)
}
