import type { HeldReset, LimitState, LimitWindow } from '../shared/types'
import { labelFromId, modelNames } from './models'

/** Accepts epoch seconds, epoch ms, or a date string. */
export function toMs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value < 1e12 ? value * 1000 : value
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value)
    if (Number.isFinite(n)) return toMs(n)
    const t = Date.parse(value)
    return Number.isFinite(t) ? t : null
  }
  return null
}

interface RawWindow {
  used_percentage?: unknown
  resets_at?: unknown
}

function toWindow(raw: unknown): LimitWindow | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const w = raw as RawWindow
  return {
    usedPct: typeof w.used_percentage === 'number' ? w.used_percentage : null,
    resetsAt: toMs(w.resets_at),
  }
}

/**
 * The limits as they stand now. A window whose reset has passed since the last reading has started
 * over, at a usage nobody has read yet: it shows as unknown rather than at its old percentage.
 */
export function currentLimits(l: LimitState, now: number): LimitState {
  const fresh = (w: LimitWindow | undefined): LimitWindow | undefined => (w && w.resetsAt !== null && w.resetsAt <= now ? { usedPct: null, resetsAt: null } : w)
  const models = Object.fromEntries(Object.entries(l.models ?? {}).filter(([, at]) => at > now))
  const resets = l.resets?.filter(r => r.untilAt === null || r.untilAt > now)
  return { ...l, fiveHour: fresh(l.fiveHour), sevenDay: fresh(l.sevenDay), ...(l.models ? { models } : {}), ...(resets ? { resets } : {}) }
}

/** Words that name the account's own limits, not a model's: "your session limit", "your weekly limit". */
const ACCOUNT_LIMITS = new Set(['session', 'usage', 'weekly', 'daily', 'monthly', 'hourly', 'rate', 'plan', 'extra', 'spend', 'spending', 'org', 'organization', 'team'])

/**
 * The model a usage-limit message is about, when the limit is that model's own ("You've hit your
 * Fable limit", "your Opus weekly limit"), lower case; null for the account's limits (5-hour,
 * weekly). Other models can still be used meanwhile.
 */
export function modelLimit(text: string): string | null {
  const m = /\bhit your ([A-Za-z]+)(?: weekly| 5-hour| daily)? limit\b/i.exec(text)
  const name = m?.[1]?.toLowerCase()
  return name && !ACCOUNT_LIMITS.has(name) ? name : null
}

/** The family a model name belongs to, as limits name it: "claude-opus-4-8[1m]" → "opus". */
export function modelFamily(model: string): string {
  const bare = model.toLowerCase().replace(/\[.*\]$/, '')
  const m = /^claude-([a-z]+)/.exec(bare)
  return m ? m[1]! : bare
}

/** Whether a model is at its own limit now. */
export function modelLimited(l: LimitState, model: string, now: number): number | null {
  const at = l.models?.[modelFamily(model)]
  return at && at > now ? at : null
}

/**
 * The model to carry on with when `current` is at its limit: the task's other model (plan or
 * work), then your default model, then Claude Code's own list in its order, skipping any model at
 * its limit. Null when every one is.
 */
export function fallbackModel(o: { current: string; other?: string | null; preferred: string; offered: string[]; limits: LimitState; now: number }): string | null {
  const from = modelFamily(o.current)
  const candidates = [o.other, o.preferred, ...o.offered].filter((m): m is string => Boolean(m))
  return candidates.find(m => modelFamily(m) !== from && !modelLimited(o.limits, m, o.now)) ?? null
}

/** Reads the `rate_limits` block Claude Code passes to the status line command. */
export function windowsFromStatusline(rateLimits: unknown): Pick<LimitState, 'fiveHour' | 'sevenDay'> {
  const rl = (rateLimits ?? {}) as { five_hour?: unknown; seven_day?: unknown }
  return { fiveHour: toWindow(rl.five_hour), sevenDay: toWindow(rl.seven_day) }
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']

function offsetMs(timeZone: string, utcMs: number): number {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
      .formatToParts(new Date(utcMs))
      .map(p => [p.type, p.value]),
  )
  const asUtc = Date.UTC(+parts.year!, +parts.month! - 1, +parts.day!, +parts.hour! % 24, +parts.minute!, +parts.second!)
  return asUtc - Math.floor(utcMs / 1000) * 1000
}

/** Converts a wall-clock time in `timeZone` to epoch ms (month is 0-based). */
export function wallToUtc(timeZone: string, y: number, month: number, d: number, h: number, min: number): number {
  const guess = Date.UTC(y, month, d, h, min)
  let utc = guess - offsetMs(timeZone, guess)
  const corrected = guess - offsetMs(timeZone, utc)
  if (corrected !== utc) utc = corrected
  return utc
}

