import { Plugin } from "@opencode/plugin/tui"
import { existsSync, readFileSync, realpathSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { createMemo, createSignal, For, Show } from "solid-js"
import { agentModel, setAgentModel } from "./agents-config.ts"
import { parseBuffer, parseCount, readSetting, SETTINGS, writeSetting } from "./fields.ts"
import {
  entryFor,
  inferFields,
  parseNumber,
  pluginEntries,
  readRegistry,
  REGISTRY_KEY,
  setPluginOption,
  type Descriptor,
  type Entry as PluginEntry,
  type OptionField,
  type RecordField,
  type ValueField,
} from "./plugin-options.ts"
import { EFFECTS, readRules, writeRules, type Rule } from "./permissions-config.ts"
import { hiddenModels, setModelDisabled } from "./models-config.ts"
import { converts, load, save as saveFile, type Loaded } from "./config-file.ts"
import { ConfigWriteError, getPath, listBackups, parse, restoreBackup, updateJsonFile, type Backup } from "./safe-write.ts"
import { toV2 } from "./v1-to-v2.ts"

type Kind = "model" | "agent" | "choice" | "toggle" | "text" | "count" | "buffer" | "list"
type Option = { value: string; title: string; description?: string }
/**
 * `agent` fields are agent models at `agents.<agent>.model`. Other fields are the value at `keys`.
 */
type Field = {
  id: string
  label: string
  keys: string[]
  kind: Kind
  agent?: string
  options?: Option[]
  /** Shown when editing, e.g. the default. */
  hint?: string
}
type Tab =
  | { id: string; label: string; kind: "fields"; fields: () => Field[] }
  | { id: string; label: string; kind: "models" | "permissions" | "plugins" | "restore" }
type FieldAction = { field: Field; reset: boolean }
/** `index` is the position in the full rule list; `rules` is the list the dialog showed. */
type RuleAction = { op: "edit" | "action" | "add" | "remove" | "effect" | "up" | "down"; index: number; rules: Rule[]; loaded: Loaded }
/** A model toggle that has to leave the dialog, to confirm converting the file first. */
type ModelAction = { model: string }
type RestoreAction = { restore: Backup }
type PluginAction = { plugin: { index: number; spec: string } }
type ConfigAction = FieldAction | RuleAction | RestoreAction | PluginAction | ModelAction
/** Where the effective value comes from. Only values from the global file, or unset ones, are editable here. */
type Source = { label: string; editable: boolean }
type Entry = { type?: string; path?: string; info?: unknown }

/** The global server config: OPENCODE_CONFIG_DIR, else $XDG_CONFIG_HOME/opencode, else ~/.config/opencode. */
function globalConfigFile() {
  const dir =
    process.env.OPENCODE_CONFIG_DIR ??
    path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "opencode")
  const json = path.join(dir, "opencode.json")
  const jsonc = path.join(dir, "opencode.jsonc")
  return !existsSync(json) && existsSync(jsonc) ? jsonc : json
}

// Entry paths are absolute but may reach the file through a symlink.
function samePath(a: string | undefined, b: string) {
  if (!a) return false
  const real = (value: string) => {
    try {
      return realpathSync(value)
    } catch {
      return path.resolve(value)
    }
  }
  return real(a) === real(b)
}

// Config files hold models as "provider/model#variant" strings; config.get returns them decoded as
// { providerID, model, variant }. Normalize to the string form for display and comparison.
function normalize(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined
  if (typeof value === "object" && "providerID" in value && "model" in value) {
    const ref = value as { providerID: string; model: string; variant?: string }
    return `${ref.providerID}/${ref.model}${ref.variant ? `#${ref.variant}` : ""}`
  }
  return String(value)
}

const readField = (info: unknown, field: Field) =>
  field.agent ? agentModel(info, field.agent) : readSetting(info, field)
const writeField = (data: Record<string, unknown>, field: Field, value: unknown) =>
  field.agent
    ? setAgentModel(data, field.agent, value === undefined ? undefined : String(value))
    : writeSetting(data, field, value)

/** Whether a value has the shape this editor writes. Others, like per-server `lsp` settings, are left to the file. */
function editable(field: Field, value: unknown) {
  if (value === undefined) return true
  switch (field.kind) {
    case "toggle":
      return typeof value === "boolean"
    case "list":
      return Array.isArray(value)
    case "count":
      return typeof value === "number"
    case "buffer":
      return typeof value === "number" || typeof value === "string"
    case "choice":
    case "text":
      return typeof value === "string"
    default:
      return true
  }
}

function display(field: Field, value: unknown) {
  if (value === undefined) return "not set"
  if (!editable(field, value)) return "custom (edit the file)"
  if (field.kind === "toggle") return value ? "on" : "off"
  if (field.kind === "list") {
    const count = (value as unknown[]).length
    return `${count} ${count === 1 ? "entry" : "entries"}`
  }
  return normalize(value) ?? "not set"
}

// Sentinel option value for clearing a setting from the select dialog.
const UNSET = "\u0000unset"
// Model picker row that takes a typed pattern instead of a listed model.
const PATTERN = "\u0000pattern"

