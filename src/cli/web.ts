// `cq web`: Afterhours in your browser. You send tasks, answer Claude, see what runs and change the
// settings, as from the app, and it says whether everything works, with every handy command to copy.
// The daemon serves it; when that isn't running, `cq web` does it itself with the commands alone, so
// the page helps when something is broken as well.
//
// It's for this computer only, and for you only. It's on 127.0.0.1, and answers to no other name (a
// website can point its own at 127.0.0.1). `cq web` opens it with a key that works once and becomes a
// cookie. The cookie shows the page, but browsers send cookies to every port of 127.0.0.1, so any
// other server you open here gets to see it. To have something done takes a second key as well, which
// only the page has: it's handed over once, in exchange for the first one, and kept where the browser
// tells ports apart (localStorage). The daemon's token isn't in the page.

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { userInfo } from 'node:os'
import { Request as AppRequest, type MachineMessage, type Result } from '@afterhours/protocol'
import { inContainer, isWsl, osLabel } from '../platform/os'
import { BRAND } from '../shared/brand'
import { logTail } from '../daemon/health'
import { service, type Service } from '../platform/service'
import { CQ_HOME, DEFAULT_CONFIG, loadConfig, machineName, paths, readToken, type Config } from '../shared/config'
import { localFetch } from '../shared/local'
import { samePath } from '../shared/paths'
import { VERSION } from '../shared/self'
import { canOpenLinks, openLink } from './clipboard'
import { checks, doctor, type Check } from './doctor'
import { cqCommand } from './install'
import { daemonPort, portTaken } from './util'
import { here } from './web-commands'
import { closedPage, found, page, type PageInfo } from './web-page'

const KEY_MS = 10 * 60_000
const COOKIE_MS = 7 * 86_400_000
/** The biggest request: a photo or file for a task (the protocol allows 7 million characters of it). */
const MAX_BODY = 8 * 1024 * 1024
/** Pages kept up to date at once. Each holds a connection, and a browser opens only six to one address. */
const MAX_LIVE = 4
/** An empty line this often, so the page can tell that nothing happens from a connection that's gone. */
const BEAT_MS = 15_000
/**
 * A page asks for its news again after this long. One that no longer reads them (the browser put its
 * tab to sleep) doesn't, so they don't pile up here: Bun can't tell when nobody reads.
 */
const LIVE_MS = 10 * 60_000

/** This computer's own names for itself, on any port (a tunnel changes that). */
export function localHost(host: string | null): boolean {
  return /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(host ?? '')
}

const PRIVATE = {
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
}

/** How the page has things done: as an owner's app does, through the same router (`Remote`). */
export interface Control {
  ask(request: AppRequest): Promise<Result>
  /** Calls `send` with how things stand now, then with each change. Returns how to stop. */
  listen(send: (message: MachineMessage) => void): () => void
}

export interface WebOptions {
  /** Signs the cookies: with another one, the browsers that had the page open it with `cq web` again. */
  secret: string
  info: () => PageInfo
  checks: () => Promise<Check[]>
  /** Without it (no daemon) the page has only the checks and the commands. */
  control?: Control
  now?: () => number
  /** How long a page hears news before it asks again; tests don't wait ten minutes. */
  liveMs?: number
}

/** Serves the page to whoever has a key from `cq web`, or the cookie it became. */
export class Web {
  /** Keys nobody has used yet, and until when they work. */
  private readonly keys = new Map<string, number>()
  private readonly cookie: string
  /** The pages hearing news now, the one open longest first; each ends when called, with a last line. */
  private readonly live = new Set<(last?: string) => void>()
  private checking: Promise<Check[]> | null = null

  constructor(private readonly o: WebOptions) {
    // Cookies don't tell ports apart. Named after the secret, the one for this computer's page and
    // the one for a server's, through a tunnel, don't overwrite each other. The page's own key goes by
    // the same name: two servers can be behind the same port of yours, one after the other.
    this.cookie = `cq_web_${this.sign('name').slice(0, 8)}`
  }

  /** The page's path with a new key in it. */
  link(): string {
    const now = this.now()
    for (const [key, until] of this.keys) if (until <= now) this.keys.delete(key)
    const key = randomBytes(24).toString('base64url')
    this.keys.set(key, now + KEY_MS)
    return `/web?key=${key}`
  }

