// What the account has used of its limits, asked of Claude Code itself (the numbers behind its
// /usage). A running task's status line says it too, but only while the task works: when everything
// waits for a limit nothing would tell that it has been reset early (a limit reset used on
// claude.ai), and what waits would go on waiting for the time it was first given.

import type { HeldReset, LimitState, LimitWindow } from '../shared/types'
import { answerIn, askClaudeCode } from './ask'
import { formatClock, toMs } from './limits'
import type { Notice } from './notify'
import type { Store } from './store'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
/** Asked this often when nothing waits: enough for the weekly reset and for a number on a screen. */
const IDLE_MS = HOUR
/** And while something waits for a limit: in its first hour, and after that. Claude Code itself asks claude.ai once a minute at most. */
const SOON_MS = MINUTE
const LATER_MS = 5 * MINUTE
/** Not right after the stop: Claude Code may still answer with the numbers from before it. */
const SETTLE_MS = 2 * MINUTE
/** Where there are no plan limits (an API key), it asks again this often. */
const NO_PLAN_MS = 24 * HOUR
/** Stopped again this soon after going on early: the numbers don't show what stops it, so its own time counts. */
const DOUBT_MS = 30 * MINUTE
/** A weekly percentage only grows, except by a reset. */
const REFILL_PCT = 5
/** News of a weekly reset is news for this long. */
const FRESH_MS = 12 * HOUR
/** The last reminder of a limit reset that hasn't been used comes this long before it's gone. */
const LAST_CALL_MS = 24 * HOUR

/** What Claude Code gave last. Not the limits' own copy, which a status line changes too. */
const LAST = 'usage.last'
const REMINDED = 'usage.reminded'

/** What Claude Code says of the limits. `plan`: false where there are none to read (an API key, say). */
export interface UsageReading {
  plan: boolean
  fiveHour?: LimitWindow
  sevenDay?: LimitWindow
  /** Models' own weekly limits, by family ("fable"), where the account has any. */
  models: Record<string, LimitWindow>
}

/** Something waits on a limit: since its last stop, until the time it was given (null: none was), and at which limits. */
export interface LimitWait {
  since: number
  until: number | null
  window?: string
  /** The models' own limits it's at. */
  models: string[]
}

/** Tasks and other chats wait alike: the newest stop, and the first time any of them goes on by itself. */
export function bothWait(a: LimitWait | null, b: LimitWait | null): LimitWait | null {
  if (!a || !b) return a ?? b
  return {
    since: Math.max(a.since, b.since),
    until: a.until === null || b.until === null ? null : Math.min(a.until, b.until),
    window: a.window ?? b.window,
    models: [...a.models, ...b.models],
  }
}

interface RawWindow {
  utilization?: unknown
  resets_at?: unknown
}

const windowOf = (raw: unknown): LimitWindow | undefined => {
  const w = raw as RawWindow | null | undefined
  if (!w || typeof w !== 'object') return undefined
  return { usedPct: typeof w.utilization === 'number' ? w.utilization : null, resetsAt: toMs(w.resets_at) }
}

/** Claude Code's answer to `get_usage`; null when the line isn't one. */
export function usageFromAnswer(line: string): UsageReading | null {
  const a = answerIn(line)
  if (!a || typeof a.rate_limits_available !== 'boolean') return null
  const raw = a.rate_limits as Record<string, unknown> | null | undefined
  // Theirs to give, but it couldn't be had just now.
  if (a.rate_limits_available && !raw) return null
  const models: Record<string, LimitWindow> = {}
  for (const m of Array.isArray(raw?.model_scoped) ? (raw.model_scoped as (RawWindow & { display_name?: unknown })[]) : []) {
    const family = typeof m?.display_name === 'string' ? m.display_name.trim().split(/\s+/)[0]!.toLowerCase() : ''
    const w = windowOf(m)
    if (family && w) models[family] = w
  }
  return { plan: a.rate_limits_available, fiveHour: windowOf(raw?.five_hour), sevenDay: windowOf(raw?.seven_day), models }
}

