import { afterAll, describe, expect, test } from 'bun:test'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { formatNotice, type Notice } from '../src/daemon/notify'
import { Store } from '../src/daemon/store'
import { askUsage, bothWait, hasRoom, Usage, usageFromAnswer, type LimitWait, type UsageReading } from '../src/daemon/usage'
import type { LimitState, LimitWindow } from '../src/shared/types'

const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
const START = Date.UTC(2026, 9, 14, 9, 0)

/** Claude Code's answer to `get_usage`, as it writes it. */
const answer = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    type: 'control_response',
    response: {
      subtype: 'success',
      request_id: 'get_usage',
      response: {
        subscription_type: 'max',
        rate_limits_available: true,
        rate_limits: {
          five_hour: { utilization: 12, utilization_precise: 12.4, resets_at: '2026-10-14T12:00:00Z' },
          seven_day: { utilization: 63, resets_at: '2026-10-18T09:00:00Z' },
          model_scoped: [{ display_name: 'Fable 5', utilization: 100, resets_at: '2026-10-18T09:00:00Z' }],
        },
        ...over,
      },
    },
  })

describe('what Claude Code answers', () => {
  test('the percentages and reset times, a model’s own limit included', () => {
    expect(usageFromAnswer(answer())).toEqual({
      plan: true,
      fiveHour: { usedPct: 12, resetsAt: Date.UTC(2026, 9, 14, 12) },
      sevenDay: { usedPct: 63, resetsAt: Date.UTC(2026, 9, 18, 9) },
      models: { fable: { usedPct: 100, resetsAt: Date.UTC(2026, 9, 18, 9) } },
    })
  })

  test('without a plan’s limits, without numbers just now, and anything else', () => {
    expect(usageFromAnswer(answer({ rate_limits_available: false, rate_limits: null }))).toEqual({ plan: false, fiveHour: undefined, sevenDay: undefined, models: {} })
    expect(usageFromAnswer(answer({ rate_limits: null }))).toBeNull()
    expect(usageFromAnswer(JSON.stringify({ type: 'control_response', response: { subtype: 'error', error: 'Unknown request' } }))).toBeNull()
    expect(usageFromAnswer('not json')).toBeNull()
  })

  test('there’s room only when no window is used up, nor the limit of a model that waits', () => {
    const w = (usedPct: number | null): LimitWindow => ({ usedPct, resetsAt: null })
    const r = (five: number | null, week: number | null, models: Record<string, number> = {}): UsageReading => ({ plan: true, fiveHour: w(five), sevenDay: w(week), models: Object.fromEntries(Object.entries(models).map(([m, p]) => [m, w(p)])) })
    expect(hasRoom(r(0, 90))).toBe(true)
    expect(hasRoom(r(100, 90))).toBe(false)
    expect(hasRoom(r(3, 100))).toBe(false)
    expect(hasRoom(r(null, null))).toBe(false)
    expect(hasRoom(r(0, 10, { fable: 100 }))).toBe(true)
    expect(hasRoom(r(0, 10, { fable: 100 }), ['fable'])).toBe(false)
    expect(hasRoom(r(0, 10), ['fable'])).toBe(false)
    expect(hasRoom(r(0, 10, { fable: 0 }), ['fable'])).toBe(true)
  })

  test('tasks and other chats that wait: from the last stop, until the first goes on by itself', () => {
    const a: LimitWait = { since: 5, until: 100, window: 'seven_day', models: ['fable'] }
    expect(bothWait(a, null)).toBe(a)
    expect(bothWait(null, null)).toBeNull()
    expect(bothWait(a, { since: 9, until: 60, models: [] })).toEqual({ since: 9, until: 60, window: 'seven_day', models: ['fable'] })
    expect(bothWait(a, { since: 1, until: null, models: [] })!.until).toBeNull()
  })
})