  /** `port`: the one this listens on. A browser that sees another is at the far end of a tunnel. */
  async handle(req: Request, port: number | undefined): Promise<Response> {
    const url = new URL(req.url)
    if (this.o.control && (url.pathname === '/web/ask' || url.pathname === '/web/live')) {
      const refused = this.refuse(req)
      if (refused) return refused
      return url.pathname === '/web/ask' ? this.ask(req, this.o.control) : this.news(req, this.o.control)
    }
    if (req.method !== 'GET') return new Response('not here', { status: 405, headers: { ...PRIVATE, allow: 'GET' } })
    if (url.pathname === '/web/checks') {
      if (this.known(req).length === 0) return new Response('unauthorized', { status: 401, headers: PRIVATE })
      return Response.json(found(await this.check(), VERSION), { headers: PRIVATE })
    }
    if (url.pathname !== '/web') return new Response('not found', { status: 404, headers: PRIVATE })
    // A browser that loads the address before you press Enter would use up the key: it can ask again.
    if (/prefetch|prerender|preview/i.test(`${req.headers.get('sec-purpose')} ${req.headers.get('purpose')}`)) return new Response(null, { status: 503, headers: PRIVATE })

    const nonce = randomBytes(16).toString('base64')
    const headers: Record<string, string> = {
      ...PRIVATE,
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; img-src data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    }
    const key = url.searchParams.get('key')
    let pageKey: string | undefined
    if (key !== null && this.use(key)) {
      const until = String(this.now() + COOKIE_MS)
      headers['set-cookie'] = this.newCookie(until)
      pageKey = this.pageKey(until)
    } else if (this.known(req).length === 0) return new Response(closedPage(nonce, key !== null), { status: 401, headers })
    return new Response(page({ ...this.o.info(), tunnel: url.port !== String(port), ...(this.o.control ? { control: { store: this.cookie, key: pageKey } } : {}) }, nonce), { headers })
  }

  /** Null for the page itself, opened by you; for anything else, why not. */
  private refuse(req: Request): Response | null {
    const no = (status: number, text: string, more: Record<string, string> = {}) => new Response(text, { status, headers: { ...PRIVATE, ...more } })
    if (req.method !== 'POST') return no(405, 'not here', { allow: 'POST' })
    const key = req.headers.get('x-cq-page') ?? ''
    if (!this.known(req).some(until => same(key, this.pageKey(until)))) return no(401, 'unauthorized')
    // The browser says which page a request comes from, and a page can't change that.
    if (req.headers.get('origin') !== `http://${req.headers.get('host')}`) return no(403, 'not from here')
    if (!/^application\/json\b/i.test(req.headers.get('content-type') ?? '')) return no(415, 'JSON only')
    if (Number(req.headers.get('content-length') ?? 0) > MAX_BODY) return no(413, 'too big')
    return null
  }

  /** One request of the page, and what came of it. */
  private async ask(req: Request, control: Control): Promise<Response> {
    const text = await req.text()
    if (text.length > MAX_BODY) return new Response('too big', { status: 413, headers: PRIVATE })
    let body: unknown
    try {
      body = JSON.parse(text)
    } catch {
      return new Response('not JSON', { status: 400, headers: PRIVATE })
    }
    const parsed = AppRequest.safeParse(body)
    if (!parsed.success) {
      const id = (body as { id?: unknown } | null)?.id
      const error = `${BRAND.name} doesn’t understand that: ${parsed.error.issues[0]?.message ?? 'invalid'}`
      return Response.json({ type: 'result', id: typeof id === 'string' ? id.slice(0, 64) : '', ok: false, code: 'invalid', error } satisfies Result, { status: 400, headers: PRIVATE })
    }
    return Response.json(await control.ask(parsed.data), { headers: PRIVATE })
  }

  /** A line of JSON for how things stand and for each change, until the page closes. */
  private async news(req: Request, control: Control): Promise<Response> {
    const headers = { ...PRIVATE, 'content-type': 'application/x-ndjson; charset=utf-8' }
    const { hidden } = ((await req.json().catch(() => null)) ?? {}) as { hidden?: unknown }
    if (this.live.size >= MAX_LIVE) {
      // One page too many: one of them waits until you look at it again. A tab in the background
      // doesn't take the place of the page you're at (after a restart they all come back at once).
      const later = '{"type":"later"}'
      if (hidden === true) return new Response(`${later}\n`, { headers })
      ;[...this.live][0]!(later)
    }
    const encoder = new TextEncoder()
    let leave = () => {}
    const lines = new ReadableStream<Uint8Array>({
      start: page => {
        const line = (text = '') => page.enqueue(encoder.encode(`${text}\n`))
        const stop = control.listen(message => line(JSON.stringify(message)))
        const beat = setInterval(() => line(), BEAT_MS)
        const over = setTimeout(() => end(), this.o.liveMs ?? LIVE_MS)
        const end = (last?: string) => {
          leave()
          if (last) line(last)
          page.close()
        }
        leave = () => {
          stop()
          clearInterval(beat)
          clearTimeout(over)
          this.live.delete(end)
        }
        this.live.add(end)
      },
      cancel: () => leave(),
    })
    return new Response(lines, { headers })
  }

