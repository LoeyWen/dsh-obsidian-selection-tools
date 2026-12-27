# dsh-obsidian

Connects DeepSeek Harness to one **Obsidian vault**. Obsidian stores every note as a plain Markdown file, so this plugin reads, searches and writes those files directly; `obsidian_open` additionally hands a note to the running Obsidian app through the `obsidian://` URI scheme.

## Tools

| Tool | Purpose |
| --- | --- |
| `obsidian_list_vaults` | List the vaults Obsidian has registered on this computer. |
| `obsidian_list_notes` | List Markdown notes, newest first, optionally inside one folder. |
| `obsidian_search` | Search note contents; returns note paths, line numbers and matching lines. |
| `obsidian_read` | Read one note as numbered lines, with paging. |
| `obsidian_write` | Create, overwrite or append a note; missing parent folders are created. `mode` defaults to `create`, which refuses to replace an existing note. |
| `obsidian_open` | Open a note — or just the vault — in the Obsidian desktop app. |
| `obsidian_daily` | Get a daily note, creating it from the configured folder, name pattern and template. |

All paths are relative to the vault root. Paths that would leave the vault are rejected. `.obsidian`, `.trash`, hidden folders and `node_modules` are never scanned.

## Configuration

Set these fields on the plugin's page under **Settings → Plugins** (`Obsidian vault`); empty fields fall back to the defaults. Saving a field reloads the plugin with the new values. With no `vault` set, the most recently opened vault in Obsidian's own registry is used, so a typical setup needs no configuration at all.

| Field | Default | Meaning |
| --- | --- | --- |
| `vault` | empty | Absolute path of the vault to use. Empty means the most recently opened vault in Obsidian's registry (`obsidian.json`). |
| `dailyFolder` | `Daily` | Vault-relative folder for daily notes. |
| `dailyFormat` | `YYYY-MM-DD` | File name pattern for daily notes. Supports `YYYY`, `YY`, `MM`, `M`, `DD`, `D`. |
| `dailyTemplate` | empty | Starting body for a new daily note. Supports `{{title}}`, `{{date}}` and `{{time}}`. |

## Examples

- "What is in my Obsidian vault?" → `obsidian_list_notes`
- "Find notes in the vault mentioning DeepSeek" → `obsidian_search`
- "Read and summarise `欢迎.md`" → `obsidian_read`
- "Append today's meeting notes to `Meetings/2026-12-04.md`" → `obsidian_write` with `mode: "append"`
- "Open my reading list in Obsidian" → `obsidian_open`
- "Show me today's daily note" → `obsidian_daily`

## Behaviour and limits

- Writes go straight to disk, so Obsidian picks them up without a restart. There is no undo in the chat; Obsidian's own file recovery is the safety net.
- Files larger than 2 MiB are skipped by `obsidian_search`; `obsidian_read` reads any size but returns at most 2000 lines per call.
- `obsidian_open` needs Obsidian installed and the vault registered with it. It only opens; it never creates notes.
- The plugin works on exactly one vault per profile. Changing `vault` reloads the plugin with the new vault.
- Disabling the plugin removes all its tools; note files stay untouched.
