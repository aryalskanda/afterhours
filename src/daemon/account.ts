// Switching the Claude account Claude Code uses on this machine, from a phone: one account at a
// time, as you'd do it at the computer. `claude auth login` runs in a hidden terminal; without a
// browser here it prints a sign-in link, and after you sign in, that page shows a code, which is
// typed back in. Nothing is replaced until the new sign-in succeeds, so giving up leaves the old
// account signed in. While a task works, the queue pauses and the switch waits for it.

import { cleanEnv } from '../shared/config'
import type { TmuxDriver } from './tmux'

/** Signs Claude Code in with a Claude account, in a terminal: a hidden one here, your own in `cq setup`. It ends by itself. */
export const loginCommand = (claudePath: string): string[] => [claudePath, 'auth', 'login', '--claudeai']

/** What `claude auth status --json` says. The email is only ever shown to the owner, never logged. */
export interface AuthStatus {
  loggedIn: boolean
  email: string | null
  plan: string | null
  method: string | null
  /** When this login ends by itself (ms); null where Claude Code doesn't say. */
  endsAt: number | null
}

/** Claude Code isn't signed in, or its login has run out. */
export const SIGNED_OUT: AuthStatus = { loggedIn: false, email: null, plan: null, method: null, endsAt: null }

/** Claude Code's sign-in from the environment (`claude setup-token`). While it's set, it wins over any other sign-in. */
export const TOKEN = 'CLAUDE_CODE_OAUTH_TOKEN'

export type SwitchState =
  | { stage: 'idle' }
  /** A task is running: the queue is paused, and the switch starts once it's done. */
  | { stage: 'waiting'; job: number }
  | { stage: 'starting' }
  /** Open this, sign in, and send the code the page shows. `reason`: why the last code didn't work. */
  | { stage: 'link'; url: string; since: number; reason?: string }
  | { stage: 'checking' }
  | { stage: 'done'; account: AuthStatus }
  | { stage: 'failed'; reason: string }

export interface AccountDeps {
  term: TmuxDriver
  claudePath: string
  /** Where the login terminal starts (any folder; it touches no project). */
  cwd: string
  /** Null when Claude Code couldn't say. */
  status(): Promise<AuthStatus | null>
  logout(): Promise<boolean>
  /** The tasks Claude is working on now. Paused ones, and any while it's signed out, have nothing to wait for. */
  running(): number[]
  paused(): boolean
  setPaused(on: boolean): void
  /** The new account is signed in: its usage limits start fresh, and what waited for a sign-in goes on. */
  accountChanged(endsAt: number | null): void
  /** Signed out, by the owner. */
  signedOut?(): void
  /** Every change of the switch, to whoever is following it (Telegram, the apps). */
  tell(state: SwitchState): void
  now(): number
  log(line: string): void
}

const WINDOW = 'account-login'
/** How long the sign-in link stays good for here: after this the old account stays signed in. */
export const CODE_WAIT_MS = 15 * 60_000
/** How long to wait for the link to show. */
const LINK_WAIT_MS = 30_000
/** How long to wait for Claude Code to take the code. */
const CHECK_WAIT_MS = 60_000

/** The sign-in link on `claude auth login`'s screen, with any line wraps taken out; null if not yet. */
export function loginLink(screen: string): string | null {
  const at = screen.search(/https:\/\/\S*oauth\/authorize\?/)
  if (at < 0) return null
  let url = ''
  // Complete once something follows it (the prompt, or an empty line): not while it's still printing.
  let ended = false
  for (const line of screen.slice(at).split('\n')) {
    const part = line.trim()
    if (!part || /\s/.test(part) || /^paste/i.test(part)) {
      ended = true
      break
    }
    url += part
  }
  // A long link (…&state=…) or a short one (…/authorize?<token>), depending on Claude Code.
  return ended && /\?[^\s]{16,}/.test(url) ? url : null
}

/**
 * `claude auth status --json`, read leniently; null when it isn't an answer. Claude Code goes on
 * saying `loggedIn` for a login that has run out, so the time it ends counts too.
 */
export function parseAuthStatus(json: string, now = Date.now()): AuthStatus | null {
  try {
    const d = JSON.parse(json) as Record<string, unknown> | null
    if (typeof d?.loggedIn !== 'boolean') return null
    const s = (k: string) => (typeof d[k] === 'string' && d[k] ? (d[k] as string) : null)
    const ends = Date.parse(s('loginExpiresAt') ?? '')
    const endsAt = Number.isFinite(ends) ? ends : null
    return { loggedIn: d.loggedIn && (endsAt === null || endsAt > now), email: s('email'), plan: s('subscriptionType') ?? s('planTier'), method: s('authMethod'), endsAt }
  } catch {
    return null
  }
}