// A `claude` that answers the question as Claude Code does (the script says how: a shebang, so not on Windows).
describe.skipIf(process.platform === 'win32')('asking it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cq-usage-'))
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  test('one question on its input, without your hooks and MCP servers, and it is stopped once it has answered', async () => {
    const claude = join(dir, 'claude')
    const seen = join(dir, 'seen')
    writeFileSync(claude, `#!/bin/sh\nread -r line\nprintf '%s\\n%s\\n' "$*" "$line" > '${seen}'\necho '{"type":"system"}'\necho '${answer()}'\nsleep 60\n`)
    chmodSync(claude, 0o755)
    const began = Date.now()
    expect((await askUsage(claude))?.sevenDay?.usedPct).toBe(63)
    expect(Date.now() - began).toBeLessThan(10_000)
    const [args, line] = (await Bun.file(seen).text()).split('\n')
    expect(args).toContain('--settings {"disableAllHooks":true} --strict-mcp-config')
    expect(JSON.parse(line!)).toMatchObject({ type: 'control_request', request: { subtype: 'get_usage', skip_behaviors: true } })
    expect(await askUsage(join(dir, 'missing'))).toBeNull()
  })
})

/** An account with limits, something that may wait on them, and a clock tests move. */
function setup(o: { five?: number; week?: number } = {}) {
  let now = START
  const store = new Store(':memory:')
  let five: LimitWindow = { usedPct: o.five ?? 20, resetsAt: START + 3 * HOUR }
  let week: LimitWindow = { usedPct: o.week ?? 40, resetsAt: START + 4 * DAY }
  let models: Record<string, LimitWindow> = {}
  let plan = true
  let answers = true
  let wait: LimitWait | null = null
  let limits: LimitState = {}
  let asked = 0
  const reads: UsageReading[] = []
  const back: string[][] = []
  const notices: Notice[] = []
  const went: number[] = []
  const usage = new Usage({
    ask: async () => {
      asked++
      return answers ? { plan, fiveHour: five, sevenDay: week, models } : null
    },
    store,
    limits: () => limits,
    read: (r, early) => {
      reads.push(r)
      if (early.length > 0) back.push(early)
    },
    waiting: () => wait,
    goOn: () => {
      went.push(now)
      wait = null
      return { jobs: [12], chats: 1 }
    },
    notify: n => notices.push(n),
    now: () => now,
    log: () => {},
  })
  return {
    usage,
    store,
    reads,
    /** The limits that came back early, each time one did. */
    back,
    notices,
    went,
    get asked() {
      return asked
    },
    now: () => now,
    set: (v: { five?: Partial<LimitWindow>; week?: Partial<LimitWindow>; models?: Record<string, LimitWindow>; plan?: boolean; answers?: boolean; limits?: LimitState }) => {
      five = { ...five, ...v.five }
      week = { ...week, ...v.week }
      models = v.models ?? models
      plan = v.plan ?? plan
      answers = v.answers ?? answers
      limits = v.limits ?? limits
    },
    /** Something is stopped by a limit now, until `until`. */
    stop: (until: number | null, over: Partial<LimitWait> = {}) => void (wait = { since: now, until, window: 'seven_day', models: [], ...over }),
    /** Time passes, with a look every half minute, as the daemon does it. */
    pass: async (ms: number) => {
      for (const end = now + ms; now < end; ) {
        now += Math.min(30_000, end - now)
        await usage.tick()
      }
    },
  }
}

