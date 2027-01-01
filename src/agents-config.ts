// Agent models in V2 opencode.json: `agents.<agent>.model`. The small model is the `title` agent's model.

import { getPath, setPath, type Json } from "./safe-write.ts"

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value)

/** Model values as "provider/model#variant". Decoded configs hold them as { providerID, model, variant }. */
export function modelString(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined
  if (isObject(value) && "providerID" in value && "model" in value)
    return `${value.providerID}/${value.model}${value.variant ? `#${value.variant}` : ""}`
  return String(value)
}

export const agentModel = (data: unknown, agent: string) => modelString(getPath(data, ["agents", agent, "model"]))

export const setAgentModel = (data: Json, agent: string, model: string | undefined) => setPath(data, ["agents", agent, "model"], model)
