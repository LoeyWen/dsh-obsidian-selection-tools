/**
 * dsh-obsidian — connect DeepSeek Harness to an Obsidian vault.
 *
 * The plugin works on the Markdown files of one configured vault. Obsidian keeps
 * every note as a plain Markdown file, so reading, searching and writing files on
 * disk is what the app itself does; `obsidian_open` additionally hands a note to
 * the running desktop app through the `obsidian://` URI scheme.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'

/** Directories that never contain notes the user wants to edit. */
const SKIP_DIRS = new Set(['.obsidian', '.trash', '.git', 'node_modules'])

/** Upper bounds that keep one call from scanning unbounded vaults. */
const MAX_SCAN_NOTES = 20000
const MAX_FILE_BYTES = 2 * 1024 * 1024
const MAX_SEARCH_MATCHES = 200

/** File extensions treated as Obsidian notes. */
const NOTE_EXTENSIONS = /\.(md|markdown)$/i

/** Settings resolved from the row config, with defaults. */
function resolveSettings(raw) {
  const config = raw && typeof raw === 'object' ? raw : {}
  const stringValue = (value, fallback) => {
    if (value === undefined || value === null) return fallback
    const text = String(value).trim()
    return text === '' ? fallback : text
  }
  return {
    vault: stringValue(config.vault, ''),
    dailyFolder: stringValue(config.dailyFolder, 'Daily'),
    dailyFormat: stringValue(config.dailyFormat, 'YYYY-MM-DD'),
    dailyTemplate: typeof config.dailyTemplate === 'string' ? config.dailyTemplate : '',
  }
}

/** Settings fields shown by the Plugins settings page, in display order. */
const CONFIG_FIELDS = {
  vault: {
    type: 'string',
    meta: { description: 'Absolute path of the vault to edit. Leave empty to use the vault Obsidian opened last.' },
  },
  dailyFolder: {
    type: 'string',
    meta: { description: 'Vault-relative folder that receives daily notes, for example Daily.' },
  },
  dailyFormat: {
    type: 'string',
    meta: { description: 'Tokens for the name of a new daily note. Supports YYYY, YY, MM, M, DD and D, for example YYYY-MM-DD. Unknown characters pass through unchanged.' },
  },
  dailyTemplate: {
    type: 'string',
    meta: { description: 'Optional Markdown template for new daily notes. {{title}}, {{date}} and {{time}} are replaced.' },
  },
}

function describeConfig() {
  return JSON.parse(JSON.stringify({
    type: 'object',
    meta: { description: 'Settings of the Obsidian vault integration' },
    dict: CONFIG_FIELDS,
  }))
}

/**
 * Settings schema read by the Host and the Plugins settings page.
 *
 * Declared as a plain Standard Schema so the bundle keeps zero value imports of
 * `@deepseek-ai/*`: the profile loader supplies those names, and every extra one
 * is another way for the plugin to fail to load.
 */
export const Config = Object.assign(describeConfig(), {
  /** Marks this plain descriptor graph as the native schema protocol the Host projects. */
  [Symbol.for('schemastery')]: true,
  toJSON() {
    return describeConfig()
  },
  '~standard': {
    version: 1,
    vendor: 'dsh-obsidian',
    validate(value) {
      try {
        return { value: resolveSettings(value) }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return { issues: [{ message }] }
      }
    },
  },
})

/** Per-user Obsidian configuration directory. */
function obsidianConfigDir() {
  const home = os.homedir()
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'obsidian')
  }
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'obsidian')
  }
  return path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), 'obsidian')
}

/**
 * Read the vault registry Obsidian itself maintains.
 * @returns {Array<{ name: string, path: string, lastOpened: number }>}
 */
function readVaultRegistry() {
  const file = path.join(obsidianConfigDir(), 'obsidian.json')
  let parsed
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return []
  }
  const vaults = parsed && typeof parsed === 'object' && parsed.vaults && typeof parsed.vaults === 'object'
    ? parsed.vaults
    : {}
  return Object.values(vaults)
    .filter((entry) => entry && typeof entry === 'object' && typeof entry.path === 'string')
    .map((entry) => ({
      name: path.basename(entry.path),
      path: path.resolve(entry.path),
      lastOpened: Number.isFinite(entry.ts) ? entry.ts : 0,
    }))
    .sort((a, b) => b.lastOpened - a.lastOpened)
}

/**
 * Resolve the vault this plugin operates on: the configured path, else the most
 * recently opened vault Obsidian knows about.
 */
