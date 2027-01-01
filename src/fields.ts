// Plain settings in V2 opencode.json, each at one path.

import { getPath, setPath, type Json } from "./safe-write.ts"

export type Setting = { keys: string[] }

export const readSetting = (data: unknown, setting: Setting) => getPath(data, setting.keys)

export const writeSetting = (data: Json, setting: Setting, value: unknown) => setPath(data, setting.keys, value)

export const SETTINGS = {
  share: { keys: ["share"] },
  update: { keys: ["update"] },
  snapshots: { keys: ["snapshots"] },
  automations: { keys: ["automations"] },
  shell: { keys: ["shell"] },
  lsp: { keys: ["lsp"] },
  compactionAuto: { keys: ["compaction", "auto"] },
  compactionBackground: { keys: ["compaction", "background"] },
  compactionBuffer: { keys: ["compaction", "buffer"] },
  compactionKeep: { keys: ["compaction", "keep", "tokens"] },
  instructions: { keys: ["instructions"] },
  skills: { keys: ["skills"] },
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