/** Each time Claude Code has turned a code down on this screen, in any of its wordings. */
function refusals(screen: string): string[] {
  return screen.match(/invalid|expired|error|failed|the full code|couldn['’]t log in|wasn['’]t accepted/gi) ?? []
}

const PART_OF_IT = 'That wasn’t the whole code. Copy all of it, with the # in the middle, and send it again.'
const REFUSED = 'That code didn’t work. Send it again (copy all of it), or start over.'
const REFUSED_NEW_LINK = 'Claude didn’t take that code, so here is a new link. Sign in with it and send the code it shows.'

export class AccountSwitch {
  private state: SwitchState = { stage: 'idle' }
  /** The switch paused the queue, so it resumes it after. */
  private pausedIt = false
  private stageAt = 0
  private busy = false
  private refusedBefore = 0
  /** Said with the next link: why the last code didn't work. */
  private why: string | undefined

  constructor(private readonly d: AccountDeps) {}

  get current(): SwitchState {
    return this.state
  }

  /** A switch is under way. */
  get switching(): boolean {
    return ['waiting', 'starting', 'link', 'checking'].includes(this.state.stage)
  }

  /** Starts a switch (or says where the one going on is). */
  async start(): Promise<SwitchState> {
    if (this.switching) return this.state
    const running = this.d.running()
    if (running.length > 0) {
      if (!this.d.paused()) {
        this.d.setPaused(true)
        this.pausedIt = true
      }
      this.d.log(`account: switching once #${running[0]} is done; the queue is paused meanwhile`)
      return this.set({ stage: 'waiting', job: running[0]! })
    }
    return this.signIn()
  }

  /** The code the sign-in page showed, typed into Claude Code. It's never logged. */
  async code(code: string): Promise<SwitchState> {
    if (this.state.stage !== 'link') return this.state
    const clean = code.trim()
    if (!clean) return this.state
    // What's already on the screen (from a code before this one) doesn't count against this one.
    this.refusedBefore = refusals(await this.d.term.capture(WINDOW, 80)).length
    await this.d.term.sendText(WINDOW, clean)
    await this.d.term.sendKeys(WINDOW, 'Enter')
    this.d.log('account: code sent; checking the sign-in')
    return this.set({ stage: 'checking' })
  }

  /** Stops the switch: the old account stays signed in. */
  async cancel(reason = 'Stopped. The account you had stays signed in.'): Promise<SwitchState> {
    if (this.state.stage === 'idle' || this.state.stage === 'done' || this.state.stage === 'failed') return this.state
    await this.d.term.killWindow(WINDOW).catch(() => {})
    this.resume()
    this.d.log('account: switch stopped')
    return this.set({ stage: 'failed', reason })
  }

  /** Signs out with no new account (the owner asked for it, twice). */
  async signOut(): Promise<boolean> {
    const ok = await this.d.logout()
    this.d.log(ok ? 'account: signed out' : "account: couldn't sign out")
    if (ok) this.d.signedOut?.()
    return ok
  }

  /** Every few seconds from the daemon. */
  async tick(): Promise<void> {
    if (this.busy) return
    this.busy = true
    try {
      await this.advance()
    } finally {
      this.busy = false
    }
  }

