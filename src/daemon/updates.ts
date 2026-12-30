// Knowing when a newer release is out, telling people how to get it, and putting it in: when someone taps
// Update now, or by itself once nothing runs or waits (`autoUpdate`).
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { UpdateInfo } from '@afterhours/protocol'
import { BRAND } from '../shared/brand'
import { paths, writeFileAtomic } from '../shared/config'
import { asText, everythingNew, fromGitHub, gitHubSaid, installRelease, whatsNew } from './release'
import type { Store } from './store'

/** How often the daemon looks for a newer release. */
export const CHECK_EVERY_MS = 6 * 3600_000
/** After it starts, the daemon waits this long before the first look. */
export const FIRST_CHECK_MS = 60_000

/** For a binary inside a Homebrew Cellar, the stable link Homebrew keeps pointing at the current version. */
export function homebrewLink(execPath: string): string | null {
  const m = /^(.*)\/Cellar\/[^/]+\/[^/]+\/bin\/cq$/.exec(execPath)
  if (!m) return null
  const link = join(m[1]!, 'bin', 'cq')
  return existsSync(link) ? link : null
}

/** "0.10.2" or "v0.10.2" as numbers; null when it isn't a plain version. */
export function parseVersion(version: string): [number, number, number] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(version.trim())
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
}

/** Whether version `a` is newer than `b`, compared as numbers (0.10.0 is newer than 0.9.0). */
export function isNewer(a: string, b: string): boolean {
  const x = parseVersion(a)
  const y = parseVersion(b)
  if (!x || !y) return false
  for (let i = 0; i < 3; i++) {
    if (x[i]! !== y[i]!) return x[i]! > y[i]!
  }
  return false
}

export interface LatestRelease {
  /** The version, without the leading v. */
  version: string
  tag: string
  /** Where its files are: `<files>/SHA256SUMS`. */
  files: string
}

/** Someone who tapped Update now waits for this. */
const LOOK_MS = 10_000

/** A repository that was renamed sends you on once more. */
const HOPS = 5

/**
 * The newest GitHub release: the one its "latest" page sends you to. GitHub's API would say it too, but it
 * answers only 60 questions an hour from one internet address, and a whole office or campus can share one.
 * Throws when GitHub can't be reached or answers with an error.
 */
export async function latestRelease(fetchImpl: typeof fetch = fetch): Promise<LatestRelease> {
  let url = `https://github.com/${BRAND.repo}/releases/latest`
  for (let hop = 0; hop < HOPS; hop++) {
    let res: Response
    const signal = AbortSignal.timeout(LOOK_MS)
    try {
      res = await fetchImpl(url, { method: 'HEAD', redirect: 'manual', signal })
    } catch {
      throw new Error(signal.aborted ? 'GitHub stopped answering' : 'the connection to GitHub failed')
    }
    if (res.status >= 400) throw new Error(gitHubSaid(res.status))
    const to = URL.parse(res.headers.get('location') ?? '', url)
    // Not sent on, or not to GitHub: something else answered (a Wi-Fi's sign-in page, say).
    if (to?.origin !== 'https://github.com') throw new Error('the connection to GitHub failed')
    const m = /^(\/[^/]+\/[^/]+\/releases)(?:\/tag\/([^/]+))?/.exec(to.pathname)
    const tag = m?.[2]
    if (tag && parseVersion(tag)) return { version: tag.replace(/^v/, ''), tag, files: `${to.origin}${m[1]}/download/${tag}` }
    // Without a release yet, "latest" leads to the list of them.
    if (!to.pathname.endsWith('/releases/latest')) throw new Error('GitHub has no release with a version')
    url = to.href
  }
  throw new Error('the connection to GitHub failed')
}

/** A release's notes, as GitHub has them (Markdown). Only its API has those, so this can be refused. */
export function releaseNotes(tag: string, fetchImpl: typeof fetch = fetch): Promise<string> {
  return fromGitHub(
    `https://api.github.com/repos/${BRAND.repo}/releases/tags/${tag}`,
    bytes => (JSON.parse(asText(bytes)) as { body?: string | null }).body ?? '',
    { silent: LOOK_MS, headers: { accept: 'application/vnd.github+json' }, fetch: fetchImpl },
  )
}

interface Saved {
  latest: string
  checkedAt: number
}

/** What the last look found, saved so the terminal can say so without going online. */
export function readSaved(file: string = paths.update): Saved | null {
  try {
    const saved = JSON.parse(readFileSync(file, 'utf8')) as Partial<Saved>
    return typeof saved.latest === 'string' && parseVersion(saved.latest) ? { latest: saved.latest, checkedAt: Number(saved.checkedAt) || 0 } : null
  } catch {
    return null
  }
}

function save(latest: string, checkedAt: number, file: string = paths.update): void {
  writeFileAtomic(file, JSON.stringify({ latest, checkedAt }) + '\n')
}

