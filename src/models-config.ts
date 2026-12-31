// Model visibility in opencode.json.
//
// V2 hides a model with `providers.<provider>.models.<model>.disabled: true`. V1 files used `provider.<provider>.blacklist`,
// which V2 ignores. This module reads both and always writes V2.
//
// V2 merges the two keys per provider: a provider under `providers` replaces the same provider under `provider`
// entirely. So before writing a provider under `providers`, its V1 entry is converted and removed. V1 entries with
// settings other than `blacklist` are not converted here, because their other fields use the V1 format.

import { ConfigWriteError, getPath, setPath, type Json } from "./safe-write.ts"

export type Visibility = "enabled" | "disabled" | "blacklisted"

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value)

const legacy = (data: Json, provider: string) => {
  const entry = getPath(data, ["provider", provider])
  return isObject(entry) ? entry : undefined
}

/** A V1 entry that only holds a blacklist can be converted without touching other V1 settings. */
const convertible = (entry: Json) => Object.keys(entry).every((key) => key === "blacklist")

/** Every model the file marks as hidden, keyed `provider/model`. V2 `disabled` wins over a V1 blacklist. */
export function hiddenModels(data: Json): Map<string, Visibility> {
  const result = new Map<string, Visibility>()
  const v1 = getPath(data, ["provider"])
  if (isObject(v1))
    for (const [provider, entry] of Object.entries(v1)) {
      const list = isObject(entry) ? entry.blacklist : undefined
      if (Array.isArray(list))
        for (const model of list) if (typeof model === "string") result.set(`${provider}/${model}`, "blacklisted")
    }
  const v2 = getPath(data, ["providers"])
  if (isObject(v2))
    for (const [provider, entry] of Object.entries(v2)) {
      const models = isObject(entry) ? entry.models : undefined
      if (!isObject(models)) continue
      for (const [model, settings] of Object.entries(models)) {
        const key = `${provider}/${model}`
        if (isObject(settings) && settings.disabled === true) result.set(key, "disabled")
        // A V2 entry without `disabled` makes the model visible in V2, whatever V1 said.
        else if (result.get(key) === "blacklisted") result.delete(key)
      }
    }
  return result
}

/** Moves a blacklist-only V1 provider entry into V2 `disabled` entries. Returns false when it cannot be converted. */
function convertProvider(data: Json, provider: string): boolean {
  const entry = legacy(data, provider)
  if (!entry) return true
  if (!convertible(entry)) return false
  const list = Array.isArray(entry.blacklist) ? entry.blacklist : []
  for (const model of list) {
    if (typeof model !== "string") continue
    // An existing V2 setting for the model takes precedence.
    if (getPath(data, ["providers", provider, "models", model, "disabled"]) === undefined)
      setPath(data, ["providers", provider, "models", model, "disabled"], true)
  }
  setPath(data, ["provider", provider], undefined)
  return true
}

/** Shows or hides one model, writing V2 and converting that provider's V1 blacklist first. */
export function setModelDisabled(data: Json, provider: string, model: string, disabled: boolean) {
  if (!convertProvider(data, provider))
    throw new ConfigWriteError(
      `${provider} is configured in the V1 format with settings other than a blacklist; move it to "providers" first`,
    )
  setPath(data, ["providers", provider, "models", model, "disabled"], disabled ? true : undefined)
}

/** Converts every blacklist-only V1 provider entry. Entries with other V1 settings are reported and left alone. */
export function migrateBlacklists(data: Json): { converted: string[]; skipped: string[] } {
  const converted: string[] = []
  const skipped: string[] = []
  const v1 = getPath(data, ["provider"])
  if (!isObject(v1)) return { converted, skipped }
  for (const [provider, entry] of Object.entries(v1)) {
    if (!isObject(entry) || !Array.isArray(entry.blacklist)) continue
    if (convertProvider(data, provider)) converted.push(provider)
    else skipped.push(provider)
  }
  return { converted, skipped }
}