describe('a limit that is reset before its time', () => {
  test('what waited goes on within minutes, and you hear that it does', async () => {
    const h = setup({ week: 97 })
    await h.pass(MIN)
    h.set({ week: { usedPct: 100 } })
    h.stop(START + 4 * DAY)
    await h.pass(20 * MIN)
    expect(h.went).toEqual([])
    expect(h.notices).toEqual([])
    // You use a limit reset on claude.ai.
    h.set({ week: { usedPct: 0 } })
    const used = h.now()
    await h.pass(10 * MIN)
    expect(h.went).toHaveLength(1)
    expect(h.went[0]! - used).toBeLessThanOrEqual(MIN)
    expect(h.notices).toEqual([{ type: 'limit_reset', window: 'seven_day', early: true, left: 100, resetsAt: START + 4 * DAY, jobs: [12], chats: 1 }])
    expect(formatNotice(h.notices[0]!, {}, h.now())).toBe('🔋 Your weekly limit was reset early: 100% of it is there. #12 and your other chat go on.')
  })

  test('the 5-hour one too, though the week goes on as it was', async () => {
    const h = setup({ five: 100 })
    await h.pass(MIN)
    h.stop(START + 3 * HOUR, { window: 'five_hour' })
    await h.pass(5 * MIN)
    h.set({ five: { usedPct: 0, resetsAt: h.now() + 5 * HOUR } })
    await h.pass(2 * MIN)
    expect(h.went).toHaveLength(1)
    expect(h.notices).toMatchObject([{ type: 'limit_reset', window: 'five_hour', early: true }])
    expect(formatNotice(h.notices[0]!, {}, h.now())).toBe('🔋 Your 5-hour limit was reset early. #12 and your other chat go on.')
  })

  test('hours later it is still noticed, asking less often', async () => {
    const h = setup({ five: 100 })
    h.stop(START + 3 * DAY)
    await h.pass(HOUR)
    const first = h.asked
    expect(first).toBeGreaterThan(50)
    await h.pass(HOUR)
    expect(h.asked - first).toBeLessThanOrEqual(13)
    h.set({ five: { usedPct: 0 } })
    await h.pass(6 * MIN)
    expect(h.went).toHaveLength(1)
  })

  test('not on the numbers from before the stop, not for a model that is still at its own limit, and not at the time it was given', async () => {
    const h = setup({ five: 20 })
    // Claude Code still says what was true a moment ago.
    h.stop(START + HOUR)
    await h.pass(90_000)
    expect(h.went).toEqual([])
    h.set({ five: { usedPct: 100 } })
    await h.pass(57 * MIN)
    // The last minute before its time is the runner's.
    h.set({ five: { usedPct: 0 } })
    await h.pass(2 * MIN)
    expect(h.went).toEqual([])

    const model = setup()
    model.set({ models: { fable: { usedPct: 100, resetsAt: null } } })
    model.stop(START + 3 * DAY, { models: ['fable'] })
    await model.pass(10 * MIN)
    expect(model.went).toEqual([])
    model.set({ models: { fable: { usedPct: 0, resetsAt: null } } })
    await model.pass(MIN)
    expect(model.went).toHaveLength(1)
  })

  test('stopped again right after, by something the numbers don’t show: it waits for its time', async () => {
    const h = setup()
    h.stop(START + 5 * HOUR)
    await h.pass(3 * MIN)
    expect(h.went).toHaveLength(1)
    h.stop(START + 5 * HOUR)
    await h.pass(2 * HOUR)
    expect(h.went).toHaveLength(1)
    // Later a limit is seen full, so the numbers count again.
    h.set({ five: { usedPct: 100 } })
    await h.pass(10 * MIN)
    h.set({ five: { usedPct: 0 } })
    await h.pass(10 * MIN)
    expect(h.went).toHaveLength(2)
  })
})

describe('news of the weekly limit', () => {
  test('started over when it was due: said within minutes, once, with nothing waiting', async () => {
    const h = setup({ week: 80 })
    await h.pass(4 * DAY)
    expect(h.notices).toEqual([])
    h.set({ week: { usedPct: 1, resetsAt: START + 11 * DAY } })
    await h.pass(3 * MIN)
    expect(h.notices).toEqual([{ type: 'limit_reset', window: 'seven_day', early: false, left: 99, resetsAt: START + 11 * DAY, jobs: [], chats: 0 }])
    expect(formatNotice(h.notices[0]!, {}, h.now())).toStartWith('🔋 Your weekly limit has reset: 99% of it is there. The next reset is ')
    await h.pass(DAY)
    expect(h.notices).toHaveLength(1)
  })

  test('reset early with nothing waiting: said within the hour; a small correction isn’t news', async () => {
    const h = setup({ week: 70 })
    await h.pass(MIN)
    h.set({ week: { usedPct: 67 } })
    await h.pass(HOUR)
    expect(h.notices).toEqual([])
    h.set({ week: { usedPct: 0 } })
    await h.pass(HOUR)
    expect(h.notices).toMatchObject([{ type: 'limit_reset', window: 'seven_day', early: true, left: 100, jobs: [], chats: 0 }])
  })

  test('the computer was off for days: a reset that long ago isn’t news', async () => {
    const h = setup({ week: 80 })
    await h.pass(MIN)
    h.set({ week: { usedPct: 5, resetsAt: START + 11 * DAY } })
    // Off, and then on again two days after the reset.
    const store = h.store
    expect(h.reads.at(-1)!.sevenDay!.usedPct).toBe(80)
    let now = START + 6 * DAY
    const notices: Notice[] = []
    const later = new Usage({ ask: async () => ({ plan: true, fiveHour: { usedPct: 0, resetsAt: null }, sevenDay: { usedPct: 5, resetsAt: START + 11 * DAY }, models: {} }), store, limits: () => ({}), read: () => {}, waiting: () => null, goOn: () => ({ jobs: [], chats: 0 }), notify: n => notices.push(n), now: () => (now += 1), log: () => {} })
    await later.tick()
    expect(notices).toEqual([])
  })

  test('another account’s numbers aren’t a reset', async () => {
    const h = setup({ week: 90 })
    await h.pass(MIN)
    h.usage.accountChanged()
    h.set({ week: { usedPct: 3 } })
    await h.pass(2 * MIN)
    expect(h.reads.at(-1)!.sevenDay!.usedPct).toBe(3)
    expect(h.notices).toEqual([])
  })
})

