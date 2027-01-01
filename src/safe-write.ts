// Edits a JSON config file that OpenCode also reads and writes. OpenCode saves under a lock plugins cannot take, so
// each save keeps a backup, replaces the file atomically, and detects a concurrent write after the fact:
//
//   read -> apply -> write temp -> back up -> replace -> validate
//
// Validation confirms the file holds what was written and that the backup matches what was read. A mismatched backup
// means another writer changed the file between the read and the backup; the backup holds their version, so it is
// restored and the change is applied again on top of it.

import { chmod, copyFile, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import path from "node:path"

export type Json = { [key: string]: unknown }

export type WriteOptions = {
  /** Backups to keep beside the file. Default 10. */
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

// Config files can hold secrets; OpenCode writes cli.json as 0600. Keep the file's mode, and use 0600 for new files.
const modeOf = (file: string) =>
  stat(file).then(
    (info) => info.mode & 0o777,
    () => 0o600,
  )

async function writeTemp(file: string, text: string) {
  const temp = `${file}.tmp-${process.pid}-${Date.now()}`
  const mode = await modeOf(file)
  await writeFile(temp, text, { mode })
  // writeFile's mode is reduced by the umask; set it exactly.
  await chmod(temp, mode)
  return temp
}

async function replaceWith(file: string, text: string) {
  await rename(await writeTemp(file, text), file)
}

async function prune(file: string, keep: number) {
  const dir = path.dirname(file)
  const prefix = `${path.basename(file)}.bak.`
  const backups = (await readdir(dir)).filter((name) => name.startsWith(prefix)).sort()
  await Promise.all(backups.slice(0, Math.max(0, backups.length - keep)).map((name) => rm(path.join(dir, name))))
}

/**
 * Writes `text` in place of `original`. Returns the backup path (undefined when there was no file), or "changed" when
 * the backup shows the file was not `original`; the other writer's version is put back.
 */
async function commit(file: string, original: string | undefined, text: string, options: WriteOptions, attempt: number) {
  const temp = await writeTemp(file, text)
  try {
    parse(await readFile(temp, "utf8"), temp)
  } catch (error) {
    await rm(temp, { force: true })
    throw error
  }

  await options.beforeBackup?.(attempt)

  // Back up whatever is there now, then replace immediately so nothing runs between them.
  let backup: string | undefined = `${file}.bak.${stamp()}`
  await copyFile(file, backup).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error
    backup = undefined
  })
  await rename(temp, file)

  // Validate what was written.
  const written = await read(file)
  if (written !== text)
    throw new ConfigWriteError(
      `${path.basename(file)} does not match what was saved${backup ? `; the previous version is in ${backup}` : ""}`,
    )

  // Conflict check: the backup must match what the change was based on.
  const previous = backup ? await readFile(backup, "utf8") : undefined
  if (previous !== original) {
    if (previous === undefined) await rm(file, { force: true })
    else await replaceWith(file, previous)
    if (backup) await rm(backup, { force: true })
    return "changed" as const
  }

  await prune(file, options.backups ?? 10)
  return backup
}

/**
 * Applies `mutate` to the parsed file and saves it. Returns the backup path, or undefined when the file did not exist
 * before.
 *
 * With `base`, the first attempt applies `mutate` to that earlier read instead of reading again, so a dialog can save
 * what it loaded. Whenever the file turns out to differ from what the change was based on, the other writer's version
 * is put back and `mutate` runs again on top of it.
 */
export async function updateJsonFile(
  file: string,
  mutate: (data: Json) => void,
  options: WriteOptions & { base?: { text: string | undefined; data: Json } } = {},
): Promise<{ backup?: string; text: string; data: Json }> {
  const { attempts = 3, base } = options
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const original = attempt === 1 && base ? base.text : await read(file)
    const data = attempt === 1 && base ? structuredClone(base.data) : parse(original, file)
    mutate(data)
    const text = serialize(data)
    const backup = await commit(file, original, text, options, attempt)
    if (backup !== "changed") return { backup, text, data }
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

export type Backup = { path: string; name: string; date?: Date; size: number }

/** Backups this module made for `file`, newest first. */
export async function listBackups(file: string): Promise<Backup[]> {
  const dir = path.dirname(file)
  const prefix = `${path.basename(file)}.bak.`
  const names = (await readdir(dir).catch(() => [] as string[])).filter((name) => name.startsWith(prefix)).sort().reverse()
  const result = await Promise.all(
    names.map(async (name) => {
      const full = path.join(dir, name)
      const info = await stat(full).catch(() => undefined)
      if (!info?.isFile()) return undefined
      // The stamp is an ISO time with ":" and "." replaced: 2026-12-31T10-15-00-123Z
      const match = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/.exec(name.slice(prefix.length))
      const date = match ? new Date(`${match[1]}T${match[2]}:${match[3]}:${match[4]}.${match[5]}Z`) : undefined
      return { path: full, name, date, size: info.size }
    }),
  )
  return result.filter((item): item is Backup => item !== undefined)
}

/**
 * Replaces `file` with a backup's contents through `updateJsonFile`, so the current version is backed up first and
 * the restore can itself be undone. The backup must hold a JSON object.
 */
export async function restoreBackup(file: string, backup: string, options: WriteOptions = {}) {
  const restored = parse(await readFile(backup, "utf8"), backup)
  return updateJsonFile(
    file,
    (data) => {
      for (const key of Object.keys(data)) delete data[key]
      Object.assign(data, restored)
    },
    options,
  )
}