/** Asks Claude Code. Without its look through this computer's conversations (`skip_behaviors`), which takes seconds. */
export function askUsage(claudePath: string): Promise<UsageReading | null> {
  return askClaudeCode(claudePath, { subtype: 'get_usage', skip_behaviors: true }, usageFromAnswer)
}

const full = (w: LimitWindow | undefined): boolean => (w?.usedPct ?? 0) >= 100

/** Whether the account can go on: no window is used up, and none of these models' own limits. */
export function hasRoom(r: UsageReading, models: string[] = []): boolean {
  const known = [r.fiveHour, r.sevenDay].filter(w => w && w.usedPct !== null)
  return known.length > 0 && !known.some(full) && models.every(m => r.models[m] !== undefined && r.models[m].usedPct !== null && !full(r.models[m]))
}

/** Whether a window has started over before its time since `was`: until then a percentage only grows. */
function early(was: LimitWindow | undefined, is: LimitWindow | undefined, now: number): boolean {
  if (was?.usedPct == null || was.resetsAt === null || is?.usedPct == null) return false
  return now < was.resetsAt - MINUTE && was.usedPct - is.usedPct >= REFILL_PCT
}

/** Whether the weekly limit has started over since then: when it was due, or before that. */
function weekOver(was: LimitWindow | undefined, is: LimitWindow | undefined, now: number): 'due' | 'early' | null {
  if (was?.usedPct == null || was.resetsAt === null || is?.usedPct == null) return null
  if (now >= was.resetsAt - MINUTE) return now - was.resetsAt < FRESH_MS ? 'due' : null
  return early(was, is, now) ? 'early' : null
}

/** The limits that started over before their time, as limit resets are called. The weekly one first: it may take the others along. */
function backEarly(was: UsageReading, is: UsageReading, now: number): string[] {
  return [
    ...(early(was.sevenDay, is.sevenDay, now) ? ['weekly'] : []),
    ...Object.keys(is.models).filter(m => early(was.models[m], is.models[m], now)),
    ...(early(was.fiveHour, is.fiveHour, now) ? ['5-hour'] : []),
  ]
}

export interface UsageDeps {
  ask: () => Promise<UsageReading | null>
  store: Pick<Store, 'kvGet' | 'kvSet' | 'kvDelete'>
  limits: () => LimitState
  /** A reading is in: it's kept with the limits. `back`: those that started over before their time since the last one ("weekly", "fable", "5-hour"). */
  read: (r: UsageReading, back: string[]) => void
  /** What waits on a limit now: tasks, the queue, your other chats. */
  waiting: () => LimitWait | null
  /** The limit is free again before its time: what waits goes on. Gives back the tasks, and how many chats. */
  goOn: () => { jobs: number[]; chats: number }
  notify: (notice: Notice) => void
  now: () => number
  log: (line: string) => void
}

export class Usage {
  private askedAt = 0
  private asking: Promise<void> | null = null
  /** Questions in a row without an answer. */
  private misses = 0
  private plan = true
  /** The stop a reading has shown a full limit for. */
  private seenFull: number | null = null
  private wentOnAt: number | null = null

  constructor(private readonly d: UsageDeps) {}

  /** Call every half minute. */
  async tick(): Promise<void> {
    this.remind()
    if (this.due()) await this.ask()
  }

  private due(): boolean {
    const now = this.d.now()
    const age = now - this.askedAt
    if (!this.plan) return age >= NO_PLAN_MS
    const wait = this.waits(now)
    // One that doesn't answer isn't asked as often.
    const often = Math.min(IDLE_MS, (wait && now - wait.since < HOUR ? SOON_MS : LATER_MS) * 2 ** Math.min(this.misses, 5))
    if (wait && now - wait.since >= SETTLE_MS && age >= often) return true
    const week = this.d.store.kvGet<UsageReading>(LAST)?.sevenDay?.resetsAt
    // The weekly limit has just started over: said now, not within the hour.
    if (week && now >= week + SETTLE_MS && this.askedAt < week + SETTLE_MS) return true
    return age >= IDLE_MS
  }

