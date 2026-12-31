// Agent models in opencode.json.
//
// V2 sets an agent's model with `agents.<agent>.model`, and the small model is the `title` agent's model. V1 files
// used `agent.<agent>.model` (plus `variant`), `mode.<agent>`, and `small_model`. This module reads both and always
// writes V2.
//
// V2 merges per agent: `mode.<agent>` replaces `agent.<agent>`, and `agents.<agent>` replaces both entirely. So before
// writing `agents.<agent>`, the V1 entries for that agent are converted and removed. V1 entries with settings other
// than a model are not converted here, because their other fields use the V1 format.

import { ConfigWriteError, getPath, setPath, type Json } from "./safe-write.ts"

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value)

/** Model values as "provider/model#variant". Decoded configs hold them as { providerID, model, variant }. */
export function modelString(value: unknown, variant?: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined
  if (isObject(value) && "providerID" in value && "model" in value)
    return `${value.providerID}/${value.model}${value.variant ? `#${value.variant}` : ""}`
  const text = String(value)
  return typeof variant === "string" && variant && !text.includes("#") ? `${text}#${variant}` : text
}

/** The model a file sets for an agent, following the same precedence V2 uses when it loads the file. */
export function agentModel(data: unknown, agent: string): string | undefined {
  const v2 = getPath(data, ["agents", agent])
  if (isObject(v2)) return modelString(v2.model)
  const mode = getPath(data, ["mode", agent])
  if (isObject(mode)) return modelString(mode.model, mode.variant)
  const v1 = getPath(data, ["agent", agent])
  const fromV1 = isObject(v1) ? modelString(v1.model, v1.variant) : undefined
  if (fromV1 || agent !== "title") return fromV1
  return modelString(getPath(data, ["small_model"]))
}

const LEGACY = ["agent", "mode"] as const
/** A V1 entry that only sets a model can be converted without touching other V1 settings. */
const convertible = (entry: Json) => Object.keys(entry).every((key) => key === "model" || key === "variant")

/** Sets or clears an agent's model, writing V2 and converting that agent's V1 entries first. */
export function setAgentModel(data: Json, agent: string, model: string | undefined) {
  const hasV2 = isObject(getPath(data, ["agents", agent]))
  for (const key of LEGACY) {
    const entry = getPath(data, [key, agent])
    if (!isObject(entry)) continue
    if (convertible(entry)) setPath(data, [key, agent], undefined)
    // With a V2 entry the V1 one is already ignored, so leaving it changes nothing.
    else if (!hasV2)
      throw new ConfigWriteError(
        `${agent} is configured under "${key}" in the V1 format with settings other than a model; move it to "agents" first`,
      )
  }
  if (agent === "title") setPath(data, ["small_model"], undefined)
  setPath(data, ["agents", agent, "model"], model)
}