function resolveVault(settings) {
  if (settings.vault) {
    const configured = path.resolve(settings.vault)
    let stat
    try {
      stat = fs.statSync(configured)
    } catch {
      throw new Error(`Configured Obsidian vault does not exist: ${configured}`)
    }
    if (!stat.isDirectory()) {
      throw new Error(`Configured Obsidian vault is not a directory: ${configured}`)
    }
    return configured
  }
  const registered = readVaultRegistry().filter((vault) => {
    try {
      return fs.statSync(vault.path).isDirectory()
    } catch {
      return false
    }
  })
  if (registered.length === 0) {
    throw new Error('No Obsidian vault is registered on this computer. Set the "Vault path" field on the plugin page (Settings → Plugins → Obsidian vault) to an absolute vault path, and run obsidian_list_vaults to see the registered vaults.')
  }
  return registered[0].path
}

/** Reject paths that would leave the vault. */
function resolveInsideVault(vault, relativePath) {
  if (typeof relativePath !== 'string' || relativePath.trim() === '') {
    throw new Error('A vault-relative path is required')
  }
  const cleaned = relativePath.trim().replace(/\\/g, '/')
  if (cleaned.split('/').some((segment) => segment === '..')) {
    throw new Error(`Path is outside the vault: ${relativePath}`)
  }
  const absolute = path.resolve(vault, cleaned)
  const relative = path.relative(vault, absolute)
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`Path is outside the vault: ${relativePath}`)
  }
  return { absolute, relative: relative.split(path.sep).join('/') }
}

/** Add the note extension when the caller omitted it. */
function asNotePath(relativePath) {
  return NOTE_EXTENSIONS.test(relativePath) ? relativePath : `${relativePath}.md`
}

/**
 * Collect note files under one directory, newest first.
 * @returns {Array<{ relative: string, absolute: string, size: number, modified: number }>}
 */
function scanNotes(vault, folder) {
  const root = folder ? resolveInsideVault(vault, folder).absolute : vault
  if (folder) {
    let stat
    try {
      stat = fs.statSync(root)
    } catch {
      stat = undefined
    }
    if (!stat || !stat.isDirectory()) throw new Error(`Folder not found in the vault: ${folder}`)
  }
  const notes = []
  const stack = [[root, '']]
  while (stack.length > 0 && notes.length < MAX_SCAN_NOTES) {
    const [directory, prefix] = stack.pop()
    let entries
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name
      const absolute = path.join(directory, entry.name)
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) stack.push([absolute, relative])
        continue
      }
      if (!entry.isFile() || !NOTE_EXTENSIONS.test(entry.name)) continue
      let stat
      try {
        stat = fs.statSync(absolute)
      } catch {
        continue
      }
      notes.push({ relative, absolute, size: stat.size, modified: stat.mtimeMs })
    }
  }
  return notes.sort((a, b) => b.modified - a.modified)
}

/** Read a UTF-8 text file, refusing binary content. */
function readTextFile(absolute) {
  const buffer = fs.readFileSync(absolute)
  if (buffer.includes(0)) {
    throw new Error(`Not a text file: ${absolute}`)
  }
  const text = buffer.toString('utf8')
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

/** Split text into lines without a trailing empty line for a final newline. */
function splitLines(text) {
  const lines = text.split(/\r\n|\n|\r/)
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

/** Apply a small subset of Obsidian's moment-style date tokens. */
function formatDate(date, pattern) {
  const pad = (value, width = 2) => String(value).padStart(width, '0')
  const tokens = {
    YYYY: String(date.getFullYear()),
    YY: String(date.getFullYear()).slice(-2),
    MM: pad(date.getMonth() + 1),
    M: String(date.getMonth() + 1),
    DD: pad(date.getDate()),
    D: String(date.getDate()),
  }
  return pattern.replace(/YYYY|YY|MM|DD|M|D/g, (token) => tokens[token] ?? token)
}

/** Convert `YYYY-MM-DD` or an offset in days to a local start-of-day date. */
function resolveDate(value, offset) {
  if (typeof value === 'string' && value.trim() !== '') {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim())
    if (!match) throw new Error(`Unsupported date: ${value}. Use YYYY-MM-DD.`)
    const year = Number(match[1])
    const month = Number(match[2])
    const day = Number(match[3])
    const date = new Date(year, month - 1, day)
    if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) {
      throw new Error(`Invalid date: ${value} is not a real calendar day.`)
    }
    return date
  }
  const date = new Date()
  date.setHours(0, 0, 0, 0)
  if (Number.isFinite(offset) && offset !== 0) date.setDate(date.getDate() + Math.trunc(offset))
  return date
}