  /** What waits for a time that's still ahead. At that time itself, Claude Code or the runner goes on without this. */
  private waits(now: number): LimitWait | null {
    const w = this.d.waiting()
    return w && (w.until === null || now < w.until - MINUTE) ? w : null
  }

  /** Asks again when the numbers are older than this; resolves once they're in. For someone who's looking at them. */
  refresh(olderThan = MINUTE): Promise<void> {
    if (!this.plan || this.d.now() - this.askedAt < olderThan) return this.asking ?? Promise.resolve()
    return this.ask()
  }

  /** For a screen that shows the numbers: waits for them, but not for long. */
  async fresh(): Promise<void> {
    await Promise.race([this.refresh(), Bun.sleep(2000)])
  }

  /** Another account has limits of its own: nothing read so far says anything about them. */
  accountChanged(): void {
    this.askedAt = this.misses = 0
    this.plan = true
    this.seenFull = this.wentOnAt = null
    this.d.store.kvDelete(LAST)
  }

  private ask(): Promise<void> {
    return (this.asking ??= this.once().finally(() => (this.asking = null)))
  }

  private async once(): Promise<void> {
    this.askedAt = this.d.now()
    const r = await this.d.ask()
    if (!r) {
      if (this.misses++ === 0) this.d.log('usage: Claude Code didn’t say; what tasks report still counts')
      return
    }
    this.misses = 0
    this.plan = r.plan
    if (!r.plan) return
    const now = this.d.now()
    const was = this.d.store.kvGet<UsageReading>(LAST)
    // Still the week that has just ended: the next reading has the new one.
    const old = r.sevenDay?.resetsAt != null && r.sevenDay.resetsAt <= now
    this.d.store.kvSet(LAST, { ...r, sevenDay: old || r.sevenDay?.usedPct == null ? was?.sevenDay : r.sevenDay })
    const week = old ? null : weekOver(was?.sevenDay, r.sevenDay, now)
    this.d.read(r, was ? backEarly(was, r, now) : [])
    const went = this.goOn(r, now)
    if (!week && !went) return
    this.d.notify({
      type: 'limit_reset',
      window: week || went?.window === 'seven_day' ? 'seven_day' : 'five_hour',
      early: week !== 'due',
      left: r.sevenDay?.usedPct == null ? null : Math.max(0, 100 - Math.round(r.sevenDay.usedPct)),
      resetsAt: r.sevenDay?.resetsAt ?? null,
      jobs: went?.jobs ?? [],
      chats: went?.chats ?? 0,
    })
  }

  /** Something waits and the limit has room again before its time: it goes on. */
  private goOn(r: UsageReading, now: number): { jobs: number[]; chats: number; window?: string } | null {
    const wait = this.waits(now)
    if (!wait || now - wait.since < SETTLE_MS) return null
    if (!hasRoom(r, wait.models)) {
      this.seenFull = wait.since
      return null
    }
    // It went on early just now and was stopped again, by something these numbers don't show.
    if (this.seenFull !== wait.since && this.wentOnAt !== null && wait.since - this.wentOnAt < DOUBT_MS) return null
    this.wentOnAt = now
    this.d.log(`usage: the limit is free before its time${wait.until ? ` (${formatClock(wait.until, now)})` : ''}: 5-hour ${r.fiveHour?.usedPct ?? '?'}%, weekly ${r.sevenDay?.usedPct ?? '?'}%`)
    return { ...this.d.goOn(), window: wait.window }
  }

  /** A limit reset nobody has used is gone tomorrow: said once more. */
  private remind(): void {
    const now = this.d.now()
    const last = (this.d.limits().resets ?? []).filter(x => x.untilAt !== null && x.untilAt > now && x.untilAt - now <= LAST_CALL_MS)
    if (last.length === 0) return
    const key = last.map((x: HeldReset) => `${x.kind} ${x.until}`).join(', ')
    if (this.d.store.kvGet<string>(REMINDED) === key) return
    this.d.store.kvSet(REMINDED, key)
    this.d.notify({ type: 'reset_offer', resets: last, last: true })
  }
}