/** The newer version the last look found, or null. */
export function pendingUpdate(current: string, file: string = paths.update): string | null {
  const saved = readSaved(file)
  return saved && isNewer(saved.latest, current) ? saved.latest : null
}

/** "Afterhours 0.8.0 is out (you have 0.7.0)", or null when there is nothing to update to. */
export function updateNews(current: string, file: string = paths.update): string | null {
  const latest = pendingUpdate(current, file)
  return latest ? `${BRAND.name} ${latest} is out (you have ${current})` : null
}

/** The news and what to run (updateLine in cli/install.ts), for the terminal; null when there is nothing to update to. */
export function updateNotice(command: string, current: string, file: string = paths.update): string | null {
  const news = updateNews(current, file)
  return news && `${news}. Run: ${command}`
}

export interface UpdateCheck {
  current: string
  announced: { get(): string | undefined; set(version: string): void }
  /** Tells the owner; false when there was nobody to tell (not set up yet), so it is tried again later. */
  announce(latest: string): Promise<boolean> | boolean
  log(line: string): void
  now?: () => number
  fetch?: typeof fetch
  file?: string
}

/** One look at GitHub: saves what it finds, and announces a newer version once. Never throws. */
export async function checkForUpdate(o: UpdateCheck): Promise<void> {
  try {
    const { version } = await latestRelease(o.fetch)
    save(version, (o.now ?? Date.now)(), o.file)
    if (!isNewer(version, o.current) || o.announced.get() === version) return
    if (await o.announce(version)) o.announced.set(version)
  } catch (err) {
    o.log(`update check failed: ${err instanceof Error ? err.message : err}`)
  }
}

/** Checks soon after starting, then every few hours. Returns a function that stops it. */
export function startUpdateChecks(o: UpdateCheck): () => void {
  if (process.env.CQ_NO_UPDATE_CHECK === '1') return () => {}
  let every: ReturnType<typeof setInterval> | undefined
  const first = setTimeout(() => {
    void checkForUpdate(o)
    every = setInterval(() => void checkForUpdate(o), CHECK_EVERY_MS)
  }, FIRST_CHECK_MS)
  return () => {
    clearTimeout(first)
    if (every) clearInterval(every)
  }
}

/** An update that's over: `to` runs now, or it didn't go in (`error`) and `from` goes on. */
export interface Outcome {
  from: string
  to: string
  /** What's new in it, as Markdown. */
  notes: string | null
  error: string | null
}

export interface UpdatesDeps {
  current: string
  /** What to do at the computer, where it can't put a new version in itself (updateByHand in cli/install.ts). */
  byHand: UpdateInfo['byHand']
  store: Pick<Store, 'kvGet' | 'kvSet' | 'kvDelete'>
  /** The setting: it updates by itself. */
  auto(): boolean
  setAuto(on: boolean): void
  /** Something runs, or waits and could start now. */
  busy(): boolean
  /** Says how an update went. */
  tell(outcome: Outcome): void
  /** Ends this version, so that the one in its place is started. */
  restart(): void
  now(): number
  log(line: string): void
  file?: string
  latest?: () => Promise<LatestRelease>
  notes?: (tag: string) => Promise<string>
  install?: typeof installRelease
  /** Runs something a moment later (tests run it at once). */
  later?: (run: () => void, ms: number) => void
}

/** The version that was put in, until it has started and said so. */
const DONE_KEY = 'update.done'
/** How often a version was tried by itself, and when last. */
const TRIED_KEY = 'update.tried'
/** By itself: nothing has run or waited for this long. */
const QUIET_MS = 60_000
/** By itself, a version that doesn't go in is tried this many times, this far apart. */
const TRIES = 3
const RETRY_MS = 3600_000

type Answer = { ok: boolean; text: string }

/** Puts new versions in, one at a time, and says how that went. */
export class Updates {
  private stage: UpdateInfo['stage'] = 'idle'
  private error: string | null = null
  /** Asking GitHub what's newest: whoever asks meanwhile gets the same answer. */
  private looking: Promise<Answer> | null = null
  /** Someone asked for the one under way, so it doesn't wait for the queue. */
  private asked = false
  private quietSince: number | null = null

  constructor(private readonly d: UpdatesDeps) {}

  /** It updates by itself: the setting, where that can work. */
  get auto(): boolean {
    return this.d.auto() && !this.d.byHand
  }

  info(): UpdateInfo {
    const { current, byHand, file } = this.d
    return { version: current, latest: pendingUpdate(current, file), stage: this.stage, error: this.error, byHand, auto: this.auto }
  }

  setAuto(on: boolean): Answer {
    if (this.d.byHand) return notHere(this.d.byHand)
    this.d.setAuto(on)
    return { ok: true, text: on ? 'New versions go in by themselves, when nothing runs or waits. A message says what’s new.' : 'New versions wait for Update now.' }
  }

