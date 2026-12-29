import { describe, expect, test } from 'bun:test'
import { SIGNED_OUT, type AuthStatus } from '../src/daemon/account'
import type { Notice } from '../src/daemon/notify'
import { ENDING_MS, SignIn } from '../src/daemon/signin'
import { Store } from '../src/daemon/store'

const MINUTE = 60_000
const HOUR = 60 * MINUTE

function setup(o: { store?: Store; held?: number[]; status?: AuthStatus | null; start?: number } = {}) {
  let now = o.start ?? 1_000_000_000
  const store = o.store ?? new Store(':memory:')
  const h = {
    store,
    status: o.status !== undefined ? o.status : login(),
    answers: false,
    asked: 0,
    held: o.held ?? [],
    wentOn: 0,
    switching: false,
    notices: [] as Notice[],
    advance: (ms: number) => (now += ms),
    now: () => now,
  }
  const signIn = new SignIn({
    status: async () => h.status,
    profile: () => 'org-1',
    answers: async () => (h.asked++, h.answers),
    store,
    held: () => h.held,
    goOn: () => {
      h.wentOn++
      h.held = []
    },
    switching: () => h.switching,
    notify: n => h.notices.push(n),
    now: () => now,
    log: () => {},
  })
  return Object.assign(h, { signIn })
}

function login(endsAt: number | null = 1_000_000_000 + 30 * 24 * HOUR): AuthStatus {
  return { loggedIn: true, email: null, plan: 'max', method: 'claude.ai', endsAt }
}

describe('whether Claude is signed in here', () => {
  test('until it has looked it says neither; then when the login ends', async () => {
    const h = setup()
    expect(h.signIn.state()).toEqual({ signedIn: null, since: null, endsAt: null })
    await h.signIn.tick()
    expect(h.signIn.state()).toEqual({ signedIn: true, since: null, endsAt: h.status!.endsAt })
    expect(h.notices).toEqual([])
  })

  test('a login that ran out is noticed before a task meets it, and said once', async () => {
    const h = setup()
    await h.signIn.tick()
    h.status = SIGNED_OUT
    h.advance(HOUR)
    await h.signIn.tick()
    expect(h.signIn.state()).toEqual({ signedIn: false, since: h.now(), endsAt: null })
    h.advance(MINUTE)
    await h.signIn.tick()
    expect(h.notices).toEqual([{ type: 'signed_out', jobs: [] }])
  })

  test('Claude Code can’t say (offline, updating): that isn’t signed out', async () => {
    const h = setup({ status: null })
    await h.signIn.tick()
    expect(h.signIn.out).toBe(false)
    expect(h.notices).toEqual([])
  })

  test('a task was turned down: signed out, though Claude Code still says otherwise', async () => {
    const h = setup()
    await h.signIn.tick()
    h.held = [7]
    h.signIn.refused(7)
    await h.signIn.look()
    expect(h.signIn.out).toBe(true)
    expect(h.notices).toEqual([{ type: 'signed_out', jobs: [7] }])
    // The same login goes on being turned down, however often Claude Code calls it fine.
    for (let i = 0; i < 30; i++) {
      h.advance(MINUTE)
      await h.signIn.tick()
    }
    expect(h.signIn.out).toBe(true)
    expect(h.wentOn).toBe(0)
    expect(h.notices).toHaveLength(1)
    // Tried now and then, not every minute.
    expect(h.asked).toBeLessThan(10)
  })

  test('signing in from a phone lets everything go on at once', async () => {
    const h = setup()
    h.held = [7]
    h.signIn.refused(7)
    await h.signIn.look()
    h.signIn.signedIn(5_000_000_000)
    expect(h.signIn.state()).toEqual({ signedIn: true, since: null, endsAt: 5_000_000_000 })
    expect(h.wentOn).toBe(1)
  })

  test('signing in at the computer is noticed within a minute', async () => {
    const h = setup()
    h.held = [7]
    h.signIn.refused(7)
    await h.signIn.look()
    h.status = login(h.now() + 40 * 24 * HOUR)
    h.advance(MINUTE)
    await h.signIn.tick()
    expect(h.signIn.out).toBe(false)
    expect(h.wentOn).toBe(1)
  })

  test('turned down once by mistake: an answer from Claude lets it go on, but isn’t believed twice in a row', async () => {
    const h = setup()
    h.answers = true
    h.held = [7]
    h.signIn.refused(7)
    await h.signIn.look()
    expect(h.signIn.out).toBe(false)
    expect(h.notices).toEqual([])
    h.advance(MINUTE)
    h.held = [7]
    h.signIn.refused(7)
    await h.signIn.look()
    expect(h.signIn.out).toBe(true)
    expect(h.notices).toEqual([{ type: 'signed_out', jobs: [7] }])
  })

  test('a task that started before the sign-out proves nothing; one that started after does', async () => {
    const h = setup()
    const before = h.now()
    h.advance(MINUTE)
    h.signIn.signedOut()
    h.signIn.works(before)
    expect(h.signIn.out).toBe(true)
    h.advance(MINUTE)
    h.signIn.works(h.now())
    expect(h.signIn.out).toBe(false)
  })

  test('signed out on purpose: nobody is told what they just did', async () => {
    const h = setup()
    await h.signIn.tick()
    h.status = SIGNED_OUT
    h.signIn.signedOut()
    h.advance(MINUTE)
    await h.signIn.tick()
    expect(h.signIn.out).toBe(true)
    expect(h.notices).toEqual([])
  })

  test('kept across a restart; and a sign-in made meanwhile is seen', async () => {
    const one = setup({ status: SIGNED_OUT })
    await one.signIn.tick()
    const two = setup({ store: one.store, held: [7], start: one.now() + HOUR })
    expect(two.signIn.out).toBe(true)
    await two.signIn.tick()
    expect(two.signIn.out).toBe(false)
    expect(two.wentOn).toBe(1)
  })

  test('tasks an earlier version paused for this count: an update after signing in sets them going', async () => {
    const h = setup({ held: [13] })
    h.answers = true
    expect(h.signIn.out).toBe(true)
    await h.signIn.tick()
    expect(h.wentOn).toBe(1)
  })

  test('while someone is signing in it keeps out of the way', async () => {
    const h = setup({ status: SIGNED_OUT })
    h.switching = true
    await h.signIn.tick()
    expect(h.signIn.out).toBe(false)
  })

  test('three days before the login ends you’re told, once for each login', async () => {
    const h = setup()
    h.status = login(h.now() + ENDING_MS + 2 * HOUR)
    await h.signIn.tick()
    expect(h.notices).toEqual([])
    for (let i = 0; i < 5; i++) {
      h.advance(HOUR)
      await h.signIn.tick()
    }
    expect(h.notices).toEqual([{ type: 'sign_in_ending', endsAt: h.status!.endsAt! }])
    // After a restart as well.
    const again = setup({ store: h.store, status: h.status, start: h.now() })
    await again.signIn.tick()
    expect(again.notices).toEqual([])
  })
})
