// The models offered for new tasks: the ones Claude Code itself lists for this account, versions
// included (Opus 5.6 beside Opus 5.5), so a new model shows up in the bot and the apps, by its own
// name, without anyone editing config.json or updating anything. Claude Code is asked
// the way its SDK asks: started with no prompt, sent one `initialize` request, and stopped once it
// answers. Nothing is sent to a model, so it uses none of the limit.

import { homedir } from 'node:os'
import { cleanEnv, type Config } from '../shared/config'

/** How long Claude Code gets to answer. */
const TIMEOUT_MS = 15_000
/** Asked again this often, whenever Claude Code's version changes, and after an account switch. */
const REFRESH_MS = 3600_000

const INITIALIZE = JSON.stringify({ type: 'control_request', request_id: 'models', request: { subtype: 'initialize' } }) + '\n'

/** A model Claude Code offers: what it's called in a command ("opus", "claude-opus-5-6") and its name ("Opus 5.6"). */
export interface DetectedModel {
  value: string
  name: string
}

/**
 * The models in Claude Code's answer to `initialize`, in its order: the short names ("opus") and
 * the current versions beside them ("claude-opus-5-6"), then the older ones it keeps under "more"
 * (`overflow`), last, so whatever takes the first that fits takes a current one. Not "default"
 * (it's one of the others). Null when the line isn't that answer.
 */
export function modelsFromInitialize(line: string): DetectedModel[] | null {
  let message: unknown
  try {
    message = JSON.parse(line)
  } catch {
    return null
  }
  const m = message as { type?: unknown; response?: { subtype?: unknown; response?: { models?: unknown } } }
  if (m?.type !== 'control_response' || m.response?.subtype !== 'success') return null
  const models = m.response.response?.models
  if (!Array.isArray(models)) return null
  const found: DetectedModel[] = []
  const older: DetectedModel[] = []
  for (const x of models as { value?: unknown; displayName?: unknown; overflow?: unknown }[]) {
    const value = x?.value
    if (typeof value !== 'string' || !/^[a-z][a-z0-9.-]*(\[1m\])?$/.test(value) || value === 'default') continue
    if (found.some(f => f.value === value) || older.some(f => f.value === value)) continue
    const name = typeof x.displayName === 'string' && x.displayName.trim() ? x.displayName.trim().slice(0, 40) : labelFromId(value)
    ;(x.overflow === true ? older : found).push({ value, name })
  }
  const all = [...found, ...older]
  return all.length > 0 ? all : null
}

/**
 * A model's name worked out from what it's called, for one Claude Code hasn't named:
 * "opus" → "Opus", "claude-opus-5-6" → "Opus 5.6", "claude-opus-4-8[1m]" → "Opus 4.8 (1M)",
 * "claude-haiku-4-5-20251001" → "Haiku 4.5". Anything else stays as it is.
 */
export function labelFromId(model: string): string {
  if (/^[a-z]+$/.test(model)) return model[0]!.toUpperCase() + model.slice(1)
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(\[1m\])?$/.exec(model)
  if (!m) return model
  const family = m[1]![0]!.toUpperCase() + m[1]!.slice(1)
  return `${family} ${m[2]}${m[3] ? `.${m[3]}` : ''}${m[4] ? ' (1M)' : ''}`
}