function wallDate(timeZone: string, utcMs: number): { y: number; month: number; d: number; weekday: number } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: 'numeric', day: 'numeric', weekday: 'short' })
      .formatToParts(new Date(utcMs))
      .map(p => [p.type, p.value]),
  )
  return {
    y: +parts.year!,
    month: +parts.month! - 1,
    d: +parts.day!,
    weekday: WEEKDAYS.indexOf(parts.weekday!.slice(0, 3).toLowerCase()),
  }
}

function validZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone })
    return true
  } catch {
    return false
  }
}

const DAY = 24 * 60 * 60 * 1000

/**
 * Finds the reset time in a usage-limit message such as
 * "You've hit your session limit · resets 3:30pm (America/New_York)".
 */
export function parseResetText(text: string, now: number, localZone = Intl.DateTimeFormat().resolvedOptions().timeZone): number | null {
  const m = /\bresets?\s+(?:at\s+|on\s+)?([^·\n]+)/i.exec(text)
  if (!m?.[1]) return null
  let rest = m[1].trim()

  let zone = localZone
  const zm = /\(([A-Za-z]+(?:\/[A-Za-z0-9_+-]+)+|UTC|GMT)\)/.exec(rest)
  if (zm?.[1] && validZone(zm[1])) {
    zone = zm[1]
    rest = rest.replace(zm[0], '').trim()
  }

  const rel = /^in\s+(?:(\d+)\s*d(?:ays?)?\s*)?(?:(\d+)\s*h(?:ours?|rs?)?\s*)?(?:(\d+)\s*m(?:in(?:utes?|s)?)?)?/i.exec(rest)
  if (rel && (rel[1] || rel[2] || rel[3])) {
    return now + ((+(rel[1] ?? 0) * 24 + +(rel[2] ?? 0)) * 60 + +(rel[3] ?? 0)) * 60 * 1000
  }

  const iso = /(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::\d{2})?\s*(UTC|Z)?/i.exec(rest)
  if (iso) {
    const z = iso[6] ? 'UTC' : zone
    return wallToUtc(z, +iso[1]!, +iso[2]! - 1, +iso[3]!, +iso[4]!, +iso[5]!)
  }

  const time = /(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b|(\d{1,2}):(\d{2})/i.exec(rest)
  if (!time) return null
  let hour: number
  let minute: number
  if (time[3]) {
    hour = (+time[1]! % 12) + (time[3].toLowerCase() === 'pm' ? 12 : 0)
    minute = +(time[2] ?? 0)
  } else {
    hour = +time[4]!
    minute = +time[5]!
  }
  if (hour > 23 || minute > 59) return null

  const before = rest.slice(0, time.index).toLowerCase()
  const today = wallDate(zone, now)
  const monthDay = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})/.exec(before)
  if (monthDay) {
    const month = MONTHS.indexOf(monthDay[1]!)
    let at = wallToUtc(zone, today.y, month, +monthDay[2]!, hour, minute)
    if (at < now - DAY) at = wallToUtc(zone, today.y + 1, month, +monthDay[2]!, hour, minute)
    return at
  }

  let at = wallToUtc(zone, today.y, today.month, today.d, hour, minute)
  const weekday = /\b(sun|mon|tue|wed|thu|fri|sat)[a-z]*/.exec(before)
  if (weekday) {
    let days = (WEEKDAYS.indexOf(weekday[1]!) - today.weekday + 7) % 7
    if (days === 0 && at <= now) days = 7
    return wallToUtc(zone, today.y, today.month, today.d + days, hour, minute)
  }
  if (/\btomorrow\b/.test(before)) return wallToUtc(zone, today.y, today.month, today.d + 1, hour, minute)
  if (at <= now) at = wallToUtc(zone, today.y, today.month, today.d + 1, hour, minute)
  return at
}

export interface ResetPick {
  at: number | null
  source: 'message' | 'status line' | 'unknown'
  /** 'five_hour', 'seven_day', or 'model:<name>' for one model's own limit. */
  window?: string
}

/**
 * When will a usage-limit stop clear? Prefers the status line's exact timestamps for an
 * exhausted window, then the text of the error, otherwise unknown.
 */
export function pickResetTime(state: LimitState, failureText: string, now: number): ResetPick {
  const exhausted: { window: 'five_hour' | 'seven_day'; at: number }[] = []
  const windows: ['five_hour' | 'seven_day', LimitWindow | undefined][] = [
    ['five_hour', state.fiveHour],
    ['seven_day', state.sevenDay],
  ]
  for (const [window, w] of windows) {
    if (w?.resetsAt && w.resetsAt > now && (w.usedPct ?? 0) >= 100) exhausted.push({ window, at: w.resetsAt })
  }
  if (exhausted.length > 0) {
    const latest = exhausted.reduce((a, b) => (b.at > a.at ? b : a))
    return { at: latest.at, source: 'status line', window: latest.window }
  }
  const fromText = parseResetText(failureText, now)
  if (fromText && fromText > now - 60_000) {
    const model = modelLimit(failureText)
    const window = model ? `model:${model}` : /week|7-day|seven/i.test(failureText) ? 'seven_day' : 'five_hour'
    return { at: fromText, source: 'message', window }
  }
  return { at: null, source: 'unknown' }
}