  /**
   * Update now (`itself`: it's the setting that asks). Answers once it's known whether there is a newer
   * version. Getting it takes longer: how that went is said when it's over (`tell`).
   */
  async install(o: { itself?: boolean } = {}): Promise<Answer> {
    if (this.d.byHand) return notHere(this.d.byHand)
    if (!o.itself) this.asked = true
    if (this.looking) return this.looking
    if (this.stage === 'installing' || this.stage === 'restarting') return { ok: true, text: 'It’s updating already. A message follows when it’s done.' }
    this.looking = this.look()
    try {
      return await this.looking
    } finally {
      this.looking = null
    }
  }

  private async look(): Promise<Answer> {
    const { current, now, file, latest = latestRelease } = this.d
    this.stage = 'installing'
    this.error = null
    let release: LatestRelease
    try {
      release = await latest()
      save(release.version, now(), file)
    } catch (err) {
      this.over('idle')
      return { ok: false, text: `Couldn’t look for a new version: ${reason(err)}.` }
    }
    if (!isNewer(release.version, current)) {
      this.over('idle')
      return { ok: true, text: `Already on the latest version (${current}).` }
    }
    void this.put(release)
    return { ok: true, text: `Updating to ${release.version}. A message follows when it’s done.` }
  }

  private async put(release: LatestRelease): Promise<void> {
    const { current, busy, store, tell, restart, now, log, notes = releaseNotes, install = installRelease, later = setTimeout } = this.d
    const to = release.version
    // Not worth an update that doesn't go in: without them, there's a link.
    const news = await notes(release.tag).then(
      text => whatsNew({ tag: release.tag, notes: text }),
      () => everythingNew(release.tag),
    )
    try {
      // A task that came while it was downloading goes first, unless someone asked for the update now.
      if (!(await install(release, { still: () => this.asked || !busy() }))) {
        log(`update: something started meanwhile, so ${to} waits`)
        this.quietSince = null
        return this.over('idle')
      }
    } catch (err) {
      const error = reason(err)
      log(`update: ${to} didn't go in: ${error}${err instanceof Error && err.cause ? ` (${err.cause})` : ''}`)
      const n = this.asked ? TRIES : this.tried(to).n + 1
      if (!this.asked) store.kvSet(TRIED_KEY, { version: to, n, at: now() })
      this.over('failed', error)
      // By itself it tries again before it says anything: a download can just break off.
      if (n >= TRIES) tell({ from: current, to, notes: null, error })
      return
    }
    store.kvSet(DONE_KEY, { from: current, to, notes: news, error: null } satisfies Outcome)
    this.stage = 'restarting'
    log(`update: ${to} is in place; restarting into it`)
    // Whoever asked hears first that it's on its way.
    later(restart, 1000)
  }

  /** Once a minute: puts a new version in by itself, when that's on and nothing has run or waited for a while. */
  async tick(): Promise<void> {
    const { current, busy, store, now, log, file } = this.d
    const version = this.auto ? pendingUpdate(current, file) : null
    if (!version || busy()) {
      this.quietSince = null
      return
    }
    this.quietSince ??= now()
    const { n, at } = this.tried(version)
    if (now() - this.quietSince < QUIET_MS || n >= TRIES || now() - at < RETRY_MS) return
    const r = await this.install({ itself: true })
    if (r.ok) return
    log(`update: ${r.text}`)
    // GitHub didn't answer: that says nothing about the version, so it isn't one of its tries.
    store.kvSet(TRIED_KEY, { version, n, at: now() })
  }

  /** Once this version has started: says how the update that restarted it went. */
  started(): void {
    const { current, store, tell, now } = this.d
    const done = store.kvGet<Outcome>(DONE_KEY)
    if (!done) return
    store.kvDelete(DONE_KEY)
    if (current === done.to) return tell(done)
    // Not tried again by itself: it would restart like this for ever.
    store.kvSet(TRIED_KEY, { version: done.to, n: TRIES, at: now() })
    this.over('failed', 'it’s in place, but another copy was started')
    tell({ from: current, to: done.to, notes: null, error: this.error })
  }

  private tried(version: string): { n: number; at: number } {
    const last = this.d.store.kvGet<{ version: string; n: number; at: number }>(TRIED_KEY)
    return last?.version === version ? last : { n: 0, at: 0 }
  }

  private over(stage: 'idle' | 'failed', error: string | null = null): void {
    this.stage = stage
    this.error = error
    this.asked = false
  }
}

function notHere(byHand: NonNullable<UpdateInfo['byHand']>): Answer {
  return { ok: false, text: [byHand.say, byHand.run].filter(Boolean).join(' ') }
}

function reason(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).replace(/[.\s]+$/, '')
}
