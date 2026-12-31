// Edits a JSON config file that OpenCode also reads and writes. OpenCode saves under a lock plugins cannot take, so
// each save keeps a backup, replaces the file atomically, and detects a concurrent write after the fact:
//
//   read -> apply -> write temp -> back up -> replace -> validate
//
// Validation confirms the file holds what was written and that the backup matches what was read. A mismatched backup
// means another writer changed the file between the read and the backup; the backup holds their version, so it is
// restored and the change is applied again on top of it.

import { copyFile, readdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"

export type Json = { [key: string]: unknown }

export type WriteOptions = {
  /** Backups to keep beside the file. */
  backups?: number
  /** Attempts before giving up when concurrent writes keep happening. */
  attempts?: number
  /** Test hook that runs between the read and the backup. */
  beforeBackup?: (attempt: number) => Promise<void>
}

export class ConfigWriteError extends Error {}

const read = (file: string) =>
  readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined
    throw error
  })

/** Parses plain JSON only. Files with comments or trailing commas are refused rather than rewritten without them. */
export function parse(text: string | undefined, file: string): Json {
  if (text === undefined || text.trim() === "") return {}
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    throw new ConfigWriteError(`${path.basename(file)} is not plain JSON (comments are not supported), so it was not changed`)
  }
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new ConfigWriteError(`${path.basename(file)} does not contain a JSON object`)
  return value as Json
}

const serialize = (data: Json) => `${JSON.stringify(data, null, 2)}\n`

// Sortable and unique enough for one writer: 2026-12-31T10-15-00-123Z
const stamp = () => new Date().toISOString().replace(/[:.]/g, "-")

async function replaceWith(file: string, text: string) {
  const temp = `${file}.tmp-${process.pid}-${Date.now()}`
  await writeFile(temp, text)
  await rename(temp, file)
}

async function prune(file: string, keep: number) {
  const dir = path.dirname(file)
  const prefix = `${path.basename(file)}.bak.`
  const backups = (await readdir(dir)).filter((name) => name.startsWith(prefix)).sort()
  await Promise.all(backups.slice(0, Math.max(0, backups.length - keep)).map((name) => rm(path.join(dir, name))))
}

/**
 * Applies `mutate` to the parsed file and saves it. Returns the backup path, or undefined when the file did not exist
 * before.
 */
export async function updateJsonFile(
  file: string,
  mutate: (data: Json) => void,
  options: WriteOptions = {},
): Promise<{ backup?: string }> {
  const { backups = 5, attempts = 3, beforeBackup } = options
  for (let attempt = 1; attempt <= attempts; attempt++) {
    // Read and apply.
    const original = await read(file)
    const data = parse(original, file)
    mutate(data)
    const next = serialize(data)

    // Write temp and confirm it parses.
    const temp = `${file}.tmp-${process.pid}-${Date.now()}`
    await writeFile(temp, next)
    try {
      parse(await readFile(temp, "utf8"), temp)
    } catch (error) {
      await rm(temp, { force: true })
      throw error
    }

    await beforeBackup?.(attempt)

    // Back up, then replace immediately so nothing runs between them.
    const backup = original === undefined ? undefined : `${file}.bak.${stamp()}`
    if (backup) await copyFile(file, backup)
    await rename(temp, file)

    // Validate what was written.
    const written = await read(file)
    if (written !== next)
      throw new ConfigWriteError(
        `${path.basename(file)} does not match what was saved${backup ? `; the previous version is in ${backup}` : ""}`,
      )

    // Conflict check: the backup must match what was read.
    if (backup && (await readFile(backup, "utf8")) !== original) {
      await replaceWith(file, await readFile(backup, "utf8"))
      continue
    }

    await prune(file, backups)
    return { backup }
  }
  throw new ConfigWriteError(`${path.basename(file)} kept changing while saving; try again`)
}

/** Sets a nested value, or removes it when `value` is undefined, dropping parent objects left empty. */
export function setPath(data: Json, keys: readonly string[], value: unknown) {
  const parents: Json[] = [data]
  for (const key of keys.slice(0, -1)) {
    const current = parents.at(-1)!
    const child = current[key]
    if (typeof child !== "object" || child === null || Array.isArray(child)) {
      if (value === undefined) return
      current[key] = {}
    }
    parents.push(current[key] as Json)
  }
  const last = keys.at(-1)!
  if (value !== undefined) {
    parents.at(-1)![last] = value
    return
  }
  delete parents.at(-1)![last]
  for (let i = parents.length - 1; i > 0; i--) {
    if (Object.keys(parents[i]).length) break
    delete parents[i - 1][keys[i - 1]]
  }
}

export function getPath(data: unknown, keys: readonly string[]): unknown {
  let current = data
  for (const key of keys) {
    if (typeof current !== "object" || current === null) return undefined
    current = (current as Json)[key]
  }
  return current
}
