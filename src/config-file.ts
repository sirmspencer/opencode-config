// The global opencode.json as the editors see it: always V2.
//
// `load` is the only read. It normalizes a V1 or mixed file with `toV2`, so nothing after it handles V1. `save` writes
// the loaded data with one edit applied, then verifies; if the file changed since it was loaded, the edit is applied
// again to the new version, normalized the same way, and written again. A V1 file becomes V2 on its first save.

import { readFileSync } from "node:fs"
import { parse, updateJsonFile, type Json, type WriteOptions } from "./safe-write.ts"
import { toV2 } from "./v1-to-v2.ts"

export type Loaded = {
  file: string
  /** The file as read; undefined when it does not exist. */
  text: string | undefined
  /** The file normalized to V2. */
  data: Json
  /** V1 keys that saving converts. Empty for a V2 file. */
  converted: string[]
  /** V1 entries OpenCode ignores, which saving removes. */
  dropped: string[]
  /** Top-level keys OpenCode ignores, which saving keeps as written. */
  ignored: string[]
}

const readText = (file: string) => {
  try {
    return readFileSync(file, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw error
  }
}

/** Reads and normalizes `file`. Throws ConfigWriteError when it is not a plain JSON object. */
export function load(file: string): Loaded {
  const text = readText(file)
  const { data, converted, dropped, ignored } = toV2(parse(text, file))
  return { file, text, data, converted, dropped, ignored }
}

/** Whether saving also converts the file from V1. */
export const converts = (loaded: Loaded) => loaded.converted.length > 0 || loaded.dropped.length > 0

/** Applies `edit` to the loaded data and writes it. Returns the backup path and the file as now saved. */
export async function save(loaded: Loaded, edit: (data: Json) => void, options?: WriteOptions) {
  const { backup, text, data } = await updateJsonFile(
    loaded.file,
    (data) => {
      // A no-op for the loaded data; a file changed by someone else may be V1 again.
      const normalized = toV2(data).data
      for (const key of Object.keys(data)) delete data[key]
      Object.assign(data, normalized)
      edit(data)
    },
    { ...options, base: loaded },
  )
  const next: Loaded = { file: loaded.file, text, data, converted: [], dropped: [], ignored: loaded.ignored }
  return { backup, loaded: next }
}
