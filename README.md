# opencode-config

*generated with LLM assistance*

A TUI plugin for OpenCode that edits the global configuration from a tabbed `/config` dialog. It covers general settings, compaction, instruction and skill paths, permission rules, model visibility, MCP servers, plugins and their options, and restoring backups. Every save keeps a backup, and V1 files are converted to V2 on the first save.

![The /config dialog on the General tab](docs/general.png)

## Installation

### From GitHub

Add the repository to the `plugins` array in `~/.config/opencode/cli.json`. OpenCode installs Git sources through npm, so no clone is required.

```json
{
  "plugins": ["github:sirmspencer/opencode-config"]
}
```

Append `#<tag>` or `#<commit>` to the package to pin a version.

### From a local clone

Clone the repository and reference its absolute path.

```sh
git clone https://github.com/sirmspencer/opencode-config.git ~/opencode-config
```

```json
{
  "plugins": ["/Users/you/opencode-config"]
}
```

OpenCode watches local plugins and reloads them when their files change.

## Usage

Run `/config`, or choose "Open config" from the command palette. Left and right arrows switch tabs.

| Tab | Edits |
| --- | --- |
| General | Model, small model, default agent, per-agent models, sharing, updates, snapshots, automations, shell, language servers |
| Compaction | Automatic compaction, background summaries, buffer, recent tokens kept |
| Paths | Instruction and skill paths or URLs |
| Permissions | The ordered `permissions` rule list |
| Models | Which models are hidden from pickers |
| MCP | MCP servers and the shared timeout |
| Plugins | Plugin entries in `cli.json` and `opencode.json`, and their options |
| Restore | Backups of `opencode.json` |

The dialog edits the global `opencode.json` (in `OPENCODE_CONFIG_DIR`, `$XDG_CONFIG_HOME/opencode` or `~/.config/opencode`) and the `cli.json` beside it. A value set by a project or managed layer is shown with its source and cannot be edited here, because the global file would not take effect.

### Permissions

Rules are listed in the order OpenCode applies them; the last matching rule wins. The list can be filtered by action and searched.

![The Permissions tab](docs/permissions.png)

| Key | Action |
| --- | --- |
| `enter` | Edit the resource pattern |
| `ctrl+e` | Cycle the effect: allow, ask, deny |
| `ctrl+t` | Change the action |
| `ctrl+n` | Add a rule |
| `ctrl+d` | Remove a rule |
| `shift+up`, `shift+down` | Move a rule |

### MCP servers

The MCP tab lists the servers in the global file, followed by servers from other layers, which are read only. A server's form shows the command or URL, working directory, environment or headers and timeouts first, and protocol, connection sharing, Code Mode, identity and OAuth under Advanced. Environment values, headers and the OAuth client secret are never displayed; `{env:VAR}` and `{file:path}` references are shown as written. Turning a server on or off is left to OpenCode's MCP list.

"+ Add server" (`ctrl+n`) accepts any of the following:

| Input | Result |
| --- | --- |
| `@modelcontextprotocol/server-everything` | A local server run with `npx -y` |
| `mcp-server-fetch` | A choice between `npx -y` and `uvx`, and the program itself if it is on `PATH` |
| `uvx mcp-server-fetch --flag` | A local server with that command |
| `https://example.com/mcp` | A remote server |
| A JSON snippet | The server or servers it contains, in Claude Desktop, VS Code or OpenCode V1 or V2 format |

A name is suggested from the package or host. The review screen then lists the settings, with secrets masked, and the results of the checks: the name is unused, the command exists or is on `PATH`, the URL is valid, referenced environment variables are set, and no literal value looks like a credential. `ctrl+t` tests the server by connecting it for the current session only, under a separate name, and removing it afterwards; nothing is written. `enter` saves it.

![Reviewing a new MCP server](docs/mcp-add.png)

### Plugins

The Plugins tab lists the entries in `cli.json`, then those in `opencode.json`, with the title of each plugin that describes its settings.

![The Plugins tab](docs/plugins.png)

Opening an entry shows where it comes from, its version and parts, and its options. An entry that starts with `-` turns a plugin off.