/** Asks Claude Code for its models. Null when it can't say (too old, not signed in, too slow). */
export async function detectModels(claudePath: string, timeoutMs = TIMEOUT_MS): Promise<DetectedModel[] | null> {
  let proc: ReturnType<typeof Bun.spawn> | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    proc = Bun.spawn([claudePath, '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'], {
      cwd: homedir(),
      env: cleanEnv(),
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'ignore',
    })
    const child = proc
    // Stdin stays open: closed, Claude Code would take it as the end of the conversation and exit.
    const stdin = child.stdin as { write(data: string): unknown; flush(): unknown }
    stdin.write(INITIALIZE)
    stdin.flush()
    const answer = async (): Promise<DetectedModel[] | null> => {
      const decoder = new TextDecoder()
      let buffered = ''
      for await (const chunk of child.stdout as ReadableStream<Uint8Array>) {
        buffered += decoder.decode(chunk, { stream: true })
        let newline: number
        while ((newline = buffered.indexOf('\n')) >= 0) {
          const line = buffered.slice(0, newline)
          buffered = buffered.slice(newline + 1)
          if (line.includes('"control_response"')) return modelsFromInitialize(line)
        }
      }
      return null
    }
    // Not only a kill at the time limit: something it started can hold its output open.
    const tooSlow = new Promise<null>(done => {
      timer = setTimeout(() => done(null), timeoutMs)
    })
    return await Promise.race([answer(), tooSlow])
  } catch {
    return null
  } finally {
    if (timer) clearTimeout(timer)
    try {
      proc?.kill()
    } catch {
      // Already gone.
    }
  }
}

/** Only until Claude Code has answered (just started, or too old to say): never in place of its list. */
const UNTIL_ASKED = ['opus', 'sonnet', 'haiku']

/**
 * What's offered: Claude Code's own models first, then any added in config.json (a pinned
 * version, say), then the defaults. Until Claude Code has answered, a few it has always had.
 */
export function offeredModels(config: Pick<Config, 'models' | 'defaults'>, found: string[] | null = detected): string[] {
  return [...new Set([...(found ?? UNTIL_ASKED), ...config.models, config.defaults.model, ...(config.defaults.workModel ? [config.defaults.workModel] : [])])]
}

let detected: string[] | null = null
let names: Record<string, string> = {}

/** The names Claude Code gave its models ("claude-opus-5-6" → "Opus 5.6"); empty until it has answered. */
export function modelNames(): Record<string, string> {
  return names
}

/** The models offered and their names, as the apps are sent them. */
export function modelsForApps(config: Pick<Config, 'models' | 'defaults'>): { models: string[]; modelNames: Record<string, string> } {
  const models = offeredModels(config)
  return { models, modelNames: namesFor(models) }
}

/** What each of `models` is called, for the apps: Claude Code's name, else one worked out from it. */
export function namesFor(models: string[]): Record<string, string> {
  return Object.fromEntries(models.map(m => [m, names[m] ?? labelFromId(m)]))
}

/** For tests: what Claude Code is taken to have said (plain values get a name worked out from them). */
export function setDetectedModels(models: (string | DetectedModel)[] | null): void {
  remember(models?.map(m => (typeof m === 'string' ? { value: m, name: labelFromId(m) } : m)) ?? null)
}

function remember(models: DetectedModel[] | null): void {
  detected = models ? models.map(m => m.value) : null
  names = models ? Object.fromEntries(models.map(m => [m.value, m.name])) : {}
}

/**
 * Asks now, and again every hour and when Claude Code's version changes (`version` is asked every
 * ten minutes); `refresh` asks at once (another account may offer other models). An attempt that
 * fails keeps the last answer.
 */
export function watchModels(o: { claudePath: string; version: () => string | null; log: (line: string) => void }): { stop: () => void; refresh: () => void } {
  let askedAt = 0
  let askedVersion: string | null = null
  let busy = false
  const refresh = async () => {
    if (busy) return
    busy = true
    try {
      askedAt = Date.now()
      askedVersion = o.version()
      const found = await detectModels(o.claudePath)
      if (!found) {
        o.log(detected ? 'models: Claude Code gave no list; keeping the last one' : 'models: Claude Code gave no list; offering the ones in config.json')
        return
      }
      const was = detected ? JSON.stringify(names) : null
      remember(found)
      if (JSON.stringify(names) !== was) o.log(`models: Claude Code offers ${found.map(m => `${m.name} (${m.value})`).join(', ')}`)
    } finally {
      busy = false
    }
  }
  void refresh()
  const timer = setInterval(() => {
    if (Date.now() - askedAt >= REFRESH_MS || o.version() !== askedVersion) void refresh()
  }, 600_000)
  return { stop: () => clearInterval(timer), refresh: () => void refresh() }
}