  private use(key: string): boolean {
    const until = this.keys.get(key)
    this.keys.delete(key)
    return until !== undefined && until > this.now()
  }

  private newCookie(until: string): string {
    return `${this.cookie}=${until}.${this.sign(`until ${until}`)}; Path=/web; Max-Age=${COOKIE_MS / 1000}; HttpOnly; SameSite=Strict`
  }

  /** The cookies of ours that came with it and still work: until when each does. */
  private known(req: Request): string[] {
    return (req.headers.get('cookie') ?? '').split(';').flatMap(part => {
      const [, until, signature] = new RegExp(`^${this.cookie}=(\\d{1,16})\\.([0-9a-f]{64})$`).exec(part.trim()) ?? []
      return until && signature && Number(until) > this.now() && same(signature, this.sign(`until ${until}`)) ? [until] : []
    })
  }

  /** What the page shows beside its cookie to have something done. It works as long as that cookie. */
  private pageKey(until: string): string {
    return this.sign(`page ${until}`)
  }

  private sign(text: string): string {
    return createHmac('sha256', this.o.secret).update(`${BRAND.slug} web ${text}`).digest('hex')
  }

  /** One round of checks at a time, however many tabs ask. */
  private check(): Promise<Check[]> {
    this.checking ??= this.o
      .checks()
      .catch((err): Check[] => [{ level: 'bad', text: `The checks stopped halfway: ${err instanceof Error ? err.message : String(err)}`, fix: [{ run: `${cqCommand()} doctor` }] }])
      .finally(() => (this.checking = null))
    return this.checking
  }

  private now(): number {
    return (this.o.now ?? Date.now)()
  }
}

function same(a: string, b: string): boolean {
  const [x, y] = [Buffer.from(a), Buffer.from(b)]
  return x.length === y.length && timingSafeEqual(x, y)
}

/** What the page says of this computer. */
export function pageInfo(config: Config, standalone: boolean): PageInfo {
  return { env: here(machineName(config)), system: osLabel(), version: VERSION, standalone }
}

/** Where the page is, for this computer: `path` has the key. */
interface Served {
  port: number
  path: string
  /** The same with another key: a browser may have used the first, out of your sight. */
  again: string
}

/** The page from the daemon; null when it isn't running, or can't show it (it's an older version, say). */
async function fromDaemon(): Promise<Served | null> {
  const port = daemonPort()
  const link = async () => {
    const res = await localFetch(`http://127.0.0.1:${port}/api/web`, { method: 'POST', headers: { 'x-cq-token': readToken() ?? '' }, signal: AbortSignal.timeout(3000) })
    return res.ok ? ((await res.json()) as { path?: string }).path : undefined
  }
  try {
    const [path, again] = [await link(), await link()]
    return path && again ? { port, path, again } : null
  } catch {
    return null
  }
}

/** How long it gets to start: Claude Code is asked a few things first. */
const START_MS = 15_000

/**
 * It's set up to run in the background, but doesn't answer: stopped, crashed, or updated a moment ago.
 * Starts it (running tasks aren't in it, they go on) and waits. Null when it doesn't come up.
 */
export async function bringUp(
  o: { ask?: () => Promise<Served | null>; busy?: () => Promise<boolean>; service?: Pick<Service, 'installed' | 'home' | 'restart'>; say?: (line: string) => void; ms?: number; every?: number } = {},
): Promise<Served | null> {
  const { ask = fromDaemon, busy = () => portTaken(daemonPort()), service: svc = service(), say = console.log, ms = START_MS, every = 500 } = o
  // Another one's, or one on a port of its own for a test, isn't this one's to start.
  if (process.env.CQ_PORT || !samePath(svc.home() ?? '', CQ_HOME) || !svc.installed()) return null
  // It may be starting right now.
  await Bun.sleep(every)
  const up = await ask()
  if (up) return up
  // It runs, and is slow to answer: starting it again would lose what waits for you.
  if (await busy()) say(`${BRAND.name} isn’t answering yet…`)
  else {
    say(`${BRAND.name} isn’t running, so it’s being started…`)
    if (!svc.restart()) return null
  }
  for (const end = Date.now() + ms; Date.now() < end; ) {
    await Bun.sleep(every)
    const served = await ask()
    if (served) return served
  }
  return null
}