export default Plugin.define({
  id: "opencode-config",
  setup(context) {
    const theme = context.theme
    const file = globalConfigFile()
    // Config layers in priority order, as the server resolved them. Refreshed on open and after each save.
    const [entries, setEntries] = createSignal<Entry[]>([])
    let menuOpen = false

    async function fetchEntries(): Promise<Entry[]> {
      const result = (await context.client.config.get({ location: context.location } as never)) as unknown
      const list = Array.isArray(result) ? result : ((result as { data?: unknown })?.data ?? [])
      return Array.isArray(list) ? (list as Entry[]) : []
    }

    async function refresh() {
      try {
        setEntries(await fetchEntries())
      } catch (error) {
        context.ui.toast.show({ message: `Could not read config: ${String(error)}`, variant: "error" })
      }
    }

    const globalEntry = (list: Entry[]) =>
      list.find((entry) => entry.type === "document" && samePath(entry.path, file))

    /**
     * Shows a saved value immediately, then waits for the server to reload the file. The server picks up the change
     * through a file watcher, so reading right after a save returns the previous value.
     */
    async function settle(field: Field, value: unknown) {
      const expected = normalize(value)
      const list = entries().map((entry) => ({ ...entry }))
      const target = globalEntry(list)
      if (target) {
        const info = structuredClone(target.info ?? {}) as Record<string, unknown>
        try {
          writeField(info, field, value)
        } catch {
          // The save already refused this; nothing to show.
        }
        target.info = info
      } else if (value !== undefined) {
        // No global layer yet; it is the lowest file layer, so it goes first.
        const info: Record<string, unknown> = {}
        writeField(info, field, value)
        list.unshift({ type: "document", path: file, info })
      }
      setEntries(list)

      for (let attempt = 0; attempt < 10; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 300))
        const fresh = await fetchEntries().catch(() => undefined)
        if (!fresh) continue
        if (normalize(readField(globalEntry(fresh)?.info, field)) === expected) {
          setEntries(fresh)
          return
        }
      }
    }

    const location = () => context.location ?? context.data.location.default()
    const primaryAgents = () =>
      (context.data.location.agent.list(location()) ?? []).filter((agent) => agent.mode !== "subagent" && !agent.hidden)

    const TABS: Tab[] = [
      {
        id: "general",
        label: "General",
        kind: "fields",
        fields: () => [
          { id: "model", label: "Model", keys: ["model"], kind: "model" },
          { id: "small_model", label: "Small model", keys: ["agents", "title", "model"], kind: "model", agent: "title" },
          { id: "default_agent", label: "Default agent", keys: ["default_agent"], kind: "agent" },
          ...primaryAgents().map((agent) => ({
            id: `agent.${agent.id}.model`,
            label: `${agent.name || agent.id} model`,
            keys: ["agents", agent.id, "model"],
            kind: "model" as const,
            agent: agent.id,
          })),
          {
            id: "share",
            label: "Share",
            keys: SETTINGS.share.keys,
           
            kind: "choice",
            options: [
              { value: "manual", title: "Manual", description: "Share when asked" },
              { value: "auto", title: "Auto", description: "Share every session" },
              { value: "disabled", title: "Disabled", description: "Never share" },
            ],
          },
          {
            id: "update",
            label: "Updates",
            keys: SETTINGS.update.keys,
           
            kind: "choice",
            options: [
              { value: "disable", title: "Disable", description: "Do not check for updates" },
              { value: "notify", title: "Notify", description: "Tell me when an update is available" },
              { value: "auto", title: "Auto", description: "Install updates automatically" },
            ],
          },
          { id: "snapshots", label: "Snapshots", keys: SETTINGS.snapshots.keys, kind: "toggle", hint: "Used for undo and revert" },
          { id: "automations", label: "Automations", keys: SETTINGS.automations.keys, kind: "toggle", hint: "Timers, schedules and MCP push events. Default: on" },
          { id: "shell", label: "Shell", keys: SETTINGS.shell.keys, kind: "text", hint: "Shell for the terminal and shell tool. Leave blank for the default." },
          { id: "lsp", label: "Language servers", keys: SETTINGS.lsp.keys, kind: "toggle", hint: "Built-in language servers" },
        ],
      },
      {
        id: "compaction",
        label: "Compaction",
        kind: "fields",
        fields: () => [
          { id: "compaction.auto", label: "Automatic", keys: SETTINGS.compactionAuto.keys, kind: "toggle", hint: "Compact when the context fills up" },
          {
            id: "compaction.background",
            label: "Background summary",
            keys: SETTINGS.compactionBackground.keys,
            kind: "toggle",
            hint: "Write the summary before it is needed; an unused summary still costs tokens. Default: on",
          },
          {
            id: "compaction.buffer",
            label: "Buffer",
            keys: SETTINGS.compactionBuffer.keys,
           
            kind: "buffer",
            hint: 'Room kept free before compacting: a share like "20%" (compact at 80% full) or a token count. Blank for the default.',
          },
          {
            id: "compaction.keep",
            label: "Keep recent tokens",
            keys: SETTINGS.compactionKeep.keys,
           
            kind: "count",
            hint: "Recent tokens kept verbatim after compacting. Blank for the default.",
          },
        ],
      },
      {
        id: "paths",
        label: "Paths",
        kind: "fields",
        fields: () => [
          { id: "instructions", label: "Instructions", keys: SETTINGS.instructions.keys, kind: "list", hint: "Paths or URLs with instructions" },
          { id: "skills", label: "Skills", keys: SETTINGS.skills.keys, kind: "list", hint: "Paths or URLs to discover skills from" },
        ],
      },
      { id: "permissions", label: "Permissions", kind: "permissions" },
      { id: "models", label: "Models", kind: "models" },
      { id: "plugins", label: "Plugins", kind: "plugins" },
      { id: "restore", label: "Restore", kind: "restore" },
    ]

    /** The effective value is the last layer that sets the key. */
    function resolve(field: Field): { value: unknown; source: Source } {
      const list = entries()
      for (let i = list.length - 1; i >= 0; i--) {
        const entry = list[i]
        if (entry.type !== "document") continue
        const value = readField(entry.info, field)
        if (value === undefined) continue
        if (samePath(entry.path, file)) return { value, source: { label: "global", editable: true } }
        const label = entry.path ? `overridden: ${path.relative(location().directory ?? "", entry.path) || entry.path}` : "managed"
        return { value, source: { label, editable: false } }
      }
      return { value: undefined, source: { label: "default", editable: true } }
    }

    async function save(field: Field, value: unknown): Promise<boolean> {
      const saved = await saveGlobal((data) => writeField(data, field, value))
      if (!saved) {
        await refresh()
        return false
      }
      if (!saved.converted)
        context.ui.toast.show({
          message: `${field.label} ${value === undefined ? "cleared" : "saved"}${saved.backup ? ` (backup ${path.basename(saved.backup)})` : ""}`,
          variant: "success",
        })
      // Not awaited: the dialog reopens with the new value while the server catches up.
      void settle(field, value)
      return true
    }

    // Remembered provider filter for the model picker. Empty means every provider.
    const [picker, updatePicker] = context.storage.store<{ providers: string[] }>("model-picker", {
      initial: { providers: [] },
    })

    const PAGE = 12

    /** The global file normalized to V2, or the reason it cannot be read. */
    function loadGlobal(): { loaded?: Loaded; error?: string } {
      try {
        return { loaded: load(file) }
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
    }

    const listed = (items: string[], limit = 8) =>
      items.length > limit ? `${items.slice(0, limit).join(", ")} and ${items.length - limit} more` : items.join(", ")

    /** Asks before the first save of a V1 file, which rewrites the whole file as V2. */
    function confirmConversion(loaded: Loaded) {
      const name = path.basename(file)
      const lines = [`Saving rewrites ${name} in the V2 format. What OpenCode applies does not change.`]
      if (loaded.converted.length) lines.push(`Converted: ${listed(loaded.converted)}.`)
      if (loaded.dropped.length) lines.push(`Removed, because OpenCode ignores them: ${listed(loaded.dropped)}.`)
      lines.push("A backup of the current file is kept.")
      return context.ui.dialog.confirm({ title: `Convert ${name} to V2`, message: lines.join("\n\n"), label: { confirm: "Convert and save" } })
    }

    /**
     * Applies `edit` to `base` (by default the file as it is now) and writes the whole file. Asks first when the save
     * converts a V1 file. Returns undefined, after a toast, when nothing was saved.
     */
    async function saveGlobal(edit: (data: Record<string, unknown>) => void, base?: Loaded) {
      if (!base) {
        const current = loadGlobal()
        if (!current.loaded) {
          context.ui.toast.show({ message: current.error ?? "Could not read the config", variant: "error" })
          return undefined
        }
        base = current.loaded
      }
      const converted = converts(base)
      if (converted && !(await confirmConversion(base))) return undefined
      try {
        const result = await saveFile(base, edit)
        if (converted)
          context.ui.toast.show({
            message: `Converted ${path.basename(file)} to V2${result.backup ? ` (backup ${path.basename(result.backup)})` : ""}`,
            variant: "success",
          })
        return { ...result, converted }
      } catch (error) {
        const message = error instanceof ConfigWriteError ? error.message : `Save failed: ${String(error)}`
        context.ui.toast.show({ message, variant: "error" })
        return undefined
      }
    }

    /** Models the global file hides. An unreadable file hides nothing; saving reports the problem instead. */
    const readHidden = () => {
      const { loaded } = loadGlobal()
      return loaded ? hiddenModels(loaded.data) : new Set<string>()
    }

    /** With `pattern`, the top row takes a typed pattern (seeded from the search) instead of clearing the setting. */
    function ModelPicker(props: {
      title: string
      current?: string
      pattern?: boolean
      onDone: (value: string | undefined, query: string) => void
    }) {
      const hidden = readHidden()
      // Hidden models drop out, except the current one so it stays visible.
      const models = () =>
        (context.data.location.model.list(location()) ?? []).filter((model) => {
          const key = `${model.providerID}/${model.id}`
          return key === props.current?.split("#")[0] || !hidden.has(key)
        })
      const providers = createMemo(() => [...new Set(models().map((model) => model.providerID))])
      // Saved providers that no longer exist are ignored; none left means all.
      const active = createMemo(() => {
        const chosen = picker.providers.filter((id) => providers().includes(id))
        return chosen.length ? chosen : providers()
      })
      const [query, setQuery] = createSignal("")
      const items = createMemo(() => {
        const needle = query().trim().toLowerCase()
        const listed = models()
          .filter((model) => active().includes(model.providerID))
          .map((model) => ({ value: `${model.providerID}/${model.id}`, name: model.name }))
          .filter((item) => !needle || `${item.value} ${item.name ?? ""}`.toLowerCase().includes(needle))
        const top = props.pattern
          ? { value: PATTERN, name: "Type a pattern such as provider/*" }
          : { value: UNSET, name: "Remove from config and use the default" }
        return [top, ...listed]
      })
      const [index, setIndex] = createSignal(0)
      const [top, setTop] = createSignal(0)

      // Start on the current model when it is listed.
      const start = items().findIndex((item) => item.value === (props.current ?? UNSET))
      if (start > 0) {
        setIndex(start)
        setTop(Math.max(0, start - PAGE + 1))
      }

      const select = (next: number) => {
        const count = items().length
        if (!count) return
        const value = (next + count) % count
        setIndex(value)
        if (value < top()) setTop(value)
        if (value >= top() + PAGE) setTop(value - PAGE + 1)
      }
      const filter = (text: string) => {
        setQuery(text)
        setIndex(0)
        setTop(0)
      }
      const toggle = (id: string) =>
        updatePicker((draft) => {
          // Clicking a box flips it. Unchecking the last one, or checking them all, means every provider.
          const current = active()
          const next = current.includes(id) ? current.filter((item) => item !== id) : [...current, id]
          draft.providers = next.length === 0 || next.length === providers().length ? [] : next
        }).then(() => filter(query()))
      // Keyboard: all providers, then each provider alone, then back to all.
      const cycle = () =>
        updatePicker((draft) => {
          const list = providers()
          const solo = active().length === 1 ? list.indexOf(active()[0]) : -1
          draft.providers = solo === list.length - 1 ? [] : [list[solo + 1]]
        }).then(() => filter(query()))

      context.keymap.layer(() => ({
        mode: "modal",
        commands: [
          { bind: "up", title: "Previous model", group: "Model", run: () => select(index() - 1) },
          { bind: "down", title: "Next model", group: "Model", run: () => select(index() + 1) },
          { bind: "pageup", title: "Page up", group: "Model", run: () => select(Math.max(0, index() - PAGE)) },
          { bind: "pagedown", title: "Page down", group: "Model", run: () => select(Math.min(items().length - 1, index() + PAGE)) },
          { bind: "return", title: "Choose model", group: "Model", run: () => props.onDone(items()[index()]?.value, query()) },
          { bind: "ctrl+o", title: "Cycle providers", group: "Model", run: () => void cycle() },
        ],
      }))

      return (
        <box flexDirection="column" paddingLeft={2} paddingRight={2} paddingTop={1} paddingBottom={1}>
          <box flexDirection="row">
            <text fg={theme.text.base}>
              <b>{props.title}</b>
            </text>
            <box flexGrow={1} />
            <text fg={theme.text.muted} flexShrink={0} onMouseUp={() => context.ui.dialog.clear()}>
              esc
            </text>
          </box>
          <box flexDirection="row" marginTop={1} gap={2}>
            <text fg={theme.text.muted}>Providers</text>
            <For each={providers()}>
              {(id) => (
                <text
                  fg={active().includes(id) ? theme.text.base : theme.text.muted}
                  onMouseUp={() => void toggle(id)}
                >
                  {active().includes(id) ? "[x]" : "[ ]"} {id}
                </text>
              )}
            </For>
          </box>
          <box marginTop={1}>
            <input
              flexGrow={1}
              placeholder="Search models"
              placeholderColor={theme.text.muted}
              focusedBackgroundColor={theme.background.formfield.focused}
              onInput={(text: string) => filter(text)}
              ref={(input: { focus: () => void; isDestroyed?: boolean }) => {
                // Same as the built-in select: focus after mount.
                setTimeout(() => {
                  if (!input.isDestroyed) input.focus()
                }, 1)
              }}
            />
          </box>
          <box
            marginTop={1}
            flexDirection="column"
            height={PAGE}
            // The wheel scrolls the window without moving the selection, like a scrolled list.
            onMouseScroll={(event: { scroll?: { direction?: string } }) => {
              const step = event.scroll?.direction === "up" ? -1 : event.scroll?.direction === "down" ? 1 : 0
              if (step) setTop(Math.max(0, Math.min(Math.max(0, items().length - PAGE), top() + step * 3)))
            }}
          >
            <For each={items().slice(top(), top() + PAGE)}>
              {(item, i) => {
                const position = () => top() + i()
                const unset = item.value === UNSET
                const special = unset || item.value === PATTERN
                return (
                  <box
                    flexDirection="row"
                    paddingLeft={1}
                    paddingRight={1}
                    backgroundColor={position() === index() ? theme.background.selection : undefined}
                    onMouseUp={() => {
                      setIndex(position())
                      props.onDone(item.value, query())
                    }}
                  >
                    <text fg={item.value === props.current || (unset && !props.current) ? theme.text.base : theme.text.muted} flexGrow={1} wrapMode="none">
                      {unset ? "Not set" : item.value === PATTERN ? "Use pattern" : item.value}
                      {item.value === props.current || (unset && !props.current) ? " (current)" : ""}
                    </text>
                    <text fg={theme.text.muted} wrapMode="none">
                      {special ? item.name : (item.name ?? "")}
                    </text>
                  </box>
                )
              }}
            </For>
          </box>
          <text marginTop={1} fg={theme.text.muted} wrapMode="none">
            {items().length - 1} models · ↑↓ select · enter choose · ctrl+o providers
          </text>
        </box>
      )
    }

    function pickModel(title: string, current?: string, pattern = false) {
      return new Promise<{ value: string; query: string } | undefined>((resolve) => {
        let settled = false
        const done = (value: string | undefined, query = "") => {
          if (settled) return
          settled = true
          resolve(value === undefined ? undefined : { value, query })
        }
        context.ui.dialog.show(
          () => <ModelPicker title={title} current={current} pattern={pattern} onDone={done} />,
          () => done(undefined),
        )
        context.ui.dialog.set({ size: "large" })
      })
    }

    async function editChoice(field: Field, value: unknown) {
      const options: Option[] =
        field.kind === "toggle"
          ? [
              { value: "true", title: "On" },
              { value: "false", title: "Off" },
            ]
          : (field.options ?? [])
      const choice = await context.ui.dialog.select<string>({
        title: field.label,
        current: value === undefined ? UNSET : String(value),
        options: [{ title: "Not set", value: UNSET, description: field.hint ?? "Remove from config" }, ...options],
      })
      if (choice === undefined) return
      const next = choice === UNSET ? undefined : field.kind === "toggle" ? choice === "true" : choice
      if (next !== value) await save(field, next)
    }

    async function editText(field: Field, value: unknown) {
      const input = await context.ui.dialog.prompt({
        title: field.label,
        description: field.hint,
        value: value === undefined ? "" : String(value),
      })
      if (input === undefined) return
      const next = field.kind === "count" ? parseCount(input) : field.kind === "buffer" ? parseBuffer(input) : input.trim() || undefined
      if (next === "invalid") {
        context.ui.toast.show({ message: `Not a valid ${field.label.toLowerCase()}: ${input}`, variant: "error" })
        return
      }
      if (next !== value) await save(field, next)
    }

    /** Each change is saved right away, then the list reopens. Escape goes back to the config dialog. */
    async function editList(field: Field, initial: string[], write = (next: string[] | undefined) => save(field, next)) {
      let items = [...initial]
      let index = 0
      while (true) {
        const action = await showList(field, items, index)
        if (!action) return
        index = action.index
        let next = [...items]
        if (action.type === "remove") {
          if (index >= items.length) continue
          next.splice(index, 1)
        } else {
          const input = await context.ui.dialog.prompt({
            title: index < items.length ? `Edit ${field.label.toLowerCase()} entry` : `Add ${field.label.toLowerCase()} entry`,
            description: `${field.hint ?? "Path or URL"}. Leave blank to remove.`,
            value: items[index] ?? "",
          })
          if (input === undefined) continue
          const text = input.trim()
          if (index < items.length) {
            if (text) next[index] = text
            else next.splice(index, 1)
          } else if (text) next.push(text)
          else continue
        }
        if (await write(next.length ? next : undefined)) items = next
        index = Math.min(index, items.length)
      }
    }

    type ListAction = { type: "edit" | "remove"; index: number }

    function ListDialog(props: { field: Field; items: string[]; index: number; onPick: (action: ListAction) => void }) {
      // The first row adds an entry, so it stays in reach of a long list. Row r is entry r - 1.
      const rows = () => [undefined, ...props.items]
      const [index, setIndex] = createSignal(props.index < props.items.length ? props.index + 1 : 0)
      const move = (delta: number) => setIndex((index() + delta + rows().length) % rows().length)
      // Entry index for the dialog loop; the add row maps past the last entry.
      const entry = (row: number) => (row === 0 ? props.items.length : row - 1)

      context.keymap.layer(() => ({
        mode: "modal",
        commands: [
          { bind: "up,k", title: "Previous entry", group: "List", run: () => move(-1) },
          { bind: "down,j", title: "Next entry", group: "List", run: () => move(1) },
          { bind: "return", title: "Edit entry", group: "List", run: () => props.onPick({ type: "edit", index: entry(index()) }) },
          { bind: "delete,ctrl+r", title: "Remove entry", group: "List", run: () => props.onPick({ type: "remove", index: entry(index()) }) },
        ],
      }))

      return (
        <box flexDirection="column" paddingLeft={2} paddingRight={2} paddingTop={1} paddingBottom={1}>
          <box flexDirection="row">
            <text fg={theme.text.base}>
              <b>{props.field.label}</b>
            </text>
            <box flexGrow={1} />
            <text fg={theme.text.muted} flexShrink={0} onMouseUp={() => context.ui.dialog.clear()}>
              esc
            </text>
          </box>
          <Show when={props.field.hint}>
            <text fg={theme.text.muted}>{props.field.hint}</text>
          </Show>
          <box marginTop={1} flexDirection="column">
            <For each={rows()}>
              {(item, i) => (
                <box
                  paddingLeft={1}
                  paddingRight={1}
                  backgroundColor={i() === index() ? theme.background.selection : undefined}
                  onMouseUp={() => {
                    setIndex(i())
                    props.onPick({ type: "edit", index: entry(i()) })
                  }}
                >
                  <text fg={item === undefined ? theme.text.muted : theme.text.base} wrapMode="none">
                    {item ?? "+ Add entry"}
                  </text>
                </box>
              )}
            </For>
          </box>
          <text marginTop={1} fg={theme.text.muted} wrapMode="none">
            ↑↓ select · enter edit · del remove · esc back
          </text>
        </box>
      )
    }

    function showList(field: Field, items: string[], index: number) {
      return new Promise<ListAction | undefined>((resolve) => {
        let settled = false
        const done = (value: ListAction | undefined) => {
          if (settled) return
          settled = true
          resolve(value)
        }
        context.ui.dialog.show(
          () => <ListDialog field={field} items={items} index={index} onPick={done} />,
          () => done(undefined),
        )
        context.ui.dialog.set({ size: "large" })
      })
    }

    async function edit(field: Field) {
      const current = resolve(field)
      if (!current.source.editable) {
        context.ui.toast.show({ message: `${field.label} is set in another config layer (${current.source.label})`, variant: "warning" })
        return
      }
      if (!editable(field, current.value)) {
        context.ui.toast.show({ message: `${field.label} has a value this dialog does not edit; change it in ${path.basename(file)}`, variant: "warning" })
        return
      }
      if (field.kind === "list") return editList(field, (current.value as string[] | undefined) ?? [])
      if (field.kind === "text" || field.kind === "count" || field.kind === "buffer") return editText(field, current.value)
      if (field.kind === "toggle" || field.kind === "choice") return editChoice(field, current.value)
      const currentValue = normalize(current.value)
      const unset = {
        title: "Not set",
        value: UNSET,
        description: field.kind === "model" ? "Remove from config and use the default" : "Remove from config",
      }
      const choice =
        field.kind === "model"
          ? (await pickModel(field.label, currentValue))?.value
          : await context.ui.dialog.select<string>({
              title: field.label,
              current: currentValue ?? UNSET,
              options: [unset, ...primaryAgents().map((agent) => ({ title: agent.name || agent.id, value: agent.id }))],
            })
      if (choice === undefined) return
      const next = choice === UNSET ? undefined : choice
      if (next !== currentValue) await save(field, next)
    }

    /**
     * Every model with a checkbox; checked hides it. Models stay listed after hiding even if the server stops reporting
     * them. Toggles save against the file as the panel loaded it; a file that still needs converting leaves the
     * dialog to confirm that first.
     */
    function ModelsPanel(props: { onPick: (action: ModelAction) => void }) {
      let base = loadGlobal()
      const [hidden, setHidden] = createSignal(base.loaded ? hiddenModels(base.loaded.data) : new Set<string>())
      const names = new Map<string, string | undefined>()
      const seen = new Set<string>()
      const keys = createMemo(() => {
        for (const model of context.data.location.model.list(location()) ?? []) {
          const key = `${model.providerID}/${model.id}`
          names.set(key, model.name)
          seen.add(key)
        }
        for (const key of hidden().keys()) seen.add(key)
        return [...seen].sort()
      })
      const providers = createMemo(() => [...new Set(keys().map(providerOf))])
      const active = createMemo(() => {
        const chosen = picker.providers.filter((id) => providers().includes(id))
        return chosen.length ? chosen : providers()
      })
      const [query, setQuery] = createSignal("")
      const items = createMemo(() => {
        const needle = query().trim().toLowerCase()
        return keys()
          .filter((key) => active().includes(providerOf(key)))
          .filter((key) => !needle || `${key} ${names.get(key) ?? ""}`.toLowerCase().includes(needle))
      })
      const [index, setIndex] = createSignal(0)
      const [top, setTop] = createSignal(0)
      const select = (next: number) => {
        const count = items().length
        if (!count) return
        const value = (next + count) % count
        setIndex(value)
        if (value < top()) setTop(value)
        if (value >= top() + PAGE) setTop(value - PAGE + 1)
      }
      const filter = (text: string) => {
        setQuery(text)
        setIndex(0)
        setTop(0)
      }
      const toggleProvider = (id: string) =>
        updatePicker((draft) => {
          const current = active()
          const next = current.includes(id) ? current.filter((item) => item !== id) : [...current, id]
          draft.providers = next.length === 0 || next.length === providers().length ? [] : next
        }).then(() => filter(query()))
      const cycle = () =>
        updatePicker((draft) => {
          const list = providers()
          const solo = active().length === 1 ? list.indexOf(active()[0]) : -1
          draft.providers = solo === list.length - 1 ? [] : [list[solo + 1]]
        }).then(() => filter(query()))

      // One write at a time, so quick toggles do not race each other.
      let busy = false
      async function toggle(key: string | undefined) {
        if (!key || busy) return
        if (!base.loaded) {
          context.ui.toast.show({ message: base.error ?? "Could not read the config", variant: "error" })
          return
        }
        if (converts(base.loaded)) return props.onPick({ model: key })
        busy = true
        try {
          const saved = await saveGlobal(toggleModel(key, !hidden().has(key)), base.loaded)
          base = saved ? { loaded: saved.loaded } : loadGlobal()
          setHidden(base.loaded ? hiddenModels(base.loaded.data) : new Set<string>())
        } finally {
          busy = false
        }
      }

      context.keymap.layer(() => ({
        mode: "modal",
        commands: [
          { bind: "up", title: "Previous model", group: "Models", run: () => select(index() - 1) },
          { bind: "down", title: "Next model", group: "Models", run: () => select(index() + 1) },
          { bind: "pageup", title: "Page up", group: "Models", run: () => select(Math.max(0, index() - PAGE)) },
          { bind: "pagedown", title: "Page down", group: "Models", run: () => select(Math.min(items().length - 1, index() + PAGE)) },
          { bind: "return", title: "Hide or show model", group: "Models", run: () => void toggle(items()[index()]) },
          { bind: "ctrl+o", title: "Cycle providers", group: "Models", run: () => void cycle() },
        ],
      }))

      return (
        <box flexDirection="column">
          <box flexDirection="row" marginTop={1} gap={2}>
            <text fg={theme.text.muted}>Providers</text>
            <For each={providers()}>
              {(id) => (
                <text fg={active().includes(id) ? theme.text.base : theme.text.muted} onMouseUp={() => void toggleProvider(id)}>
                  {active().includes(id) ? "[x]" : "[ ]"} {id}
                </text>
              )}
            </For>
          </box>
          <box marginTop={1}>
            <input
              flexGrow={1}
              placeholder="Search models"
              placeholderColor={theme.text.muted}
              focusedBackgroundColor={theme.background.formfield.focused}
              onInput={(text: string) => filter(text)}
              ref={(input: { focus: () => void; isDestroyed?: boolean }) => {
                setTimeout(() => {
                  if (!input.isDestroyed) input.focus()
                }, 1)
              }}
            />
          </box>
          <box
            marginTop={1}
            flexDirection="column"
            height={PAGE}
            onMouseScroll={(event: { scroll?: { direction?: string } }) => {
              const step = event.scroll?.direction === "up" ? -1 : event.scroll?.direction === "down" ? 1 : 0
              if (step) setTop(Math.max(0, Math.min(Math.max(0, items().length - PAGE), top() + step * 3)))
            }}
          >
            <For each={items().slice(top(), top() + PAGE)}>
              {(key, i) => {
                const position = () => top() + i()
                const state = () => hidden().has(key)
                return (
                  <box
                    flexDirection="row"
                    paddingLeft={1}
                    paddingRight={1}
                    backgroundColor={position() === index() ? theme.background.selection : undefined}
                    onMouseUp={() => {
                      setIndex(position())
                      void toggle(key)
                    }}
                  >
                    <text fg={state() ? theme.text.muted : theme.text.base} flexGrow={1} wrapMode="none">
                      {state() ? "[x]" : "[ ]"} {key}
                    </text>
                    <text fg={theme.text.muted} wrapMode="none">
                      {names.get(key) ?? ""}
                    </text>
                  </box>
                )
              }}
            </For>
          </box>
          <text marginTop={1} fg={theme.text.muted} wrapMode="none">
            {items().filter((key) => hidden().has(key)).length} of {items().length} hidden · ←→ tabs · ↑↓ select · enter hide/show · ctrl+o providers
          </text>
        </box>
      )
    }

    const providerOf = (key: string) => key.slice(0, key.indexOf("/"))
    const toggleModel = (key: string, disabled: boolean) => (data: Record<string, unknown>) =>
      setModelDisabled(data, providerOf(key), key.slice(providerOf(key).length + 1), disabled)

    // Kept outside the panel, which closes for every prompt, so it reopens with the same search and position.
    const [ruleQuery, setRuleQuery] = createSignal("")
    const [ruleActions, setRuleActions] = createSignal<string[]>([])
    const [ruleIndex, setRuleIndex] = createSignal(0)
    const [ruleTop, setRuleTop] = createSignal(0)

    const effectColor = (effect: string) =>
      effect === "allow"
        ? theme.text.feedback.success.base
        : effect === "deny"
          ? theme.text.feedback.error.base
          : theme.text.feedback.warning.base

    /** Rules from the global file in the order OpenCode applies them, last match winning. */
    function PermissionsPanel(props: { onPick: (action: RuleAction) => void }) {
      const raw = loadGlobal()
      const rules = raw.loaded ? readRules(raw.loaded.data) : []
      const actions = [...new Set(rules.map((rule) => rule.action))]
      // Saved actions that no longer exist are ignored; none left means all.
      const active = createMemo(() => {
        const chosen = ruleActions().filter((id) => actions.includes(id))
        return chosen.length ? chosen : actions
      })
      const filtered = () => ruleQuery().trim() !== "" || active().length !== actions.length
      const items = createMemo(() => {
        const needle = ruleQuery().trim().toLowerCase()
        return rules
          .map((rule, index) => ({ rule, index }))
          .filter((item) => active().includes(item.rule.action))
          .filter((item) => !needle || `${item.rule.action} ${item.rule.resource} ${item.rule.effect}`.toLowerCase().includes(needle))
      })
      // The add row sits above the rules, so it stays in reach of a long list. Row r is item r - 1.
      const count = () => items().length + 1
      if (ruleIndex() >= count()) setRuleIndex(0)
      const select = (next: number) => {
        const value = (next + count()) % count()
        setRuleIndex(value)
        if (value < ruleTop()) setRuleTop(value)
        if (value >= ruleTop() + PAGE) setRuleTop(value - PAGE + 1)
      }
      const filter = (text: string) => {
        setRuleQuery(text)
        setRuleIndex(0)
        setRuleTop(0)
      }
      const toggleAction = (id: string) => {
        const current = active()
        const next = current.includes(id) ? current.filter((item) => item !== id) : [...current, id]
        setRuleActions(next.length === 0 || next.length === actions.length ? [] : next)
        filter(ruleQuery())
      }
      const selectedIndex = () => (ruleIndex() === 0 ? undefined : items()[ruleIndex() - 1]?.index)
      const pick = (op: RuleAction["op"], index = selectedIndex()) => {
        const loaded = raw.loaded
        if (!loaded) {
          context.ui.toast.show({ message: raw.error ?? "Could not read the config", variant: "error" })
          return
        }
        if (op === "add") return props.onPick({ op, index: index === undefined ? rules.length : index + 1, rules, loaded })
        if (index === undefined) return
        if ((op === "up" || op === "down") && filtered()) {
          context.ui.toast.show({ message: "Clear the search and action filter to move rules", variant: "warning" })
          return
        }
        props.onPick({ op, index, rules, loaded })
      }

      context.keymap.layer(() => ({
        mode: "modal",
        commands: [
          { bind: "up", title: "Previous rule", group: "Permissions", run: () => select(ruleIndex() - 1) },
          { bind: "down", title: "Next rule", group: "Permissions", run: () => select(ruleIndex() + 1) },
          { bind: "pageup", title: "Page up", group: "Permissions", run: () => select(Math.max(0, ruleIndex() - PAGE)) },
          { bind: "pagedown", title: "Page down", group: "Permissions", run: () => select(Math.min(count() - 1, ruleIndex() + PAGE)) },
          { bind: "return", title: "Edit resource", group: "Permissions", run: () => pick(selectedIndex() === undefined ? "add" : "edit") },
          { bind: "ctrl+e", title: "Cycle effect", group: "Permissions", run: () => pick("effect") },
          { bind: "ctrl+t", title: "Change action", group: "Permissions", run: () => pick("action") },
          { bind: "ctrl+n", title: "Add rule below", group: "Permissions", run: () => pick("add") },
          { bind: "ctrl+d", title: "Remove rule", group: "Permissions", run: () => pick("remove") },
          { bind: "shift+up", title: "Move rule up", group: "Permissions", run: () => pick("up") },
          { bind: "shift+down", title: "Move rule down", group: "Permissions", run: () => pick("down") },
        ],
      }))

      return (
        <box flexDirection="column">
          <Show when={raw.error}>
            <text marginTop={1} fg={theme.text.feedback.error.base}>
              {raw.error}
            </text>
          </Show>
          <box flexDirection="row" marginTop={1} gap={2}>
            <text fg={theme.text.muted}>Actions</text>
            <For each={actions}>
              {(id) => (
                <text fg={active().includes(id) ? theme.text.base : theme.text.muted} onMouseUp={() => toggleAction(id)}>
                  {active().includes(id) ? "[x]" : "[ ]"} {id}
                </text>
              )}
            </For>
          </box>
          <box marginTop={1}>
            <input
              flexGrow={1}
              value={ruleQuery()}
              placeholder="Search rules"
              placeholderColor={theme.text.muted}
              focusedBackgroundColor={theme.background.formfield.focused}
              onInput={(text: string) => filter(text)}
              ref={(input: { focus: () => void; isDestroyed?: boolean }) => {
                setTimeout(() => {
                  if (!input.isDestroyed) input.focus()
                }, 1)
              }}
            />
          </box>
          <box
            marginTop={1}
            flexDirection="column"
            height={PAGE}
            onMouseScroll={(event: { scroll?: { direction?: string } }) => {
              const step = event.scroll?.direction === "up" ? -1 : event.scroll?.direction === "down" ? 1 : 0
              if (step) setRuleTop(Math.max(0, Math.min(Math.max(0, count() - PAGE), ruleTop() + step * 3)))
            }}
          >
            <For each={[undefined, ...items()].slice(ruleTop(), ruleTop() + PAGE)}>
              {(item, i) => {
                const position = () => ruleTop() + i()
                const selected = () => position() === ruleIndex()
                return (
                  <box
                    flexDirection="row"
                    paddingLeft={1}
                    paddingRight={1}
                    backgroundColor={selected() ? theme.background.selection : undefined}
                    onMouseUp={() => {
                      setRuleIndex(position())
                      pick(item ? "edit" : "add", item?.index)
                    }}
                  >
                    <Show
                      when={item}
                      fallback={
                        <text fg={theme.text.muted} wrapMode="none">
                          + Add rule
                        </text>
                      }
                    >
                      <text fg={theme.text.muted} width={5} wrapMode="none">
                        {String((item?.index ?? 0) + 1).padStart(3)}
                      </text>
                      <text fg={theme.text.base} width={20} wrapMode="none">
                        {item?.rule.action}
                      </text>
                      <text fg={theme.text.base} flexGrow={1} wrapMode="none">
                        {item?.rule.resource}
                      </text>
                      <text
                        fg={effectColor(item?.rule.effect ?? "")}
                        width={6}
                        wrapMode="none"
                        // Stops the row from also opening the resource editor.
                        onMouseUp={(event: { stopPropagation?: () => void }) => {
                          event.stopPropagation?.()
                          setRuleIndex(position())
                          pick("effect", item?.index)
                        }}
                      >
                        {item?.rule.effect}
                      </text>
                    </Show>
                  </box>
                )
              }}
            </For>
          </box>
          <text marginTop={1} fg={theme.text.muted} wrapMode="none">
            {items().length} of {rules.length} rules · later rules win · enter resource · ctrl+e effect · ctrl+t action
          </text>
          <text fg={theme.text.muted} wrapMode="none">
            ctrl+n add · ctrl+d remove · shift+↑↓ move · ←→ tabs
          </text>
        </box>
      )
    }

    async function chooseAction(rules: Rule[], current?: string) {
      const OTHER = "\u0000other"
      const known = [...new Set(["shell", "read", "edit", "external_directory", "webfetch", "subagent", ...rules.map((rule) => rule.action)])]
      const choice = await context.ui.dialog.select<string>({
        title: "Action",
        current: current ?? "shell",
        options: [...known.map((id) => ({ title: id, value: id })), { title: "Other", value: OTHER, description: "Type a tool name" }],
      })
      if (choice !== OTHER) return choice
      const typed = await context.ui.dialog.prompt({ title: "Action", description: "Tool name, or * for every tool", value: current ?? "" })
      return typed?.trim() || undefined
    }

    async function editRules(action: RuleAction) {
      const next = action.rules.map((rule) => ({ ...rule }))
      const target = next[action.index]
      switch (action.op) {
        case "effect":
          target.effect = EFFECTS[(EFFECTS.indexOf(target.effect) + 1) % EFFECTS.length]
          break
        case "remove":
          next.splice(action.index, 1)
          break
        case "up":
        case "down": {
          const other = action.index + (action.op === "up" ? -1 : 1)
          if (other < 0 || other >= next.length) return
          ;[next[action.index], next[other]] = [next[other], next[action.index]]
          setRuleIndex(Math.max(0, ruleIndex() + (action.op === "up" ? -1 : 1)))
          break
        }
        case "edit": {
          const resource = await context.ui.dialog.prompt({
            title: `${target.action} resource`,
            description: "Pattern the rule matches, such as a command for shell or a path for read and edit. * matches anything.",
            value: target.resource,
          })
          if (!resource?.trim() || resource.trim() === target.resource) return
          target.resource = resource.trim()
          break
        }
        case "action": {
          const chosen = await chooseAction(action.rules, target.action)
          if (!chosen || chosen === target.action) return
          target.action = chosen
          break
        }
        case "add": {
          const chosen = await chooseAction(action.rules, next[action.index - 1]?.action)
          if (!chosen) return
          const resource = await context.ui.dialog.prompt({ title: `${chosen} resource`, description: "Pattern the rule matches. * matches anything." })
          if (!resource?.trim()) return
          next.splice(action.index, 0, { action: chosen, resource: resource.trim(), effect: "ask" })
          // Select the new rule; row 0 is the add row.
          if (!ruleQuery().trim() && ruleActions().length === 0) {
            setRuleIndex(action.index + 1)
            setRuleTop(Math.max(0, action.index + 2 - PAGE))
          }
          break
        }
      }

      await saveGlobal((data) => writeRules(data, next), action.loaded)
    }

    const when = (date: Date | undefined) => {
      if (!date) return "unknown time"
      const pad = (n: number) => String(n).padStart(2, "0")
      return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
    }
    const ago = (date: Date | undefined) => {
      if (!date) return ""
      const minutes = Math.round((Date.now() - date.getTime()) / 60000)
      if (minutes < 1) return "just now"
      if (minutes < 60) return `${minutes}m ago`
      if (minutes < 60 * 24) return `${Math.round(minutes / 60)}h ago`
      return `${Math.round(minutes / 60 / 24)}d ago`
    }

    /**
     * Top-level keys that differ between a backup and the current file, as a hint for picking one. Both are compared
     * as V2, so a backup from before the V1 to V2 conversion lists only real differences.
     */
    function changedKeys(backup: Backup, current: Loaded | undefined): string {
      let normalized: ReturnType<typeof toV2>
      try {
        normalized = toV2(parse(readFileSync(backup.path, "utf8"), backup.path))
      } catch {
        return "not readable"
      }
      const data = normalized.data
      const now = current?.data ?? {}
      const conversion = normalized.converted.length > 0 || normalized.dropped.length > 0
      const keys = [...new Set([...Object.keys(data), ...Object.keys(now)])].filter(
        (key) => JSON.stringify(data[key]) !== JSON.stringify(now[key]),
      )
      const differs = keys.length ? `differs in ${keys.join(", ")}` : conversion ? "" : "same as current"
      return [conversion && current && !converts(current) ? "v1 to v2 conversion" : "", differs].filter(Boolean).join(", ")
    }

    const [restoreIndex, setRestoreIndex] = createSignal(0)

    /** Backups of the global file, newest first. Restoring backs up the current version first. */
    function RestorePanel(props: { onPick: (action: RestoreAction) => void }) {
      const [backups, setBackups] = createSignal<{ backup: Backup; summary: string }[] | undefined>()
      void listBackups(file).then((list) => {
        const current = loadGlobal().loaded
        setBackups(list.map((backup) => ({ backup, summary: changedKeys(backup, current) })))
        if (restoreIndex() >= list.length) setRestoreIndex(0)
      })
      const count = () => backups()?.length ?? 0
      const move = (delta: number) => count() && setRestoreIndex((restoreIndex() + delta + count()) % count())
      const choose = (index: number) => {
        const item = backups()?.[index]
        if (item) props.onPick({ restore: item.backup })
      }

      context.keymap.layer(() => ({
        mode: "modal",
        commands: [
          { bind: "up,k", title: "Previous backup", group: "Restore", run: () => move(-1) },
          { bind: "down,j", title: "Next backup", group: "Restore", run: () => move(1) },
          { bind: "return", title: "Restore backup", group: "Restore", run: () => choose(restoreIndex()) },
        ],
      }))

      return (
        <box flexDirection="column" marginTop={1}>
          <Show when={backups()} fallback={<text fg={theme.text.muted}>Loading backups</text>}>
            <Show when={count() > 0} fallback={<text fg={theme.text.muted}>No backups yet. Each save here keeps one.</text>}>
              <For each={backups()}>
                {(item, i) => (
                  <box
                    flexDirection="row"
                    paddingLeft={1}
                    paddingRight={1}
                    backgroundColor={i() === restoreIndex() ? theme.background.selection : undefined}
                    onMouseUp={() => {
                      setRestoreIndex(i())
                      choose(i())
                    }}
                  >
                    <text fg={theme.text.base} width={21} wrapMode="none">
                      {when(item.backup.date)}
                    </text>
                    <text fg={theme.text.muted} width={11} wrapMode="none">
                      {ago(item.backup.date)}
                    </text>
                    <text fg={theme.text.muted} flexGrow={1} wrapMode="none">
                      {item.summary}
                    </text>
                  </box>
                )}
              </For>
            </Show>
          </Show>
          <text marginTop={1} fg={theme.text.muted} wrapMode="none">
            ↑↓ select · enter restore · the current version is backed up first · ←→ tabs
          </text>
        </box>
      )
    }

    async function restore(backup: Backup) {
      const ok = await context.ui.dialog.confirm({
        title: "Restore backup",
        message: `Replace ${path.basename(file)} with the backup from ${when(backup.date)}? The current version is backed up first, so this can be undone from this tab.`,
        label: { confirm: "Restore" },
      })
      if (!ok) return
      try {
        const { backup: saved } = await restoreBackup(file, backup.path)
        context.ui.toast.show({
          message: `Restored ${when(backup.date)}${saved ? ` (previous version in ${path.basename(saved)})` : ""}`,
          variant: "success",
        })
      } catch (error) {
        const message = error instanceof ConfigWriteError ? error.message : `Restore failed: ${String(error)}`
        context.ui.toast.show({ message, variant: "error" })
        return
      }
      setRestoreIndex(0)
      // The server reloads the file through its watcher; refresh once it has had time to.
      setTimeout(() => void refresh(), 1000)
    }

    // Plugin options live in cli.json beside the global server config.
    const cliFile = path.join(path.dirname(file), "cli.json")

    function readCli(): { data: Record<string, unknown>; error?: string } {
      try {
        return { data: parse(existsSync(cliFile) ? readFileSync(cliFile, "utf8") : undefined, cliFile) }
      } catch (error) {
        return { data: {}, error: error instanceof Error ? error.message : String(error) }
      }
    }

    const real = (value: string) => {
      try {
        return realpathSync(value)
      } catch {
        return path.resolve(value)
      }
    }

    // A plugin unregisters while it restarts after a save, so the last description seen for each entry is kept.
    const described = new Map<string, Descriptor>()

    function pluginList(): { entries: PluginEntry[]; error?: string } {
      const cli = readCli()
      const entries = pluginEntries(cli.data, path.dirname(cliFile))
      for (const [url, descriptor] of readRegistry((globalThis as Record<symbol, unknown>)[REGISTRY_KEY])) {
        const entry = entryFor(entries, url, real)
        if (entry) described.set(entry.spec, descriptor)
      }
      return { entries, error: cli.error }
    }

    const [pluginIndex, setPluginIndex] = createSignal(0)

    function PluginsPanel(props: { onPick: (action: PluginAction) => void }) {
      const { entries, error } = pluginList()
      if (pluginIndex() >= entries.length) setPluginIndex(0)
      const move = (delta: number) => entries.length && setPluginIndex((pluginIndex() + delta + entries.length) % entries.length)
      const choose = (index: number) => {
        const entry = entries[index]
        if (!entry) return
        if (error) {
          context.ui.toast.show({ message: error, variant: "error" })
          return
        }
        props.onPick({ plugin: { index: entry.index, spec: entry.spec } })
      }
      const summary = (entry: PluginEntry) => {
        const descriptor = described.get(entry.spec)
        if (descriptor) return descriptor.title
        const count = inferFields(entry.options).length
        return count ? `${count} option${count === 1 ? "" : "s"} set` : "nothing set or registered"
      }

      context.keymap.layer(() => ({
        mode: "modal",
        commands: [
          { bind: "up,k", title: "Previous plugin", group: "Plugins", run: () => move(-1) },
          { bind: "down,j", title: "Next plugin", group: "Plugins", run: () => move(1) },
          { bind: "return", title: "Edit options", group: "Plugins", run: () => choose(pluginIndex()) },
        ],
      }))

      return (
        <box flexDirection="column" marginTop={1}>
          <text fg={theme.text.muted} wrapMode="none">
            {cliFile}
          </text>
          <Show when={error}>
            <text marginTop={1} fg={theme.text.feedback.error.base}>
              {error}
            </text>
          </Show>
          <box marginTop={1} flexDirection="column">
            <Show when={entries.length} fallback={<text fg={theme.text.muted}>No plugins in cli.json</text>}>
              <For each={entries}>
                {(entry, i) => (
                  <box
                    flexDirection="row"
                    paddingLeft={1}
                    paddingRight={1}
                    backgroundColor={i() === pluginIndex() ? theme.background.selection : undefined}
                    onMouseUp={() => {
                      setPluginIndex(i())
                      choose(i())
                    }}
                  >
                    <text fg={theme.text.base} width={28} wrapMode="none">
                      {entry.name}
                    </text>
                    <text fg={described.has(entry.spec) ? theme.text.base : theme.text.muted} flexGrow={1} wrapMode="none">
                      {summary(entry)}
                    </text>
                  </box>
                )}
              </For>
            </Show>
          </box>
          <text marginTop={1} fg={theme.text.muted} wrapMode="none">
            ↑↓ select · enter edit · plugins restart when their options change · ←→ tabs
          </text>
        </box>
      )
    }

    const showOption = (field: OptionField, value: unknown) => {
      if (field.type === "record") {
        const count = value && typeof value === "object" ? Object.keys(value).length : 0
        return `${count} ${count === 1 ? "entry" : "entries"}`
      }
      if (field.readonly) return value === undefined ? "not set" : `custom: ${JSON.stringify(value)}`
      if (value === undefined) return field.default === undefined ? "not set" : `default ${JSON.stringify(field.default)}`
      if (field.type === "boolean") return value ? "on" : "off"
      if (field.type === "list") return Array.isArray(value) ? `${value.length} ${value.length === 1 ? "entry" : "entries"}` : String(value)
      return typeof value === "string" ? value : JSON.stringify(value)
    }

    type OptionAction = { field: OptionField; reset: boolean; index: number }

    function OptionsDialog(props: {
      title: string
      description?: string
      fields: OptionField[]
      values: Record<string, unknown>
      prefix: string[]
      index: number
      onPick: (action: OptionAction) => void
    }) {
      const [index, setIndex] = createSignal(Math.min(props.index, Math.max(0, props.fields.length - 1)))
      const move = (delta: number) => props.fields.length && setIndex((index() + delta + props.fields.length) % props.fields.length)
      const value = (field: OptionField) => getPath(props.values, [...props.prefix, ...field.key])
      const pick = (reset: boolean) => {
        const field = props.fields[index()]
        if (field) props.onPick({ field, reset, index: index() })
      }

      context.keymap.layer(() => ({
        mode: "modal",
        commands: [
          { bind: "up,k", title: "Previous option", group: "Options", run: () => move(-1) },
          { bind: "down,j", title: "Next option", group: "Options", run: () => move(1) },
          { bind: "return", title: "Edit option", group: "Options", run: () => pick(false) },
          { bind: "ctrl+r", title: "Clear option", group: "Options", run: () => pick(true) },
        ],
      }))

      return (
        <box flexDirection="column" paddingLeft={2} paddingRight={2} paddingTop={1} paddingBottom={1}>
          <box flexDirection="row">
            <text fg={theme.text.base}>
              <b>{props.title}</b>
            </text>
            <box flexGrow={1} />
            <text fg={theme.text.muted} flexShrink={0} onMouseUp={() => context.ui.dialog.clear()}>
              esc
            </text>
          </box>
          <For each={props.description ? props.description.split("\n") : []}>
            {(line) => <text fg={theme.text.muted}>{line}</text>}
          </For>
          <box marginTop={1} flexDirection="column">
            <Show when={props.fields.length} fallback={<text fg={theme.text.muted}>No options are set or registered for this plugin.</text>}>
              <For each={props.fields}>
                {(field, i) => (
                  <box
                    flexDirection="row"
                    paddingLeft={1}
                    paddingRight={1}
                    backgroundColor={i() === index() ? theme.background.selection : undefined}
                    onMouseUp={() => {
                      setIndex(i())
                      pick(false)
                    }}
                  >
                    <text fg={theme.text.base} width={28} wrapMode="none">
                      {field.label}
                    </text>
                    <text fg={value(field) === undefined || field.readonly ? theme.text.muted : theme.text.base} flexGrow={1} wrapMode="none">
                      {showOption(field, value(field))}
                    </text>
                  </box>
                )}
              </For>
            </Show>
          </box>
          <text marginTop={1} fg={theme.text.muted} wrapMode="none">
            ↑↓ select · enter edit · ctrl+r clear · esc back
          </text>
        </box>
      )
    }

    function showOptions(props: Omit<Parameters<typeof OptionsDialog>[0], "onPick">) {
      return new Promise<OptionAction | undefined>((resolve) => {
        let settled = false
        const done = (value: OptionAction | undefined) => {
          if (settled) return
          settled = true
          resolve(value)
        }
        context.ui.dialog.show(
          () => <OptionsDialog {...props} onPick={done} />,
          () => done(undefined),
        )
        context.ui.dialog.set({ size: "large" })
      })
    }

    /** The entry as it is in the file now, or undefined (with a toast) when it moved or the file is unreadable. */
    function currentEntry(target: { index: number; spec: string }) {
      const { entries, error } = pluginList()
      const entry = entries.find((item) => item.index === target.index && item.spec === target.spec)
      if (error || !entry)
        context.ui.toast.show({ message: error ?? "The plugin list changed; reopen it and try again", variant: "error" })
      return error ? undefined : entry
    }

    async function writeOption(target: { index: number; spec: string }, key: string[], value: unknown, keep?: string[]) {
      try {
        await updateJsonFile(cliFile, (data) => setPluginOption(data, target.index, target.spec, key, value, keep))
        return true
      } catch (error) {
        const message = error instanceof ConfigWriteError ? error.message : `Save failed: ${String(error)}`
        context.ui.toast.show({ message, variant: "error" })
        return false
      }
    }

    async function editPlugin(target: { index: number; spec: string }) {
      let index = 0
      while (true) {
        const entry = currentEntry(target)
        if (!entry) return
        const descriptor = described.get(entry.spec)
        const fields = descriptor?.options ?? inferFields(entry.options)
        const action = await showOptions({
          title: descriptor?.title ?? entry.name,
          description: [
            fields.length ? "Read from cli.json. Settings can be updated here." : "Read from cli.json.",
            descriptor?.description,
            !descriptor && fields.length ? "This plugin doesn't register its settings, so only options already set are shown." : undefined,
          ]
            .filter(Boolean)
            .join("\n"),
          fields,
          values: entry.options ?? {},
          prefix: [],
          index,
        })
        if (!action) return
        index = action.index
        if (action.field.type === "record") await editRecord(target, action.field)
        else await editOption(target, action.field, [], entry.options ?? {}, action.reset)
      }
    }

    async function editRecord(target: { index: number; spec: string }, field: RecordField) {
      const asField: Field = { id: field.key.join("."), label: field.label, keys: [], kind: "list", hint: field.description }
      let index = 0
      while (true) {
        const entry = currentEntry(target)
        if (!entry) return
        const record = getPath(entry.options, field.key)
        const names = record && typeof record === "object" && !Array.isArray(record) ? Object.keys(record) : []
        const action = await showList(asField, names, index)
        if (!action) return
        index = action.index
        if (action.type === "remove") {
          if (index < names.length) await writeOption(target, [...field.key, names[index]], undefined)
          continue
        }
        let name = names[index]
        if (name === undefined) {
          let typed: string | undefined
          if (field.keyType === "model") {
            const picked = await pickModel(`Add ${field.label.toLowerCase()}`, undefined, true)
            if (!picked) continue
            typed =
              picked.value === PATTERN
                ? (await context.ui.dialog.prompt({ title: "Model pattern", description: field.keyLabel ?? "Use * as a wildcard", value: picked.query.trim() }))?.trim()
                : picked.value
          } else typed = (await context.ui.dialog.prompt({ title: `Add ${field.label.toLowerCase()}`, description: field.keyLabel ?? "Name" }))?.trim()
          if (!typed) continue
          if (names.includes(typed)) {
            context.ui.toast.show({ message: `${typed} already exists`, variant: "warning" })
            continue
          }
          if (!(await writeOption(target, [...field.key, typed], {}))) continue
          name = typed
        }
        await editRecordEntry(target, field, name)
      }
    }

    async function editRecordEntry(target: { index: number; spec: string }, field: RecordField, name: string) {
      let index = 0
      while (true) {
        const entry = currentEntry(target)
        if (!entry) return
        const action = await showOptions({
          title: `${field.label}: ${name}`,
          description: field.keyLabel,
          fields: field.fields,
          values: entry.options ?? {},
          prefix: [...field.key, name],
          index,
        })
        if (!action) return
        index = action.index
        if (action.field.type !== "record") await editOption(target, action.field, [...field.key, name], entry.options ?? {}, action.reset, true)
      }
    }

    async function editOption(
      target: { index: number; spec: string },
      field: ValueField,
      prefix: string[],
      options: Record<string, unknown>,
      reset: boolean,
      // Record entries stay when their last option is cleared, so they do not vanish while being edited.
      keepEmpty = false,
    ) {
      const key = [...prefix, ...field.key]
      const value = getPath(options, key)
      if (field.readonly) {
        context.ui.toast.show({ message: `${field.label} has a value this dialog does not edit; change it in cli.json`, variant: "warning" })
        return
      }
      const write = (next: unknown) => writeOption(target, key, next, keepEmpty ? prefix : undefined)
      if (reset) {
        if (value !== undefined) await write(undefined)
        return
      }
      const hint = [field.description, field.default === undefined ? undefined : `Default: ${JSON.stringify(field.default)}`]
        .filter(Boolean)
        .join(". ")
      switch (field.type) {
        case "boolean":
        case "choice": {
          const options =
            field.type === "boolean"
              ? [
                  { value: "true", title: "On" },
                  { value: "false", title: "Off" },
                ]
              : field.options.map((option) => ({ value: option.value, title: option.title ?? option.value, description: option.description }))
          const choice = await context.ui.dialog.select<string>({
            title: field.label,
            current: value === undefined ? UNSET : String(value),
            options: [{ title: "Not set", value: UNSET, description: hint || "Remove from cli.json" }, ...options],
          })
          if (choice === undefined) return
          const next = choice === UNSET ? undefined : field.type === "boolean" ? choice === "true" : choice
          if (next !== value) await write(next)
          return
        }
        case "list":
          return void (await editList(
            { id: key.join("."), label: field.label, keys: [], kind: "list", hint: field.description },
            Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [],
            (next) => write(next),
          ))
        case "number":
        case "string": {
          const input = await context.ui.dialog.prompt({
            title: field.label,
            description: `${hint ? `${hint}. ` : ""}Leave blank to clear.`,
            value: value === undefined ? "" : String(value),
          })
          if (input === undefined) return
          const next = field.type === "number" ? parseNumber(field, input) : input.trim() || undefined
          if (next === "invalid") {
            const range = field.type === "number" && (field.min !== undefined || field.max !== undefined) ? ` (${field.min ?? "any"} to ${field.max ?? "any"})` : ""
            context.ui.toast.show({ message: `Not a valid number${range}: ${input}`, variant: "error" })
            return
          }
          if (next !== value) await write(next)
          return
        }
      }
    }

    // Kept outside the dialog, which closes for every edit, so it reopens on the same tab and row.
    const [tab, setTab] = createSignal(0)
    const [index, setIndex] = createSignal(0)

    function ConfigDialog(props: { onPick: (action: ConfigAction) => void }) {
      const current = () => TABS[tab()]
      const fields = createMemo(() => {
        const item = current()
        return item.kind === "fields" ? item.fields() : []
      })
      const move = (delta: number) => fields().length && setIndex((index() + delta + fields().length) % fields().length)
      const switchTab = (delta: number) => {
        setTab((tab() + delta + TABS.length) % TABS.length)
        setIndex(0)
      }
      // The agent list can change while the dialog is closed.
      if (index() >= fields().length) setIndex(0)
      const selected = () => fields()[index()]

      // Removed with the dialog. The dialog host owns Escape.
      context.keymap.layer(() => ({
        mode: "modal",
        commands: [
          { bind: "left", title: "Previous tab", group: "Config", run: () => switchTab(-1) },
          { bind: "right", title: "Next tab", group: "Config", run: () => switchTab(1) },
        ],
      }))
      // Field keys are off on the Models tab, which has its own list and a search box that needs j and k.
      context.keymap.layer(() => ({
        mode: "modal",
        enabled: current().kind === "fields",
        commands: [
          { bind: "up,k", title: "Previous setting", group: "Config", run: () => move(-1) },
          { bind: "down,j", title: "Next setting", group: "Config", run: () => move(1) },
          { bind: "return", title: "Edit setting", group: "Config", run: () => props.onPick({ field: selected(), reset: false }) },
          { bind: "ctrl+r", title: "Clear setting", group: "Config", run: () => props.onPick({ field: selected(), reset: true }) },
        ],
      }))

      return (
        <box flexDirection="column" paddingLeft={2} paddingRight={2} paddingTop={1} paddingBottom={1}>
          <box flexDirection="row">
            <text fg={theme.text.base}>
              <b>Config</b>
            </text>
            <box flexGrow={1} />
            <text fg={theme.text.muted} flexShrink={0} onMouseUp={() => context.ui.dialog.clear()}>
              esc
            </text>
          </box>
          <text fg={theme.text.muted} wrapMode="none">
            {file}
          </text>
          <box flexDirection="row" marginTop={1} gap={3}>
            <For each={TABS}>
              {(item, i) => (
                <text
                  fg={i() === tab() ? theme.text.base : theme.text.muted}
                  onMouseUp={() => {
                    setTab(i())
                    setIndex(0)
                  }}
                >
                  {i() === tab() ? <u>{item.label}</u> : item.label}
                </text>
              )}
            </For>
          </box>
          <Show when={current().kind === "models"}>
            <ModelsPanel onPick={props.onPick} />
          </Show>
          <Show when={current().kind === "permissions"}>
            <PermissionsPanel onPick={props.onPick} />
          </Show>
          <Show when={current().kind === "plugins"}>
            <PluginsPanel onPick={props.onPick} />
          </Show>
          <Show when={current().kind === "restore"}>
            <RestorePanel onPick={props.onPick} />
          </Show>
          <Show when={current().kind === "fields"}>
          <box marginTop={1} flexDirection="column">
            <For each={fields()}>
              {(field, i) => {
                const state = () => resolve(field)
                return (
                  <box
                    flexDirection="row"
                    paddingLeft={1}
                    paddingRight={1}
                    backgroundColor={i() === index() ? theme.background.selection : undefined}
                    // Mouse up, so the release does not land in the dialog this opens.
                    onMouseUp={() => {
                      setIndex(i())
                      props.onPick({ field, reset: false })
                    }}
                  >
                    <text fg={theme.text.base} width={20} wrapMode="none">
                      {field.label}
                    </text>
                    <text
                      fg={state().source.label === "global" ? theme.text.base : theme.text.muted}
                      flexGrow={1}
                      wrapMode="none"
                    >
                      {display(field, state().value)}
                    </text>
                    <text
                      fg={state().source.editable ? theme.text.muted : theme.text.feedback.warning.base}
                      wrapMode="none"
                    >
                      {" "}
                      {state().source.label}
                    </text>
                  </box>
                )
              }}
            </For>
          </box>
          <text marginTop={1} fg={theme.text.muted} wrapMode="none">
            ←→ tabs · ↑↓ select · enter edit · ctrl+r clear
          </text>
          </Show>
        </box>
      )
    }

    function showConfig() {
      return new Promise<ConfigAction | undefined>((resolve) => {
        let settled = false
        const done = (value: ConfigAction | undefined) => {
          if (settled) return
          settled = true
          resolve(value)
        }
        context.ui.dialog.show(
          () => <ConfigDialog onPick={done} />,
          () => done(undefined),
        )
        context.ui.dialog.set({ size: "large" })
      })
    }

    async function menu() {
      if (menuOpen) return
      menuOpen = true
      try {
        await refresh()
        setTab(0)
        setIndex(0)
        while (true) {
          const action = await showConfig()
          if (!action) return
          if ("plugin" in action) {
            await editPlugin(action.plugin)
            continue
          }
          if ("restore" in action) {
            await restore(action.restore)
            continue
          }
          if ("op" in action) {
            await editRules(action)
            continue
          }
          if ("model" in action) {
            await saveGlobal(toggleModel(action.model, !readHidden().has(action.model)))
            continue
          }
          if (!action.reset) {
            await edit(action.field)
            continue
          }
          const current = resolve(action.field)
          if (!current.source.editable) {
            context.ui.toast.show({
              message: `${action.field.label} is set in another config layer (${current.source.label})`,
              variant: "warning",
            })
          } else if (!editable(action.field, current.value)) {
            // Clearing would drop settings this dialog cannot show, like per-server lsp settings.
            context.ui.toast.show({
              message: `${action.field.label} has a value this dialog does not edit; change it in ${path.basename(file)}`,
              variant: "warning",
            })
          } else if (current.value !== undefined) await save(action.field, undefined)
        }
      } finally {
        menuOpen = false
      }
    }

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "opencode-config.open",
          title: "Open config",
          group: "System",
          bind: false,
          palette: true,
          slash: { name: "config" },
          run: () => void menu(),
        },
      ],
    }))
  },
})
