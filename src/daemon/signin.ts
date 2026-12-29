// Whether Claude Code is signed in on this machine. A login ends by itself after some weeks, and
// from then on every task fails the moment it starts. This notices (a task was turned down, or a
// look now and then), says so once, holds the queue, and lets everything go on when someone has
// signed in again: from a phone, or at the computer.

import type { AuthStatus } from './account'
import type { Notice } from './notify'
import type { Store } from './store'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
/** How often it looks: while signed out, and otherwise. */
const OUT_MS = MINUTE
const IN_MS = HOUR
/** How often a login that looks fine but was turned down is tried again. */
const TRY_MS = 5 * MINUTE
/** Turned down again this soon after a try had said it works: that try isn't believed for as long. */
const DOUBT_MS = HOUR
/** The reminder comes this long before the login ends. */
export const ENDING_MS = 3 * 24 * HOUR

const KEY = 'claude.signIn'
const REMINDED = 'claude.signInReminded'

/** Kept across restarts. */
interface Kept {
  /** Signed out since then; null while signed in. */
  since: number | null
  /**
   * Turned down although Claude Code says it's signed in: what the login looked like then, so
   * another one is recognised ('': not looked at yet). Null when Claude Code itself says it's signed out.
   */
  login: string | null
}

export interface SignInState {
  /** Null: not looked at yet. */
  signedIn: boolean | null
  since: number | null
  /** When the login ends by itself; null where Claude Code doesn't say. */
  endsAt: number | null
}

export interface SignInDeps {
  /** Null when Claude Code couldn't say. */
  status(): Promise<AuthStatus | null>
  /** What tells one login from the next, besides when it ends (never an email). */
  profile(): string | null
  /** Whether Claude has just answered as this account. False says nothing: it may be offline. */
  answers(): Promise<boolean>
  store: Pick<Store, 'kvGet' | 'kvSet'>
  /** The tasks paused because Claude is signed out. */
  held(): number[]
  /** Signed in again: they go on. */
  goOn(): void
  /** A sign-in is under way: its own end says how it went. */
  switching(): boolean
  notify(notice: Notice): void
  now(): number
  log(line: string): void
}

export class SignIn {
  private kept: Kept
  private endsAt: number | null = null
  private looked = false
  private lookedAt = 0
  private triedAt = 0
  private believedAt = -Infinity
  private looking: Promise<void> | null = null
  /** Nobody has been told yet of the sign-out going on. */
  private untold = false

  constructor(private readonly d: SignInDeps) {
    this.kept = d.store.kvGet<Kept>(KEY) ?? { since: null, login: null }
    // Paused for this by an earlier version, or signed in at the computer while this was off.
    if (this.kept.since === null && d.held().length > 0) this.kept = { since: d.now(), login: '' }
  }

  /** Nothing can run: new tasks wait. */
  get out(): boolean {
    return this.kept.since !== null
  }

  state(): SignInState {
    return { signedIn: this.out ? false : this.looked ? true : null, since: this.kept.since, endsAt: this.out ? null : this.endsAt }
  }

  /** Claude turned a task down: it isn't signed in, whatever Claude Code says of itself. */
  refused(job: number): void {
    this.d.log(`#${job}: Claude is signed out on this machine`)
    if (this.out) return
    this.leave('')
    this.untold = true
    void this.look()
  }

  /** A task that started after the sign-out has got an answer: signed in after all. */
  works(since: number): void {
    if (this.kept.since !== null && since > this.kept.since) this.back('a task got an answer')
  }

  /** Someone has just signed in, and Claude Code took it. */
  signedIn(endsAt: number | null): void {
    this.endsAt = endsAt
    this.looked = true
    this.back('a new sign-in', true)
  }

  /** The owner signed out. */
  signedOut(): void {
    if (!this.out) this.leave(null)
  }

  /** Call every half minute. */
  async tick(): Promise<void> {
    if (this.d.switching()) return
    if (this.looked && this.d.now() - this.lookedAt < (this.out ? OUT_MS : IN_MS) - 1000) return
    await this.look()
  }

  /** Looks now; one look at a time. */
  look(): Promise<void> {
    return (this.looking ??= this.once().finally(() => (this.looking = null)))
  }

  private async once(): Promise<void> {
    const now = (this.lookedAt = this.d.now())
    const s = await this.d.status().catch(() => null)
    // It signed in, or out, while this was asking.
    if (this.d.switching() || this.lookedAt !== now) return
    if (s && !s.loggedIn) {
      this.looked = true
      if (!this.out) this.untold = true
      this.leave(null)
    } else if (s) {
      this.looked = true
      this.endsAt = s.endsAt
      if (this.out) await this.maybeBack(s)
      else this.remind()
    }
    if (this.out && this.untold) {
      this.untold = false
      this.d.notify({ type: 'signed_out', jobs: this.d.held() })
    }
  }

  /** Claude Code says it's signed in, but it was turned down, or said otherwise before. */
  private async maybeBack(s: AuthStatus): Promise<void> {
    const login = `${s.method} ${s.endsAt} ${this.d.profile()}`
    const before = this.kept.login
    if (before === null || (before !== '' && before !== login)) return this.back('a new sign-in')
    if (before === '') this.keep({ ...this.kept, login })
    const now = this.d.now()
    // The same login as the one that was turned down: only an answer from Claude counts.
    if (now - this.believedAt < DOUBT_MS || (before !== '' && now - this.triedAt < TRY_MS)) return
    this.triedAt = now
    if (await this.d.answers().catch(() => false)) {
      this.believedAt = now
      this.back('Claude answers')
    }
  }

  private leave(login: string | null): void {
    this.endsAt = null
    this.keep({ since: this.kept.since ?? this.d.now(), login })
  }

  private back(why: string, always = false): void {
    if (!this.out && !always) return
    if (this.out) this.d.log(`Claude is signed in again (${why})`)
    this.untold = false
    this.lookedAt = this.d.now()
    this.keep({ since: null, login: null })
    this.d.goOn()
  }

  private keep(k: Kept): void {
    if (k.since === this.kept.since && k.login === this.kept.login) return
    this.kept = k
    this.d.store.kvSet(KEY, k)
  }

  /** Said once for each login, while there's time to sign in before anything stops. */
  private remind(): void {
    const left = this.endsAt === null ? Infinity : this.endsAt - this.d.now()
    if (left > ENDING_MS || this.d.store.kvGet<number>(REMINDED) === this.endsAt) return
    this.d.store.kvSet(REMINDED, this.endsAt)
    this.d.notify({ type: 'sign_in_ending', endsAt: this.endsAt! })
  }
}
