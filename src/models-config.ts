// Model visibility in V2 opencode.json: `providers.<provider>.models.<model>.disabled: true` hides a model.

import { getPath, setPath, type Json } from "./safe-write.ts"

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value)

/** Every model the file hides, as `provider/model`. */
export function hiddenModels(data: Json): Set<string> {
  const result = new Set<string>()
  const providers = data.providers
  if (!isObject(providers)) return result
  for (const [provider, entry] of Object.entries(providers)) {
    const models = isObject(entry) ? entry.models : undefined
    if (isObject(models))
      for (const [model, settings] of Object.entries(models))
        if (isObject(settings) && settings.disabled === true) result.add(`${provider}/${model}`)
  }
  return result
}

/** Shows or hides one model. */
export function setModelDisabled(data: Json, provider: string, model: string, disabled: boolean) {
  setPath(data, ["providers", provider, "models", model, "disabled"], disabled ? true : undefined)
}
