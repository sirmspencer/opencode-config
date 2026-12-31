import { Plugin } from "@opencode/plugin/tui"
import { existsSync, readFileSync, realpathSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { createMemo, createSignal, For, Show } from "solid-js"
import { hiddenModels, setModelDisabled, type Visibility } from "./models-config.ts"
import { ConfigWriteError, getPath, parse, setPath, updateJsonFile } from "./safe-write.ts"

type Kind = "model" | "agent"
type Field = { id: string; label: string; keys: string[]; kind: Kind }
type Tab = { id: string; label: string; kind: "fields"; fields: () => Field[] } | { id: string; label: string; kind: "models" }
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

const display = (value: unknown) => normalize(value) ?? "not set"

// Sentinel option value for clearing a setting from the select dialog.
const UNSET = "\u0000unset"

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
        setPath(info, field.keys, value)
        target.info = info
      } else if (value !== undefined) {
        // No global layer yet; it is the lowest file layer, so it goes first.
        const info: Record<string, unknown> = {}
        setPath(info, field.keys, value)
        list.unshift({ type: "document", path: file, info })
      }
      setEntries(list)

      for (let attempt = 0; attempt < 10; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 300))
        const fresh = await fetchEntries().catch(() => undefined)
        if (!fresh) continue
        if (normalize(getPath(globalEntry(fresh)?.info, field.keys)) === expected) {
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
          { id: "small_model", label: "Small model", keys: ["small_model"], kind: "model" },
          { id: "default_agent", label: "Default agent", keys: ["default_agent"], kind: "agent" },
          ...primaryAgents().map((agent) => ({
            id: `agent.${agent.id}.model`,
            label: `${agent.name || agent.id} model`,
            keys: ["agent", agent.id, "model"],
            kind: "model" as const,
          })),
        ],
      },
      { id: "models", label: "Models", kind: "models" },
    ]

    /** The effective value is the last layer that sets the key. */
    function resolve(field: Field): { value: unknown; source: Source } {
      const list = entries()
      for (let i = list.length - 1; i >= 0; i--) {
        const entry = list[i]
        if (entry.type !== "document") continue
        const value = getPath(entry.info, field.keys)
        if (value === undefined) continue
        if (samePath(entry.path, file)) return { value, source: { label: "global", editable: true } }
        const label = entry.path ? `overridden: ${path.relative(location().directory ?? "", entry.path) || entry.path}` : "managed"
        return { value, source: { label, editable: false } }
      }
      return { value: undefined, source: { label: "default", editable: true } }
    }

    async function save(field: Field, value: unknown) {
      try {
        const { backup } = await updateJsonFile(file, (data) => setPath(data, field.keys, value))
        context.ui.toast.show({
          message: `${field.label} ${value === undefined ? "cleared" : "saved"}${backup ? ` (backup ${path.basename(backup)})` : ""}`,
          variant: "success",
        })
      } catch (error) {
        const message = error instanceof ConfigWriteError ? error.message : `Save failed: ${String(error)}`
        context.ui.toast.show({ message, variant: "error" })
        await refresh()
        return
      }
      // Not awaited: the dialog reopens with the new value while the server catches up.
      void settle(field, value)
    }

    // Remembered provider filter for the model picker. Empty means every provider.
    const [picker, updatePicker] = context.storage.store<{ providers: string[] }>("model-picker", {
      initial: { providers: [] },
    })

    const PAGE = 12

    /**
     * Models hidden by the global file, read raw because the server drops v1 blacklists while normalizing. An
     * unreadable file hides nothing; saving reports the problem instead.
     */
    function readHidden(): Map<string, Visibility> {
      try {
        return hiddenModels(parse(existsSync(file) ? readFileSync(file, "utf8") : undefined, file))
      } catch {
        return new Map()
      }
    }

    function ModelPicker(props: { title: string; current?: string; onDone: (value: string | undefined) => void }) {
      const hidden = readHidden()
      // Disabled and blacklisted models drop out, except the current one so it stays visible.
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
        return [{ value: UNSET, name: "Remove from config and use the default" }, ...listed]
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
          { bind: "return", title: "Choose model", group: "Model", run: () => props.onDone(items()[index()]?.value) },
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
                return (
                  <box
                    flexDirection="row"
                    paddingLeft={1}
                    paddingRight={1}
                    backgroundColor={position() === index() ? theme.background.selection : undefined}
                    onMouseUp={() => {
                      setIndex(position())
                      props.onDone(item.value)
                    }}
                  >
                    <text fg={item.value === props.current || (unset && !props.current) ? theme.text.base : theme.text.muted} flexGrow={1} wrapMode="none">
                      {unset ? "Not set" : item.value}
                      {item.value === props.current || (unset && !props.current) ? " (current)" : ""}
                    </text>
                    <text fg={theme.text.muted} wrapMode="none">
                      {unset ? item.name : (item.name ?? "")}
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

    function pickModel(title: string, current?: string) {
      return new Promise<string | undefined>((resolve) => {
        let settled = false
        const done = (value: string | undefined) => {
          if (settled) return
          settled = true
          resolve(value)
        }
        context.ui.dialog.show(
          () => <ModelPicker title={title} current={current} onDone={done} />,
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
      const currentValue = normalize(current.value)
      const unset = {
        title: "Not set",
        value: UNSET,
        description: field.kind === "model" ? "Remove from config and use the default" : "Remove from config",
      }
      const choice =
        field.kind === "model"
          ? await pickModel(field.label, currentValue)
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
     * Every model with a checkbox; checked hides it. Writes V2 `disabled`, converting that provider's V1 blacklist on
     * the first change. Models stay listed after hiding even if the server stops reporting them.
     */
    function ModelsPanel() {
      const [hidden, setHidden] = createSignal(readHidden())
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
      const providerOf = (key: string) => key.slice(0, key.indexOf("/"))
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
        busy = true
        const provider = providerOf(key)
        const model = key.slice(provider.length + 1)
        const disable = !hidden().has(key)
        try {
          let next = hidden()
          await updateJsonFile(file, (data) => {
            setModelDisabled(data, provider, model, disable)
            next = hiddenModels(data)
          })
          setHidden(next)
        } catch (error) {
          const message = error instanceof ConfigWriteError ? error.message : `Save failed: ${String(error)}`
          context.ui.toast.show({ message, variant: "error" })
          setHidden(readHidden())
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
                const state = () => hidden().get(key)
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
                    <text fg={state() === "blacklisted" ? theme.text.feedback.warning.base : theme.text.muted} wrapMode="none">
                      {state() === "blacklisted" ? "blacklist (v1) " : ""}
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

    function ConfigDialog(props: { onPick: (action: { field: Field; reset: boolean }) => void }) {
      const [tab, setTab] = createSignal(0)
      const [index, setIndex] = createSignal(0)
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
            <ModelsPanel />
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
                      {display(state().value)}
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
      return new Promise<{ field: Field; reset: boolean } | undefined>((resolve) => {
        let settled = false
        const done = (value: { field: Field; reset: boolean } | undefined) => {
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
        while (true) {
          const action = await showConfig()
          if (!action) return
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
          } else if (normalize(current.value) !== undefined) await save(action.field, undefined)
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
