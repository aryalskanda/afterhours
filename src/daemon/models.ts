// The models offered for new tasks: the ones Claude Code itself lists for this account, versions
// included (Opus 5.6 beside Opus 5.5), so a new model shows up in the bot and the apps, by its own
// name, without anyone editing config.json or updating anything. Claude Code itself is asked, with
// its SDK's `initialize` request (see ask.ts).

import type { Config } from '../shared/config'
import { answerIn, askClaudeCode } from './ask'

/** Asked again this often, whenever Claude Code's version changes, and after an account switch. */
const REFRESH_MS = 3600_000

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
  const models = answerIn(line)?.models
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

/** Asks Claude Code for its models. Null when it can't say (too old, too slow). Signed out, it names the families only. */
export function detectModels(claudePath: string, timeoutMs?: number): Promise<DetectedModel[] | null> {
  return askClaudeCode(claudePath, { subtype: 'initialize' }, modelsFromInitialize, timeoutMs)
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
 * Whether an answer names any version ("Opus 5.6"). Signed out, Claude Code only knows the
 * families ("Opus", "Fable", "Sonnet", "Haiku"): that says nothing about what there is to pick.
 */
export const hasVersions = (models: DetectedModel[]): boolean => models.some(m => /\d/.test(m.name))

/** What an earlier run kept, if it still reads as a list of models. */
function keptModels(kept: unknown): DetectedModel[] | null {
  if (!Array.isArray(kept)) return null
  const models = (kept as Partial<DetectedModel>[]).filter((m): m is DetectedModel => typeof m?.value === 'string' && typeof m.name === 'string')
  return models.length > 0 ? models : null
}

/** After a sign-in, Claude Code can take a moment to know the versions: this many more tries, this far apart. */
const TRIES = 5
const TRY_MS = 20_000

export interface ModelWatch {
  claudePath: string
  version: () => string | null
  /** Where the last full list is kept, so a restart while signed out still offers it. */
  kept: { get(): unknown; set(models: DetectedModel[]): void }
  log: (line: string) => void
  /** Tests ask something else, and don't wait as long. */
  detect?: () => Promise<DetectedModel[] | null>
  tryMs?: number
}

/**
 * Offers the list kept from before, asks now, and again every hour and when Claude Code's version
 * changes (looked at every ten minutes); an attempt that brought no versions is made again after
 * ten minutes. `refresh` asks at once (someone signed in, another account may offer other models),
 * and a few times more until there are versions. An answer without versions, or none at all, never
 * replaces a list that has them.
 */
export function watchModels(o: ModelWatch): { stop: () => void; refresh: () => Promise<void> } {
  const detect = o.detect ?? (() => detectModels(o.claudePath))
  let askedAt = 0
  let askedVersion: string | null = null
  /** The last attempt brought a full list. */
  let full = false
  let busy: Promise<void> | null = null
  let tries = 0
  let next: ReturnType<typeof setTimeout> | null = null
  let stopped = false

  const once = async () => {
    askedAt = Date.now()
    askedVersion = o.version()
    const found = await detect().catch(() => null)
    if (stopped) return
    full = found !== null && hasVersions(found)
    const has = detected?.map(value => ({ value, name: names[value] ?? value })) ?? null
    if (!found) {
      o.log(has ? 'models: Claude Code gave no list; keeping the last one' : 'models: Claude Code gave no list; offering the ones in config.json')
      return
    }
    if (!full && has && hasVersions(has)) {
      o.log('models: Claude Code named no versions (signed out?); keeping the last list')
      return
    }
    const was = has ? JSON.stringify(names) : null
    remember(found)
    if (full) o.kept.set(found)
    if (JSON.stringify(names) !== was) o.log(`models: Claude Code offers ${found.map(m => `${m.name} (${m.value})`).join(', ')}`)
  }
  const ask = () => (busy ??= once().finally(() => (busy = null)))

  const refresh = async () => {
    if (next) clearTimeout(next)
    next = null
    // One under way may have been asked before the sign-in: its answer doesn't count.
    if (busy) await busy
    await ask()
    if (full || stopped || tries <= 0) return
    tries--
    next = setTimeout(() => void refresh(), o.tryMs ?? TRY_MS)
  }

  const before = keptModels(o.kept.get())
  if (before) remember(before)
  void ask()
  const timer = setInterval(() => {
    if (!full || Date.now() - askedAt >= REFRESH_MS || o.version() !== askedVersion) void ask()
  }, 600_000)
  return {
    stop: () => {
      stopped = true
      clearInterval(timer)
      if (next) clearTimeout(next)
    },
    refresh: () => {
      tries = TRIES
      return refresh()
    },
  }
}
