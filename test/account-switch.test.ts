import { expect, test } from 'bun:test'
import { AccountSwitch, CODE_WAIT_MS, dropRetiredToken, retireToken, SIGNED_OUT, TOKEN, loginLink, parseAuthStatus, type AuthStatus, type SwitchState } from '../src/daemon/account'
import { FakeTmux } from './fakes'

const URL = 'https://claude.com/cai/oauth/authorize?code=true&client_id=abc&response_type=code&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&code_challenge=xyz&state=s1'
const SCREEN = `Opening browser to sign in…\nIf the browser didn't open, visit: ${URL}\nPaste code here if prompted >`

function setup(o: { running?: number[]; signedIn?: AuthStatus } = {}) {
  let now = 1_000_000
  const term = new FakeTmux()
  const told: SwitchState[] = []
  const logs: string[] = []
  let paused = false
  let running = o.running ?? []
  let changed = 0
  let account: AuthStatus | null = { loggedIn: true, email: 'old@example.com', plan: 'pro', method: 'claude.ai', endsAt: null }
  const sw = new AccountSwitch({
    term,
    claudePath: '/bin/claude',
    cwd: '/tmp',
    status: async () => account,
    logout: async () => ((account = SIGNED_OUT), true),
    running: () => running,
    paused: () => paused,
    setPaused: on => (paused = on),
    accountChanged: () => void changed++,
    tell: s => told.push(s),
    now: () => now,
    log: l => logs.push(l),
  })
  const win = () => term.windows.get('account-login')!
  return {
    sw, term, told, logs, win,
    advance: (ms: number) => (now += ms),
    paused: () => paused,
    changed: () => changed,
    finish: () => (running = []),
    signIn: (a: AuthStatus | null) => (account = a),
  }
}

test('the sign-in link, even wrapped across lines; none until it has its state', () => {
  expect(loginLink(SCREEN)).toBe(URL)
  const wrapped = `visit: ${URL.slice(0, 80)}\n${URL.slice(80)}\nPaste code here if prompted >`
  expect(loginLink(wrapped)).toBe(URL)
  // The short form Claude Code prints in a narrow terminal.
  expect(loginLink("visit:\nhttps://claude.ai/oauth/authorize?z-ASkAue38f9U5GNmgJL6wZdhMJi\nPaste code here if prompted > ")).toBe('https://claude.ai/oauth/authorize?z-ASkAue38f9U5GNmgJL6wZdhMJi')
  expect(loginLink('Opening browser to sign in…')).toBeNull()
  // Still being printed: nothing after it yet.
  expect(loginLink(`visit: ${URL.slice(0, 60)}`)).toBeNull()
})

test('auth status: what is signed in, read leniently', () => {
  expect(parseAuthStatus('{"loggedIn":true,"email":"a@b.c","subscriptionType":"max","authMethod":"claude.ai"}')).toEqual({ loggedIn: true, email: 'a@b.c', plan: 'max', method: 'claude.ai', endsAt: null })
  // Not an answer: that says nothing about being signed out.
  expect(parseAuthStatus('not json')).toBeNull()
  expect(parseAuthStatus('{"error":"busy"}')).toBeNull()
  expect(parseAuthStatus('{"loggedIn":false,"authMethod":"none"}')).toMatchObject({ loggedIn: false })
})

test('a login that has run out isn’t one, though Claude Code still calls it signed in', () => {
  const said = '{"loggedIn":true,"authMethod":"claude.ai","loginExpiresAt":"2026-05-12T10:00:00.000Z"}'
  const ends = Date.parse('2026-05-12T10:00:00.000Z')
  expect(parseAuthStatus(said, ends - 1)).toMatchObject({ loggedIn: true, endsAt: ends })
  expect(parseAuthStatus(said, ends + 1)).toMatchObject({ loggedIn: false, endsAt: ends })
})

test('a switch: the link comes, the code is typed (never logged), and the new account is signed in', async () => {
  const t = setup()
  expect((await t.sw.start()).stage).toBe('starting')
  expect(t.win().argv).toEqual(['/bin/claude', 'auth', 'login', '--claudeai'])
  // No browser here, and a token in the environment doesn't answer for the new sign-in.
  expect(t.win().env).toMatchObject({ BROWSER: 'true', [TOKEN]: '' })
  t.win().screen = SCREEN
  await t.sw.tick()
  expect(t.sw.current).toMatchObject({ stage: 'link', url: URL })
  expect((await t.sw.code('  CODE#123  ')).stage).toBe('checking')
  expect(t.win().input).toEqual(['text:CODE#123', 'Enter'])
  expect(t.logs.join('\n')).not.toContain('CODE#123')
  t.win().screen += '\nLogin successful'
  t.win().dead = true
  t.signIn({ loggedIn: true, email: 'new@example.com', plan: 'max', method: 'claude.ai', endsAt: null })
  await t.sw.tick()
  expect(t.sw.current).toMatchObject({ stage: 'done', account: { email: 'new@example.com' } })
  expect(t.changed()).toBe(1)
  expect(t.term.windows.has('account-login')).toBe(false)
  expect(t.told.map(s => s.stage)).toEqual(['starting', 'link', 'checking', 'done'])
})

