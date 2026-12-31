// Permission rules in opencode.json.
//
// V2 uses `permissions`, an ordered list of { action, resource, effect } where the last matching rule wins. V1 used
// `tools` (tool name to boolean) and `permission` (an effect, or action to an effect or to resource-to-effect pairs).
// OpenCode loads them as one list in the order tools, permission, permissions, renaming some V1 actions. This module
// reads that same list and always writes V2.

import { ConfigWriteError, getPath, type Json } from "./safe-write.ts"

export type Effect = "allow" | "ask" | "deny"
export type Rule = { action: string; resource: string; effect: Effect }

export const EFFECTS: Effect[] = ["allow", "ask", "deny"]

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value)
const isEffect = (value: unknown): value is Effect => typeof value === "string" && (EFFECTS as string[]).includes(value)

/** The media tools dropped their experimental prefix. */
function renamedTool(action: string) {
  if (action === "experimental_image_generate") return "generate_image"
  if (action === "experimental_video_generate") return "generate_video"
  return action
}

/** V1 action names as V2 names. */
export function normalizeAction(action: string) {
  if (action === "write" || action === "patch" || action === "apply_patch") return "edit"
  if (action === "task") return "subagent"
  if (action === "bash") return "shell"
  return renamedTool(action)
}

function v1Tools(value: unknown): Rule[] {
  if (!isObject(value)) return []
  return Object.entries(value).flatMap(([action, enabled]) =>
    typeof enabled === "boolean" ? [{ action: normalizeAction(action), resource: "*", effect: enabled ? "allow" : "deny" } as Rule] : [],
  )
}

function v1Permission(value: unknown): Rule[] {
  if (isEffect(value)) return [{ action: "*", resource: "*", effect: value }]
  if (!isObject(value)) return []
  return Object.entries(value).flatMap(([action, raw]): Rule[] => {
    if (isEffect(raw)) return [{ action: normalizeAction(action), resource: "*", effect: raw }]
    if (!isObject(raw)) return []
    return Object.entries(raw).flatMap(([resource, effect]) =>
      isEffect(effect) ? [{ action: normalizeAction(action), resource, effect }] : [],
    )
  })
}

function v2Rules(value: unknown): Rule[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((rule) =>
    isObject(rule) && typeof rule.action === "string" && typeof rule.resource === "string" && isEffect(rule.effect)
      ? [{ action: renamedTool(rule.action), resource: rule.resource, effect: rule.effect }]
      : [],
  )
}

/** Every rule in the order OpenCode applies them. */
export function readRules(data: unknown): Rule[] {
  return [...v1Tools(getPath(data, ["tools"])), ...v1Permission(getPath(data, ["permission"])), ...v2Rules(getPath(data, ["permissions"]))]
}

/** How many rules a write would convert from V1. */
export function legacyRuleCount(data: unknown): number {
  return v1Tools(getPath(data, ["tools"])).length + v1Permission(getPath(data, ["permission"])).length
}

/**
 * Replaces all rules with `rules` as V2, removing V1 `tools` and `permission`. `expected` is the list the edit was
 * based on; if the file no longer matches it, the write is refused rather than losing someone else's change.
 */
export function writeRules(data: Json, expected: Rule[], rules: Rule[]) {
  if (JSON.stringify(readRules(data)) !== JSON.stringify(expected))
    throw new ConfigWriteError("Permissions changed in the file since the list was opened; reopen it and try again")
  const permissions = getPath(data, ["permissions"])
  if (permissions !== undefined && !Array.isArray(permissions))
    throw new ConfigWriteError('"permissions" is not a list, so it was not changed')
  // Rewriting would drop entries this module cannot read.
  if (Array.isArray(permissions) && v2Rules(permissions).length !== permissions.length)
    throw new ConfigWriteError('"permissions" has entries that are not { action, resource, effect } rules, so it was not changed')
  delete data.tools
  delete data.permission
  if (rules.length) data.permissions = rules.map((rule) => ({ action: rule.action, resource: rule.resource, effect: rule.effect }))
  else delete data.permissions
}