/** A window this full is the one a grace allowance was given for: its reading trails a little. */
const NEARLY_FULL = 90

/**
 * When a task that was told to wrap up at a limit (at `toldAt`) can go on. There's no error text to
 * read then, and the status line may still say 99%: it's the fullest window's reset. When that has
 * passed, or nothing is near its limit any more, it's now.
 */
export function pickWrapUpReset(state: LimitState, toldAt: number, now: number): ResetPick {
  const windows = (
    [
      ['five_hour', state.fiveHour],
      ['seven_day', state.sevenDay],
    ] as const
  ).flatMap(([window, w]) => (w?.usedPct != null && w.resetsAt !== null && w.resetsAt > toldAt ? [{ window, used: w.usedPct, at: w.resetsAt }] : []))
  if (windows.length === 0) return { at: null, source: 'unknown' }
  const full = windows.filter(w => w.used >= NEARLY_FULL)
  if (full.length === 0) return { at: now, source: 'status line' }
  // Both at 100%: it's over when the later one is. Else the fuller one is the one that was reached.
  const hit = full.reduce((a, b) => (Math.min(b.used, 100) > Math.min(a.used, 100) || (b.used >= 100 && a.used >= 100 && b.at > a.at) ? b : a))
  return { at: Math.max(hit.at, now), source: 'status line', window: hit.window }
}

/** A limit that was reset early: Claude Code gets this long to go on by itself before it's told to. */
export const EARLY_GRACE_MS = 30_000

// --- limit resets an account holds ----------------------------------------------------------------

/** Where they're used, once: Settings → Usage on claude.ai, or in the Claude app. */
export const RESET_URL = 'https://claude.ai/settings/usage'

/** "weekly reset", "5-hour resets", "Fable limit reset", or only "reset". */
const RESET = String.raw`(?:(5-hour|five-hour|weekly|limit|[A-Z][a-z]+)(?: limit)? )?resets?`
const DATE = '(.{1,40})'
/** An option of its menu at a limit: "2. Use a weekly reset (1 left, until Jan 5)". */
const OPTION = new RegExp(String.raw`^(?:[❯›>]\s*)?(?:\d+\.\s*)?Use an? ${RESET} \((\d+) left, until ([^)]{1,40})\)`)
/** Its hints: "/limit-reset to use your weekly reset · 1 left · use by Jan 5", "1 weekly reset left · use by Jan 5". */
const HINT = new RegExp(String.raw`^/limit-reset to use your ${RESET} · (\d+) left · use by ${DATE}$`)
const HELD = new RegExp(String.raw`^(?:/limit-reset · )?(\d+ [^·]{1,80}?)(?: left)? · (?:use by|first expires) ${DATE}$`)
const COUNTED = new RegExp(String.raw`^(\d+) ${RESET}$`)

/**
 * The limit resets Claude Code says the account can still use. It names them nowhere but on its own
 * screen, so that's where they're read: in its menu at a limit, and in a hint below the prompt.
 */
export function resetsOnScreen(screen: string, now: number): HeldReset[] {
  const found = new Map<string, HeldReset>()
  const add = (name: string | undefined, left: string, until: string) => {
    const kind = !name || name === 'limit' ? '' : name.replace('five-hour', '5-hour')
    if (Number(left) > 0) found.set(kind, { kind, left: Number(left), until: until.trim(), untilAt: expiryAt(until, now) })
  }
  // Things side by side on a line are far apart, and a border may stand around them.
  for (const part of screen.split('\n').flatMap(l => l.replace(/[│┃|]/g, '  ').split(/\s{2,}/))) {
    const one = OPTION.exec(part) ?? HINT.exec(part)
    if (one) {
      add(one[1], one[2]!, one[3]!)
      continue
    }
    const held = HELD.exec(part)
    const each = held?.[1]!.split(/, | and /).map(x => COUNTED.exec(x)) ?? []
    if (held && each.every(Boolean)) for (const m of each) add(m![2], m![1]!, held[2]!)
  }
  return [...found.values()]
}

/** "Jan 5" (all of that day), "Jan 5 at 1:45am": when that is. */
export function expiryAt(text: string, now: number, localZone = Intl.DateTimeFormat().resolvedOptions().timeZone): number | null {
  const at = parseResetText(`resets ${text}`, now, localZone)
  if (at) return at
  const m = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})\b/i.exec(text)
  if (!m) return null
  const month = MONTHS.indexOf(m[1]!.toLowerCase())
  const year = wallDate(localZone, now).y
  const end = (y: number) => wallToUtc(localZone, y, month, Number(m[2]), 23, 59)
  return end(year) < now - DAY ? end(year + 1) : end(year)
}

