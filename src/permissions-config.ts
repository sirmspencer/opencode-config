// Permission rules in V2 opencode.json: `permissions`, an ordered list of { action, resource, effect } where the last
// matching rule wins.

import { ConfigWriteError, type Json } from "./safe-write.ts"

export type Effect = "allow" | "ask" | "deny"
export type Rule = { action: string; resource: string; effect: Effect }

export const EFFECTS: Effect[] = ["allow", "ask", "deny"]

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value)
const isEffect = (value: unknown): value is Effect => typeof value === "string" && (EFFECTS as string[]).includes(value)
const isRule = (value: unknown): value is Rule =>
  isObject(value) && typeof value.action === "string" && typeof value.resource === "string" && isEffect(value.effect)

/** Every rule in the order OpenCode applies them. Entries that are not rules are skipped. */
export function readRules(data: Json): Rule[] {
  const list = data.permissions
  return Array.isArray(list) ? list.filter(isRule).map(({ action, resource, effect }) => ({ action, resource, effect })) : []
}

/** Replaces all rules. Refuses when `permissions` holds entries that rewriting would lose. */
export function writeRules(data: Json, rules: Rule[]) {
  const list = data.permissions
  if (list !== undefined && !Array.isArray(list)) throw new ConfigWriteError('"permissions" is not a list, so it was not changed')
  if (Array.isArray(list) && !list.every(isRule))
    throw new ConfigWriteError('"permissions" has entries that are not { action, resource, effect } rules, so it was not changed')
  if (rules.length) data.permissions = rules.map(({ action, resource, effect }) => ({ action, resource, effect }))
  else delete data.permissions
}