"+ Add plugin" (`ctrl+n`) accepts an npm package (`opencode-foo`, `@scope/foo@1.2`), a Git repository (`github:owner/repo`) or a local folder (`~/code/my-plugin`). The file it is saved in follows the rule OpenCode's own `plugin add` uses: a package with a server or GUI part goes in `opencode.json`, whose list the TUI also loads, and a package with only a TUI part goes in `cli.json`. Packages are inspected with `npm view`, so a registry configured in `.npmrc` is used. A local folder is inspected from its `package.json` and saved in the same form as the other local entries in that file. A Git repository cannot be inspected before it is installed, so its kind is asked for. OpenCode installs npm and Git packages itself when it reloads the configuration.

Adding or removing a TUI plugin makes OpenCode restart every TUI plugin, including this one; the dialog reopens on the Plugins tab afterwards.

### Describing plugin settings

A plugin cannot write its own `cli.json` options, but it can describe them so that this dialog shows a form. The description is shared through a registry on a global symbol, keyed by the plugin's module URL:

```js
const registry = (globalThis[Symbol.for("opencode-config.plugins")] ??= new Map())
registry.set(import.meta.url, {
  version: 1,
  title: "My plugin",
  description: "Shown under the title.",
  options: [
    { key: ["enabled"], label: "Enabled", type: "boolean", default: true },
    { key: ["limit"], label: "Limit", type: "number", min: 1 },
    { key: ["mode"], label: "Mode", type: "choice", options: [{ value: "fast" }, { value: "safe" }] },
  ],
})
// In the plugin's cleanup:
registry.delete(import.meta.url)
```

Option types are `number` (with `min` and `max`), `boolean`, `string`, `list` (of strings), `choice` and `record`. A `record` holds named entries that share a set of fields, such as limits per model; `keyType: "model"` lets entries be picked from the model list. A plugin that registers nothing still shows the options already set in its entry. OpenCode restarts a plugin when its options change.

### Restore

The Restore tab lists the backups of `opencode.json`, newest first, with the top-level keys each one differs in. Backups taken before a V1 to V2 conversion are labelled. Restoring backs up the current file first, so a restore can itself be undone.

## V1 and V2 configuration

OpenCode reads V1 keys (`agent`, `mode`, `provider`, `permission`, `tools`, top-level MCP servers and others) and converts them as it loads the file. This plugin converts the file the same way before showing it, so the editors only handle V2, and writes the whole file as V2 on the first save. What OpenCode applies does not change. V1 entries that OpenCode ignores are left out. One difference is deliberate: a V1 provider `blacklist` becomes `disabled` on those models rather than being dropped, because it states which models to hide.

`/convert-config` previews the conversion without writing: the sections converted, the entries not copied and why, and the top-level keys OpenCode ignores, which are kept as written. `enter` converts the file.

## How saves work

Each save writes the whole file from the data the dialog loaded, with the edit applied, and then verifies it. The file is written to a temporary file, the current version is copied to `<file>.bak.<time>`, and the temporary file replaces it. If the backup shows that the file changed after it was loaded, for example through a hand edit or OpenCode itself, the other version is put back, the same edit is applied to it, and the result is written again. The file's permissions are kept, and new files are created with mode `0600`. The ten most recent backups are kept.

Files must be plain JSON. A file with comments or trailing commas is refused rather than rewritten without them.

## Limitations

- Only the global `opencode.json` and `cli.json` are edited. Project and managed layers are shown but not changed.
- The MCP test uses OpenCode's experimental runtime MCP API, which may change.
- `npm view` contacts the configured npm registry when a package is added.
- A package that exports code at its root is treated as a server plugin, as OpenCode does, even if it is not a plugin. OpenCode reports the failure when it tries to load it.

## Tests

```sh
node --test
```

The tests use Node's built-in test runner, run offline and need Node.js 23.6 or later for TypeScript support. The V1 to V2 conversion is compared with fixtures generated by OpenCode's own normalizer; `bun scripts/golden.ts` regenerates them from an OpenCode checkout in `../opencode` or `OPENCODE_SOURCE`. A test fails when the OpenCode sources the conversion was written from have changed since the fixtures were generated.