/** Why there's no page from it, as its log says. */
async function whyNot(): Promise<string> {
  const rest = 'so this page has only the checks, which say what’s wrong, and the commands.'
  if (await portTaken(daemonPort())) return `What runs on port ${daemonPort()} didn’t answer as ${BRAND.name} does, ${rest} If it’s ${BRAND.name}, cq restart starts it again.\n`
  const last = logTail(paths.log, 3).map(line => `  ${line.replace(/^\S+Z /, '')}`)
  return `${BRAND.name} didn’t start, ${rest}${last.length > 0 ? ` The end of its log:\n${last.join('\n')}` : ''}\n`
}

/** The page from this terminal, until Ctrl-C. Nothing of it is written down. */
function fromHere(): Served {
  const web = new Web({
    secret: randomBytes(32).toString('hex'),
    info: () => {
      let config = DEFAULT_CONFIG
      try {
        config = loadConfig()
      } catch {
        // The checks say what's wrong with it.
      }
      return pageInfo(config, true)
    },
    checks,
  })
  const server = Bun.serve({
    hostname: '127.0.0.1',
    // Any port but the daemon's own: you may be about to start it.
    port: 0,
    idleTimeout: 120,
    development: false,
    fetch: (req, srv) => (localHost(req.headers.get('host')) ? web.handle(req, srv.port) : new Response('not here', { status: 403 })),
  })
  process.once('SIGINT', () => process.exit(0))
  return { port: server.port!, path: web.link(), again: web.link() }
}

/** `cq web`. When the daemon isn't there to serve the page, this goes on until Ctrl-C. */
export async function web(): Promise<void> {
  if (inContainer()) {
    console.log('A browser outside this container can’t reach a page in it. This is what it would say (cq help has the commands):\n')
    return doctor()
  }
  let daemon = await fromDaemon()
  if (!daemon) {
    daemon = await bringUp()
    if (!daemon && service().installed()) console.log(await whyNot())
  }
  const { port, path, again } = daemon ?? fromHere()
  const end = 'This terminal serves the page: leave it open, and paste the commands in another one. Ctrl-C ends it.'

  // Signed in from elsewhere, or no desktop here at all: the browser is on another computer.
  if (!canOpenLinks()) {
    console.log(tunnelHelp({ port, path, user: process.env.USER || process.env.USERNAME || userInfo().username, connection: process.env.SSH_CONNECTION }))
    if (!daemon) console.log(`\n${end}`)
    return
  }
  // Windows passes localhost on to WSL, but not 127.0.0.1.
  const at = `http://${isWsl() ? 'localhost' : '127.0.0.1'}:${port}`
  const opened = await openLink(at + path)
  const url = at + again
  console.log(`${opened ? 'It’s open in your browser. If you don’t see it, open this there' : 'Open this in your browser'} (it works once, for 10 minutes):\n  ${url}`)
  if (!daemon) console.log(`\n${end}`)
}

/** The port a tunnel starts at: not 7787, as the computer you're at may run Afterhours too. */
const TUNNEL_PORT = 17787

/** How to open the page in the browser of the computer you're at, through ssh. */
export function tunnelHelp(o: Pick<Served, 'port' | 'path'> & { user: string; connection?: string }): string {
  const at = sshAddress(o.connection)
  const ssh = ['ssh', '-L', `${TUNNEL_PORT}:127.0.0.1:${o.port}`, ...(at && at.port !== '22' ? ['-p', at.port] : []), `${o.user}@${at?.host ?? 'your-server'}`]
  return [
    'There’s no browser to open here, so open the page on the computer you’re at.',
    '',
    'In a new terminal there, connect to this one as you usually do, with the -L part added:',
    `  ${ssh.join(' ')}`,
    '',
    'While that’s connected, open this in your browser there (it works once, for 10 minutes):',
    `  http://127.0.0.1:${TUNNEL_PORT}${o.path}`,
  ].join('\n')
}

/**
 * The address you reached this computer at, from sshd ("client port server port"). Null when it
 * can't be told: behind a router, it only knows its own address there, which you can't connect to.
 */
export function sshAddress(connection: string | undefined): { host: string; port: string } | null {
  const [client, , host, port] = (connection ?? '').split(' ').map(a => a.replace(/^::ffff:/i, ''))
  if (!client || !host || !port || /^(127\.|::1$|fe80:)/i.test(host)) return null
  const local = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|f[cd])/i
  return local.test(host) && !local.test(client) ? null : { host, port }
}
