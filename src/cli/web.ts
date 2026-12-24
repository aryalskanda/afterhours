// `cq web`: a page in your browser that says whether Afterhours is fine and has every handy command,
// ready to copy. The daemon serves it; when that isn't running, `cq web` does it itself, so the page
// helps when something is broken as well.
//
// It's for this computer only, and for you only. It's on 127.0.0.1, and answers to no other name (a
// website can point its own at 127.0.0.1). `cq web` opens it with a key that works once and becomes a
// cookie. It only shows commands: nothing on it runs anything, and the daemon's token isn't in it.

import { spawn } from 'node:child_process'
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { userInfo } from 'node:os'
import { hasDisplay, inContainer, isMac, isWindows, isWsl, osLabel } from '../platform/os'
import { BRAND } from '../shared/brand'
import { DEFAULT_CONFIG, loadConfig, machineName, readToken, type Config } from '../shared/config'
import { VERSION } from '../shared/self'
import { linkCommand } from './clipboard'
import { checks, doctor, type Check } from './doctor'
import { cqCommand } from './install'
import { daemonPort } from './util'
import { here } from './web-commands'
import { closedPage, found, page, type PageInfo } from './web-page'

const KEY_MS = 10 * 60_000
const COOKIE_MS = 7 * 86_400_000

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

export interface WebOptions {
  /** Signs the cookies: with another one, the browsers that had the page open it with `cq web` again. */
  secret: string
  info: () => PageInfo
  checks: () => Promise<Check[]>
  now?: () => number
}

/** Serves the page to whoever has a key from `cq web`, or the cookie it became. */
export class Web {
  /** Keys nobody has used yet, and until when they work. */
  private readonly keys = new Map<string, number>()
  private readonly cookie: string
  private checking: Promise<Check[]> | null = null

  constructor(private readonly o: WebOptions) {
    // Cookies don't tell ports apart. Named after the secret, the one for this computer's page and
    // the one for a server's, through a tunnel, don't overwrite each other.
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
    if (req.method !== 'GET') return new Response('not here', { status: 405, headers: { ...PRIVATE, allow: 'GET' } })
    if (url.pathname === '/web/checks') {
      if (!this.known(req)) return new Response('unauthorized', { status: 401, headers: PRIVATE })
      return Response.json(found(await this.check(), VERSION), { headers: PRIVATE })
    }
    if (url.pathname !== '/web') return new Response('not found', { status: 404, headers: PRIVATE })

    const nonce = randomBytes(16).toString('base64')
    const headers: Record<string, string> = {
      ...PRIVATE,
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; img-src data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    }
    const key = url.searchParams.get('key')
    if (key !== null && this.use(key)) headers['set-cookie'] = this.newCookie()
    else if (!this.known(req)) return new Response(closedPage(nonce, key !== null), { status: 401, headers })
    return new Response(page({ ...this.o.info(), tunnel: url.port !== String(port) }, nonce), { headers })
  }

  private use(key: string): boolean {
    const until = this.keys.get(key)
    this.keys.delete(key)
    return until !== undefined && until > this.now()
  }

  private newCookie(): string {
    const until = this.now() + COOKIE_MS
    return `${this.cookie}=${until}.${this.sign(`until ${until}`)}; Path=/web; Max-Age=${COOKIE_MS / 1000}; HttpOnly; SameSite=Strict`
  }

  private known(req: Request): boolean {
    for (const part of (req.headers.get('cookie') ?? '').split(';')) {
      const [, until, signature] = new RegExp(`^${this.cookie}=(\\d{1,16})\\.([0-9a-f]{64})$`).exec(part.trim()) ?? []
      if (!until || !signature || Number(until) <= this.now()) continue
      if (timingSafeEqual(Buffer.from(signature), Buffer.from(this.sign(`until ${until}`)))) return true
    }
    return false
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

/** What the page says of this computer. */
export function pageInfo(config: Config, standalone: boolean): PageInfo {
  return { env: here(machineName(config)), system: osLabel(), version: VERSION, standalone }
}

/** Where the page is, for this computer: `path` has the key. */
interface Served {
  port: number
  path: string
}

/** The page from the daemon; null when it isn't running, or can't show it (it's an older version, say). */
async function fromDaemon(): Promise<Served | null> {
  const port = daemonPort()
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/web`, { method: 'POST', headers: { 'x-cq-token': readToken() ?? '' }, signal: AbortSignal.timeout(3000) })
    const path = res.ok ? ((await res.json()) as { path?: string }).path : undefined
    return path ? { port, path } : null
  } catch {
    return null
  }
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
  return { port: server.port!, path: web.link() }
}

/** `cq web`. When the daemon isn't there to serve the page, this goes on until Ctrl-C. */
export async function web(): Promise<void> {
  if (inContainer()) {
    console.log('A browser outside this container can’t reach a page in it. This is what it would say (cq help has the commands):\n')
    return doctor()
  }
  const daemon = await fromDaemon()
  const { port, path } = daemon ?? fromHere()
  const end = 'This terminal serves the page: leave it open, and paste the commands in another one. Ctrl-C ends it.'

  // Signed in from elsewhere, or no desktop here at all: the browser is on another computer.
  const remote = Boolean(process.env.SSH_CONNECTION || process.env.SSH_TTY)
  if (remote || !(hasDisplay() || isWsl())) {
    console.log(tunnelHelp({ port, path, user: process.env.USER || process.env.USERNAME || userInfo().username, connection: process.env.SSH_CONNECTION }))
    if (!daemon) console.log(`\n${end}`)
    return
  }
  // Windows passes localhost on to WSL, but not 127.0.0.1.
  const url = `http://${isWsl() ? 'localhost' : '127.0.0.1'}:${port}${path}`
  const opened = await openPage(url)
  console.log(`${opened ? 'It’s open in your browser. If you don’t see it, open this there' : 'Open this in your browser'} (it works once, for 10 minutes):\n  ${url}`)
  if (!daemon) console.log(`\n${end}`)
}

/** Opens the page in the browser; false when nothing here can. */
async function openPage(url: string): Promise<boolean> {
  const argv = linkCommand(url)
  if (!argv) return false
  // On its own: a browser that wasn't running yet can start inside xdg-open, and Ctrl-C here isn't meant for it.
  const child = spawn(argv[0]!, argv.slice(1), { stdio: 'ignore', windowsHide: true, detached: !isWindows && !isMac })
  child.unref()
  const failed = new Promise<boolean>(resolve => {
    child.on('error', () => resolve(true))
    child.on('exit', code => resolve(code !== 0))
  })
  // Still going after a moment: that's a browser.
  return !(await Promise.race([failed, Bun.sleep(3000).then(() => false)]))
}

/** The port a tunnel starts at: not 7787, as the computer you're at may run Afterhours too. */
const TUNNEL_PORT = 17787

/** How to open the page in the browser of the computer you're at, through ssh. */
export function tunnelHelp(o: Served & { user: string; connection?: string }): string {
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