/** "1 weekly limit reset", "2 limit resets". */
export function heldLabel(r: Pick<HeldReset, 'kind' | 'left'>): string {
  return `${r.left} ${r.kind ? `${r.kind} ` : ''}limit reset${r.left === 1 ? '' : 's'}`
}

/** All of them in a sentence's middle: "1 weekly limit reset (use it by Jan 5)". */
export function heldText(resets: HeldReset[]): string {
  return resets.map(r => `${heldLabel(r)}${r.until ? ` (use ${r.left === 1 ? 'it' : 'them'} by ${r.until})` : ''}`).join(' and ')
}

/** What's left of them after one was used. `back`: the limits that started over before their time ("weekly", "fable"), the likeliest first. */
export function withoutUsed(resets: HeldReset[], back: string[]): HeldReset[] {
  const used = back.map(kind => resets.find(r => r.kind.toLowerCase() === kind)).find(Boolean) ?? (back.length > 0 ? resets.find(r => !r.kind) : undefined)
  return resets.flatMap(r => (r !== used ? [r] : r.left > 1 ? [{ ...r, left: r.left - 1 }] : []))
}

export function formatClock(ms: number, now: number, timeZone?: string): string {
  const time = new Intl.DateTimeFormat('en-US', { timeZone, hour: 'numeric', minute: '2-digit' }).format(new Date(ms))
  const zone = timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone
  const a = wallDate(zone, ms)
  const b = wallDate(zone, now)
  if (a.y === b.y && a.month === b.month && a.d === b.d) return time
  if (ms - now < 6 * DAY) {
    const day = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short' }).format(new Date(ms))
    return `${day} ${time}`
  }
  const date = new Intl.DateTimeFormat('en-US', { timeZone, month: 'short', day: 'numeric' }).format(new Date(ms))
  return `${date}, ${time}`
}

export function windowLabel(window: string | undefined): string {
  // A family's limit ("fable"): every Fable model shares it, so no version.
  if (window?.startsWith('model:')) return `${labelFromId(window.slice(6))} limit`
  return window === 'seven_day' ? 'weekly limit' : '5-hour limit'
}

/**
 * A model as people read it: the name Claude Code gives it ("opus" → "Opus 5.5",
 * "claude-opus-5-6" → "Opus 5.6"), else one worked out from what it's called.
 */
export function modelLabel(model: string): string {
  return modelNames()[model] ?? labelFromId(model)
}

/** A kind of model ("Opus") and its versions, newest first. */
export interface ModelFamily {
  family: string
  /** "Opus". */
  label: string
  /** What picking the family picks: Claude Code's own ("opus", which moves on with new versions), else its newest. */
  model: string
  versions: { model: string; label: string }[]
}

/** A name's version as numbers, for sorting: "Opus 4.8 (1M)" → [4, 8]. None (not known yet) sorts first. */
function versionOf(name: string): [number, number] {
  const m = /(\d+)(?:\.(\d+))?/.exec(name.replace(/\(1M\)/, ''))
  return m ? [Number(m[1]), Number(m[2] ?? 0)] : [Infinity, 0]
}

/**
 * The models by family, in the order they're offered: Opus with 5.6, 5.5, 5…, then Sonnet, and any
 * new family by itself. Two that are the same version ("opus" while it is 5.6, and a pinned
 * "claude-opus-5-6") show once: as the `chosen` one, else as Claude Code's own.
 */
export function modelFamilies(models: string[], chosen?: string | null): ModelFamily[] {
  const by = new Map<string, string[]>()
  for (const m of new Set(models)) by.set(modelFamily(m), [...(by.get(modelFamily(m)) ?? []), m])
  return [...by].map(([family, all]) => {
    const label = labelFromId(family)
    const sorted = all
      .map(model => ({ model, name: modelLabel(model) }))
      .sort((a, b) => {
        const [x, y] = [versionOf(a.name), versionOf(b.name)]
        return (x[0] === y[0] ? 0 : y[0] - x[0]) || y[1] - x[1] || a.name.length - b.name.length || Number(b.model === family) - Number(a.model === family)
      })
      .map(({ model, name }) => ({ model, label: name === label ? 'Latest' : name.startsWith(`${label} `) ? name.slice(label.length + 1) : name }))
    const versions = sorted.filter(v => {
      const same = sorted.filter(o => o.label === v.label)
      return v === (same.find(o => o.model === chosen) ?? same[0])
    })
    return { family, label, model: all.includes(family) ? family : sorted[0]!.model, versions }
  })
}