describe('how often it asks', () => {
  test('about once an hour with nothing waiting, and once for a screen that shows the numbers', async () => {
    const h = setup()
    await h.pass(6 * HOUR)
    expect(h.asked).toBeGreaterThanOrEqual(6)
    expect(h.asked).toBeLessThanOrEqual(7)
    await h.pass(5 * MIN)
    const before = h.asked
    await Promise.all([h.usage.refresh(), h.usage.refresh(), h.usage.fresh()])
    expect(h.asked).toBe(before + 1)
    // Asked a moment ago: that's still good.
    await h.usage.refresh()
    expect(h.asked).toBe(before + 1)
  })

  test('no answer: it asks less and less often, and goes on once there is one', async () => {
    const h = setup({ five: 100 })
    h.set({ answers: false })
    h.stop(START + 3 * DAY)
    await h.pass(HOUR)
    expect(h.asked).toBeLessThan(10)
    expect(h.reads).toEqual([])
    h.set({ answers: true, five: { usedPct: 0 } })
    await h.pass(HOUR)
    expect(h.went).toHaveLength(1)
  })

  test('an account without limits (an API key) is asked once a day', async () => {
    const h = setup()
    h.set({ plan: false })
    await h.pass(DAY - HOUR)
    expect(h.asked).toBe(1)
    await h.usage.refresh(0)
    expect(h.asked).toBe(1)
    expect(h.reads).toEqual([])
  })
})

test('a limit back before its time says which one it was: a limit reset of that kind has been used', async () => {
  const h = setup({ five: 60, week: 90 })
  h.set({ models: { fable: { usedPct: 100, resetsAt: START + 4 * DAY } } })
  await h.pass(MIN)
  // Growing, and the 5-hour one starting over when it should, are nothing new.
  h.set({ five: { usedPct: 80 }, week: { usedPct: 92 } })
  await h.pass(3 * HOUR - 2 * MIN)
  h.set({ five: { usedPct: 0, resetsAt: START + 8 * HOUR } })
  await h.pass(HOUR)
  expect(h.back).toEqual([])
  h.set({ five: { usedPct: 50 } })
  await h.pass(HOUR)
  h.set({ five: { usedPct: 1, resetsAt: h.now() + 5 * HOUR } })
  await h.pass(HOUR)
  h.set({ models: { fable: { usedPct: 0, resetsAt: START + 4 * DAY } } })
  await h.pass(HOUR)
  h.set({ five: { usedPct: 30 } })
  await h.pass(HOUR)
  h.set({ week: { usedPct: 0 }, five: { usedPct: 0 } })
  await h.pass(HOUR)
  expect(h.back).toEqual([['5-hour'], ['fable'], ['weekly', '5-hour']])
})

test('a limit reset nobody has used is brought up once more on its last day', async () => {
  const h = setup()
  const resets = [{ kind: 'weekly', left: 1, until: 'Oct 17', untilAt: START + 3 * DAY }]
  h.set({ limits: { resets } })
  await h.pass(DAY)
  expect(h.notices).toEqual([])
  await h.pass(DAY + HOUR)
  expect(h.notices).toEqual([{ type: 'reset_offer', resets, last: true }])
  expect(formatNotice(h.notices[0]!, {}, h.now())).toBe('🎟 Gone within a day: 1 weekly limit reset (use it by Oct 17). Nobody has used it yet. https://claude.ai/settings/usage')
  await h.pass(2 * DAY)
  expect(h.notices).toHaveLength(1)
})