  private async advance(): Promise<void> {
    const now = this.d.now()
    const s = this.state
    if (s.stage === 'waiting') {
      if (this.d.running().length === 0) await this.signIn()
      return
    }
    if (s.stage === 'starting') {
      const url = loginLink(await this.d.term.capture(WINDOW, 80))
      if (url) {
        this.d.log('account: sign-in link ready')
        this.set({ stage: 'link', url, since: now, ...(this.why ? { reason: this.why } : {}) })
        this.why = undefined
      } else if (now - this.stageAt > LINK_WAIT_MS) {
        await this.fail("Claude Code didn't show a sign-in link. The account you had stays signed in.")
      }
      return
    }
    if (s.stage === 'link') {
      if (now - s.since > CODE_WAIT_MS) await this.fail('No code came within 15 minutes, so the account you had stays signed in. Start again when you’re ready.')
      return
    }
    if (s.stage === 'checking') {
      const screen = await this.d.term.capture(WINDOW, 40)
      const pane = await this.d.term.pane(WINDOW)
      // Whether it ended well is what says if the code was taken: an old login that has run out is
      // still there after a refusal, and looks signed in.
      if (pane?.dead && pane.deadStatus) {
        this.d.log('account: Claude Code refused the code; starting again for a new link')
        this.why = REFUSED_NEW_LINK
        await this.signIn()
        return
      }
      const refused = refusals(screen)
      if (!pane?.dead && refused.length > this.refusedBefore) {
        // It's asking again, with the same link.
        const url = loginLink(screen)
        if (url) this.set({ stage: 'link', url, since: now, reason: /full code/i.test(refused.at(-1)!) ? PART_OF_IT : REFUSED })
        else await this.fail('That code didn’t work, and Claude Code stopped. Start again.')
        return
      }
      if (pane?.dead || /login successful|successfully (?:logged|signed) in/i.test(screen)) {
        const account = await this.d.status()
        // It couldn't say just now: asked again on the next look, for as long as a check may take.
        if (!account && now - this.stageAt <= CHECK_WAIT_MS) return
        await this.d.term.killWindow(WINDOW).catch(() => {})
        if (!account?.loggedIn) return this.fail('Claude Code isn’t signed in after that. Start again.')
        this.d.log(`account: signed in (${account.plan ?? account.method ?? 'claude'})`)
        this.d.accountChanged(account.endsAt)
        this.resume()
        this.set({ stage: 'done', account })
        return
      }
      if (now - this.stageAt > CHECK_WAIT_MS) await this.fail('Claude Code didn’t finish signing in. The account you had stays signed in.')
    }
  }

  private async signIn(): Promise<SwitchState> {
    await this.d.term.killWindow(WINDOW).catch(() => {})
    // BROWSER: nothing opens on this machine; the link goes to your phone instead.
    // The token: an empty one counts as none, and this sign-in is to take its place.
    await this.d.term.spawnWindow(WINDOW, this.d.cwd, { BROWSER: 'true', [TOKEN]: '' }, loginCommand(this.d.claudePath))
    this.d.log('account: starting the sign-in')
    return this.set({ stage: 'starting' })
  }

  private async fail(reason: string): Promise<void> {
    this.why = undefined
    await this.d.term.killWindow(WINDOW).catch(() => {})
    this.resume()
    this.d.log(`account: ${reason}`)
    this.set({ stage: 'failed', reason })
  }

  private resume(): void {
    if (this.pausedIt) this.d.setPaused(false)
    this.pausedIt = false
  }

  private set(s: SwitchState): SwitchState {
    this.state = s
    this.stageAt = this.d.now()
    this.d.tell(s)
    return s
  }
}

/** `claude auth …`, waited for. */
async function auth(claudePath: string, args: string[]): Promise<{ code: number; out: string }> {
  try {
    const proc = Bun.spawn([claudePath, 'auth', ...args], { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', env: cleanEnv() })
    const timer = setTimeout(() => proc.kill(), 20_000)
    try {
      const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
      return { code, out }
    } finally {
      clearTimeout(timer)
    }
  } catch {
    return { code: 1, out: '' }
  }
}

/** How Claude Code is signed in on this machine; null when it couldn't say. */
export async function authStatus(claudePath: string): Promise<AuthStatus | null> {
  return parseAuthStatus((await auth(claudePath, ['status', '--json'])).out)
}

export async function authLogout(claudePath: string): Promise<boolean> {
  return (await auth(claudePath, ['logout'])).code === 0
}

const TOKEN_OFF = 'claude.tokenOff'
const fingerprint = (token: string) => new Bun.CryptoHasher('sha256').update(`afterhours:${token}`).digest('hex')

type Kv = { kvGet<T>(key: string): T | undefined; kvSet(key: string, value: unknown): void }

/**
 * Someone signed in on this machine, so the token it was started with is over: otherwise it would
 * go on winning, however old it is. Remembered (as a fingerprint, never the token) for the next
 * start, wherever the token comes from: ~/.afterhours/env, a container's settings. A new one counts.
 */
export function retireToken(kv: Kv, env: Record<string, string | undefined> = process.env): boolean {
  const token = env[TOKEN]
  if (!token) return false
  kv.kvSet(TOKEN_OFF, fingerprint(token))
  delete env[TOKEN]
  return true
}

/** At start: whether the token was one that a sign-in here has replaced; then it's dropped. */
export function dropRetiredToken(kv: Kv, env: Record<string, string | undefined> = process.env): boolean {
  const token = env[TOKEN]
  if (!token || kv.kvGet<string>(TOKEN_OFF) !== fingerprint(token)) return false
  delete env[TOKEN]
  return true
}