test('part of a code: said with the link, which is good for another try', async () => {
  const t = setup()
  await t.sw.start()
  t.win().screen = SCREEN
  await t.sw.tick()
  await t.sw.code('half')
  t.win().screen += "\nThat doesn't look like the full code. Copy all of it, including the # in the middle.\nPaste code here if prompted >"
  await t.sw.tick()
  expect(t.sw.current).toMatchObject({ stage: 'link', url: URL, reason: expect.stringContaining('wasn’t the whole code') })
  // The old refusal doesn't count against the next code.
  await t.sw.code('right')
  await t.sw.tick()
  expect(t.sw.current.stage).toBe('checking')
})

test('a refused code is never "signed in", even with an old login still there: a new link comes, and says why', async () => {
  const t = setup()
  await t.sw.start()
  t.win().screen = SCREEN
  await t.sw.tick()
  await t.sw.code('wrong#code')
  t.win().screen += "\nCouldn't log in: That code wasn't accepted."
  t.win().dead = true
  t.win().deadStatus = 1
  await t.sw.tick()
  expect(t.sw.current.stage).toBe('starting')
  t.win().screen = SCREEN.replace('state=s1', 'state=s2')
  await t.sw.tick()
  expect(t.sw.current).toMatchObject({ stage: 'link', url: URL.replace('state=s1', 'state=s2'), reason: expect.stringContaining('here is a new link') })
  expect(t.told.map(s => s.stage)).not.toContain('done')
  expect(t.changed()).toBe(0)
})

test('Claude Code can’t say who is signed in: asked again, not taken for a failure', async () => {
  const t = setup()
  await t.sw.start()
  t.win().screen = SCREEN
  await t.sw.tick()
  await t.sw.code('c#d')
  t.win().dead = true
  t.signIn(null)
  await t.sw.tick()
  expect(t.sw.current.stage).toBe('checking')
  t.signIn({ loggedIn: true, email: null, plan: 'max', method: 'claude.ai', endsAt: 9 })
  await t.sw.tick()
  expect(t.sw.current.stage).toBe('done')
})

test('a token from the environment gives way to the new sign-in, now and after a restart; another one counts', () => {
  const kept = new Map<string, unknown>()
  const kv = { kvGet: <T>(k: string) => kept.get(k) as T | undefined, kvSet: (k: string, v: unknown) => void kept.set(k, v) }
  const env: Record<string, string | undefined> = { [TOKEN]: 'old-token' }
  expect(dropRetiredToken(kv, env)).toBe(false)
  expect(retireToken(kv, env)).toBe(true)
  expect(env[TOKEN]).toBeUndefined()
  // Only what tells it apart is kept, never the token.
  expect(JSON.stringify([...kept])).not.toContain('old-token')
  const restarted: typeof env = { [TOKEN]: 'old-token' }
  expect(dropRetiredToken(kv, restarted)).toBe(true)
  expect(restarted[TOKEN]).toBeUndefined()
  const other: typeof env = { [TOKEN]: 'new-token' }
  expect(dropRetiredToken(kv, other)).toBe(false)
  expect(other[TOKEN]).toBe('new-token')
})

test('with a task running: the queue pauses, it waits, then signs in, and resumes the queue after', async () => {
  const t = setup({ running: [244] })
  expect(await t.sw.start()).toEqual({ stage: 'waiting', job: 244 })
  expect(t.paused()).toBe(true)
  await t.sw.tick()
  expect(t.term.windows.has('account-login')).toBe(false)
  t.finish()
  await t.sw.tick()
  expect(t.sw.current.stage).toBe('starting')
  t.win().screen = SCREEN
  await t.sw.tick()
  await t.sw.code('c')
  t.win().dead = true
  await t.sw.tick()
  expect(t.sw.current.stage).toBe('done')
  expect(t.paused()).toBe(false)
})

test('no code within 15 minutes: the old account stays, and so does a pause it didn’t make', async () => {
  const t = setup()
  await t.sw.start()
  t.win().screen = SCREEN
  await t.sw.tick()
  t.advance(CODE_WAIT_MS + 1000)
  await t.sw.tick()
  expect(t.sw.current).toMatchObject({ stage: 'failed', reason: expect.stringContaining('stays signed in') })
  expect(t.term.windows.has('account-login')).toBe(false)
  expect(t.changed()).toBe(0)
})

test('stopped by you: the terminal closes and nothing changes', async () => {
  const t = setup({ running: [7] })
  await t.sw.start()
  expect((await t.sw.cancel()).stage).toBe('failed')
  expect(t.paused()).toBe(false)
})