/** Build the `obsidian://open` URI without leaving a literal space. */
function openUri(vaultName, relativePath) {
  const vault = encodeURIComponent(vaultName)
  if (!relativePath) return `obsidian://open?vault=${vault}`
  const file = relativePath.replace(/\\/g, '/').replace(/\.md$/i, '')
  return `obsidian://open?vault=${vault}&file=${encodeURIComponent(file)}`
}

/** Hand a URI to the Obsidian desktop app through the OS protocol handler. */
function launchUri(uri) {
  const [command, args] = process.platform === 'win32'
    ? ['explorer.exe', [uri]]
    : [process.platform === 'darwin' ? 'open' : 'xdg-open', [uri]]
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true })
    child.once('error', reject)
    child.once('spawn', () => {
      child.unref()
      resolve()
    })
  })
}

/** A text content block for the model-facing result. */
function textContent(text) {
  return [{ type: 'text', text }]
}

/** Build a JSON-schema object node from property definitions. */
function objectSchema(properties, required) {
  return {
    type: 'object',
    additionalProperties: false,
    properties,
    ...(required && required.length > 0 ? { required } : {}),
  }
}

/** Build the tool definitions bound to the resolved settings. */
function createTools(settings) {
  const vaultRoot = () => resolveVault(settings)

  return [
    {
      name: 'obsidian_list_vaults',
      description: 'List Obsidian vaults registered on this computer, newest first, and mark the vault this plugin currently uses. Read-only.',
      parameters: objectSchema({}, []),
      output: {
        schema: objectSchema({
          active: { type: 'string', description: 'Absolute path of the vault this plugin uses.' },
          vaults: {
            type: 'array',
            items: objectSchema({
              name: { type: 'string', description: 'Vault directory name, which Obsidian URIs use.' },
              path: { type: 'string', description: 'Absolute vault path.' },
              active: { type: 'boolean', description: 'Whether this is the active vault.' },
            }, ['name', 'path', 'active']),
          },
        }, ['active', 'vaults']),
        render: (args, value) => {
          const lines = value.vaults.map((vault) => `- ${vault.name} (${vault.path})${vault.active ? ' [active]' : ''}`)
          return textContent(value.vaults.length === 0
            ? 'No Obsidian vault is registered. Set the "Vault path" field in Settings → Plugins → Obsidian vault, or run obsidian_list_vaults to see the registered vaults.'
            : `Obsidian vaults:\n${lines.join('\n')}`)
        },
      },
      execute: async () => {
        const registered = readVaultRegistry()
        let active
        try {
          active = vaultRoot()
        } catch {
          active = ''
        }
        return {
          active,
          vaults: registered.map((vault) => ({ name: vault.name, path: vault.path, active: vault.path === active })),
        }
      },
    },
    {
      name: 'obsidian_list_notes',
      description: 'List Markdown notes in the configured Obsidian vault, newest first, optionally inside one folder. Skips Obsidian internals (.obsidian, .trash) and hidden folders. Read-only.',
      parameters: objectSchema({
        folder: { type: 'string', description: 'Vault-relative folder to list; omit for the whole vault.' },
        limit: { type: 'integer', description: 'Maximum notes to return, 1-1000. Defaults to 100.' },
      }, []),
      output: {
        schema: objectSchema({
          vault: { type: 'string' },
          notes: {
            type: 'array',
            items: objectSchema({
              path: { type: 'string', description: 'Vault-relative note path.' },
              size: { type: 'integer' },
              modified: { type: 'string', description: 'ISO-8601 modification time.' },
            }, ['path', 'size', 'modified']),
          },
          total: { type: 'integer', description: 'Notes found before the limit.' },
          truncated: { type: 'boolean' },
        }, ['vault', 'notes', 'total', 'truncated']),
        render: (args, value) => {
          if (value.notes.length === 0) return textContent(`No Markdown notes found in ${value.vault}.`)
          const lines = value.notes.map((note) => `- ${note.path} (${note.size} B, ${note.modified})`)
          return textContent(`Notes in ${value.vault} (${value.total} found):\n${lines.join('\n')}${value.truncated ? '\n… list truncated' : ''}`)
        },
      },
      execute: async (args) => {
        const vault = vaultRoot()
        const limit = Math.min(Math.max(Number.isInteger(args.limit) ? args.limit : 100, 1), 1000)
        const notes = scanNotes(vault, args.folder)
        return {
          vault,
          notes: notes.slice(0, limit).map((note) => ({
            path: note.relative,
            size: note.size,
            modified: new Date(note.modified).toISOString(),
          })),
          total: notes.length,
          truncated: notes.length > limit,
        }
      },
    },
    {
      name: 'obsidian_search',
      description: 'Search note contents in the configured Obsidian vault. Returns matching note paths with line numbers and the matching lines. Literal text by default; set regex for a regular expression. Read-only.',
      parameters: objectSchema({
        query: { type: 'string', description: 'Text or regular expression to find.' },
        folder: { type: 'string', description: 'Vault-relative folder to search; omit for the whole vault.' },
        caseSensitive: { type: 'boolean', description: 'Match case when true. Defaults to false.' },
        regex: { type: 'boolean', description: 'Treat the query as a JavaScript regular expression. Defaults to false.' },
        maxResults: { type: 'integer', description: 'Maximum matching lines to return, 1-200. Defaults to 50.' },
      }, ['query']),
      output: {
        schema: objectSchema({
          vault: { type: 'string' },
          matches: {
            type: 'array',
            items: objectSchema({
              path: { type: 'string' },
              line: { type: 'integer', description: '1-based line number.' },
              text: { type: 'string', description: 'The matching line.' },
            }, ['path', 'line', 'text']),
          },
          files: { type: 'integer', description: 'Notes containing a match.' },
          truncated: { type: 'boolean' },
        }, ['vault', 'matches', 'files', 'truncated']),
        render: (args, value) => {
          if (value.matches.length === 0) return textContent(`No matches for "${args.query}" in ${value.vault}.`)
          const lines = value.matches.map((match) => `- ${match.path}:${match.line}: ${match.text.trim()}`)
          return textContent(`Matches for "${args.query}" in ${value.vault} (${value.files} note${value.files === 1 ? '' : 's'}):\n${lines.join('\n')}${value.truncated ? '\n… results truncated' : ''}`)
        },
      },
      presentResult: (args, result) => {
        const value = result && result.value
        if (!value || !Array.isArray(value.matches)) return undefined
        const files = []
        for (const match of value.matches) {
          let file = files.find((entry) => entry.path === match.path)
          if (!file) {
            file = { path: match.path, matches: [] }
            files.push(file)
          }
          file.matches.push({ lineNumber: match.line, line: match.text })
        }
        return { card: 'search', shape: 'matches', title: `Obsidian search: ${args.query}`, files, truncated: value.truncated, total: value.matches.length }
      },
      execute: async (args) => {
        const vault = vaultRoot()
        if (typeof args.query !== 'string' || args.query === '') throw new Error('The search query is required')
        const caseSensitive = args.caseSensitive === true
        const isRegex = args.regex === true
        let pattern
        if (isRegex) {
          try {
            pattern = new RegExp(args.query, caseSensitive ? 'g' : 'gi')
          } catch (error) {
            throw new Error(`Invalid regular expression: ${error.message}`)
          }
        } else {
          const needle = caseSensitive ? args.query : args.query.toLowerCase()
          pattern = { test: (line) => (caseSensitive ? line : line.toLowerCase()).includes(needle) }
        }
        const maxResults = Math.min(Math.max(Number.isInteger(args.maxResults) ? args.maxResults : 50, 1), MAX_SEARCH_MATCHES)
        const notes = scanNotes(vault, args.folder)
        const matches = []
        for (const note of notes) {
          if (matches.length > maxResults) break
          if (note.size > MAX_FILE_BYTES) continue
          let text
          try {
            text = readTextFile(note.absolute)
          } catch {
            continue
          }
          const lines = splitLines(text)
          for (let index = 0; index < lines.length; index += 1) {
            const line = lines[index]
            let hit = false
            if (isRegex) {
              pattern.lastIndex = 0
              hit = pattern.test(line)
            } else {
              hit = pattern.test(line)
            }
            if (!hit) continue
            matches.push({ path: note.relative, line: index + 1, text: line.slice(0, 400) })
            if (matches.length > maxResults) break
          }
        }
        const truncated = matches.length > maxResults
        if (truncated) matches.length = maxResults
        const files = new Set(matches.map((match) => match.path))
        return {
          vault,
          matches,
          files: files.size,
          truncated,
        }
      },
    },
    {
      name: 'obsidian_read',
      description: 'Read one note from the configured Obsidian vault as numbered lines, with paging for long notes. Read-only.',
      parameters: objectSchema({
        path: { type: 'string', description: 'Vault-relative note path; the .md extension is optional.' },
        offset: { type: 'integer', description: 'First line to return, 1-based. Defaults to 1.' },
        limit: { type: 'integer', description: 'Maximum lines to return, 1-2000. Defaults to 200.' },
      }, ['path']),
      output: {
        schema: objectSchema({
          path: { type: 'string' },
          offset: { type: 'integer' },
          lines: {
            type: 'array',
            items: objectSchema({
              number: { type: 'integer' },
              text: { type: 'string' },
            }, ['number', 'text']),
          },
          totalLines: { type: 'integer' },
        }, ['path', 'offset', 'lines', 'totalLines']),
        render: (args, value) => {
          const body = value.lines.map((line) => `${line.number}\t${line.text}`).join('\n')
          return textContent(`${value.path} (lines ${value.offset}-${value.offset + value.lines.length - 1} of ${value.totalLines}):\n${body}`)
        },
      },
      presentResult: (args, result) => {
        const value = result && result.value
        if (!value || !Array.isArray(value.lines)) return undefined
        return { card: 'read', title: value.path, path: value.path, offset: value.offset, lines: value.lines, totalLines: value.totalLines }
      },
      execute: async (args) => {
        const vault = vaultRoot()
        const note = resolveInsideVault(vault, asNotePath(args.path))
        let text
        try {
          text = readTextFile(note.absolute)
        } catch (error) {
          if (error && error.code === 'ENOENT') throw new Error(`Note not found: ${note.relative}`)
          throw error
        }
        const all = splitLines(text)
        const offset = Math.min(Math.max(Number.isInteger(args.offset) ? args.offset : 1, 1), Math.max(all.length, 1))
        const limit = Math.min(Math.max(Number.isInteger(args.limit) ? args.limit : 200, 1), 2000)
        const slice = all.slice(offset - 1, offset - 1 + limit)
        return {
          path: note.relative,
          offset,
          lines: slice.map((line, index) => ({ number: offset + index, text: line })),
          totalLines: all.length,
        }
      },
    },
    {
      name: 'obsidian_write',
      description: 'Create, overwrite or append a Markdown note in the configured Obsidian vault. Writes to disk immediately and creates missing parent folders; Obsidian shows the change on its own. There is no undo beyond Obsidian\'s file recovery. The result names the vault that was written.',
      parameters: objectSchema({
        path: { type: 'string', description: 'Vault-relative note path; the .md extension is optional.' },
        content: { type: 'string', description: 'Full Markdown body for overwrite/create, or the appended block for append.' },
        mode: {
          type: 'string',
          enum: ['overwrite', 'append', 'create'],
          description: 'Overwrite replaces the note, append adds to its end, create fails when the note already exists. Defaults to create, the safe choice for a new note.',
        },
      }, ['path', 'content']),
      output: {
        schema: objectSchema({
          vault: { type: 'string', description: 'Absolute path of the vault that was written.' },
          path: { type: 'string' },
          mode: { type: 'string' },
          bytes: { type: 'integer' },
          lines: { type: 'integer' },
          created: { type: 'boolean' },
        }, ['vault', 'path', 'mode', 'bytes', 'lines', 'created']),
        render: (args, value) => textContent(
          `${value.created ? 'Created' : 'Updated'} ${value.path} in ${value.vault} (${value.mode}, ${value.lines} lines, ${value.bytes} bytes).`,
        ),
      },
      execute: async (args) => {
        const vault = vaultRoot()
        const note = resolveInsideVault(vault, asNotePath(args.path))
        if (typeof args.content !== 'string') throw new Error('The note content must be a string')
        const mode = args.mode === undefined ? 'create' : args.mode
        if (mode !== 'overwrite' && mode !== 'append' && mode !== 'create') {
          throw new Error(`Unsupported mode: ${String(mode)}. Use overwrite, append or create.`)
        }
        const existed = fs.existsSync(note.absolute)
        if (mode === 'create' && existed) {
          throw new Error(`Note already exists: ${note.relative}. Use overwrite or append instead.`)
        }
        if (mode === 'append' && existed) {
          let existing = readTextFile(note.absolute)
          const separator = existing === '' || existing.endsWith('\n') ? '' : '\n'
          fs.writeFileSync(note.absolute, `${existing}${separator}${args.content}`, 'utf8')
        } else {
          fs.mkdirSync(path.dirname(note.absolute), { recursive: true })
          fs.writeFileSync(note.absolute, args.content, 'utf8')
        }
        const stat = fs.statSync(note.absolute)
        return {
          vault,
          path: note.relative,
          mode,
          bytes: stat.size,
          lines: splitLines(readTextFile(note.absolute)).length,
          created: !existed,
        }
      },
    },
    {
      name: 'obsidian_open',
      description: 'Open a note, or the vault itself, in the Obsidian desktop app through the obsidian:// URI scheme. Requires Obsidian installed and the vault registered; this does not create or modify notes.',
      parameters: objectSchema({
        path: { type: 'string', description: 'Vault-relative note path to open; omit to open the vault.' },
      }, []),
      output: {
        schema: objectSchema({
          uri: { type: 'string' },
          target: { type: 'string', description: 'What was opened: the vault name or the note path.' },
        }, ['uri', 'target']),
        render: (args, value) => textContent(`Handed ${value.target} to the Obsidian desktop app (${value.uri}). If Obsidian did not come to the front, open the note from its own window.`),
      },
      execute: async (args) => {
        const vault = vaultRoot()
        let relative
        if (typeof args.path === 'string' && args.path.trim() !== '') {
          const note = resolveInsideVault(vault, asNotePath(args.path))
          if (!fs.existsSync(note.absolute)) throw new Error(`Note not found: ${note.relative}`)
          relative = note.relative
        }
        const uri = openUri(path.basename(vault), relative)
        await launchUri(uri)
        return { uri, target: relative ? `${path.basename(vault)}/${relative}` : path.basename(vault) }
      },
    },
    {
      name: 'obsidian_daily',
      description: 'Get a daily note from the configured Obsidian vault, creating it from the configured folder, name pattern and template when missing. Defaults to today; use date or offset for another day.',
      parameters: objectSchema({
        date: { type: 'string', description: 'Target day as YYYY-MM-DD. Omit for today.' },
        offset: { type: 'integer', description: 'Day offset from today when date is omitted, for example -1 for yesterday. Defaults to 0.' },
        create: { type: 'boolean', description: 'Create the note when missing. Defaults to true.' },
      }, []),
      output: {
        schema: objectSchema({
          vault: { type: 'string' },
          path: { type: 'string' },
          created: { type: 'boolean' },
          totalLines: { type: 'integer' },
          preview: { type: 'string', description: 'First part of the note body.' },
        }, ['vault', 'path', 'created', 'totalLines', 'preview']),
        render: (args, value) => textContent(
          `${value.created ? 'Created' : 'Found'} ${value.path} in ${value.vault} (${value.totalLines} lines).\n${value.preview}`,
        ),
      },
      execute: async (args) => {
        const vault = vaultRoot()
        const date = resolveDate(args.date, args.offset)
        const name = formatDate(date, settings.dailyFormat)
        const relative = `${settings.dailyFolder}/${name}.md`.replace(/\/+/g, '/')
        const note = resolveInsideVault(vault, asNotePath(relative))
        const existed = fs.existsSync(note.absolute)
        if (!existed) {
          if (args.create === false) throw new Error(`Daily note does not exist: ${note.relative}`)
          const body = settings.dailyTemplate
            .replaceAll('{{title}}', name)
            .replaceAll('{{date}}', formatDate(date, 'YYYY-MM-DD'))
            .replaceAll('{{time}}', new Date().toTimeString().slice(0, 5))
          fs.mkdirSync(path.dirname(note.absolute), { recursive: true })
          fs.writeFileSync(note.absolute, body, 'utf8')
        }
        const text = readTextFile(note.absolute)
        const lines = splitLines(text)
        return {
          vault,
          path: note.relative,
          created: !existed,
          totalLines: lines.length,
          preview: text.slice(0, 1200),
        }
      },
    },
  ]
}

/**
 * Register the Obsidian tools for this profile.
 * @param ctx - Host plugin context.
 * @param rawConfig - Row config from cordis.patch.yml.
 */
export function apply(ctx, rawConfig) {
  const settings = resolveSettings(rawConfig)
  for (const tool of createTools(settings)) {
    ctx.effect(() => ctx.tools.register(tool), `obsidian: ${tool.name}`)
  }
}

export const inject = ['tools']
