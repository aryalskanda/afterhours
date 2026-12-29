import { renderUnicodeCompact } from 'uqr'
import type { Health } from '../daemon/main'
import { DEFAULT_CONFIG, loadConfig, readToken, searchPath } from '../shared/config'
import { localFetch } from '../shared/local'
import { installCommand } from '../platform/os'
import { service } from '../platform/service'
import type { TelegramStatus } from '../telegram/bot'

export function run(argv: string[]): { ok: boolean; out: string } {
  try {
    const r = Bun.spawnSync(argv, { env: { ...process.env, PATH: searchPath() }, stdout: 'pipe', stderr: 'pipe', windowsHide: true })
    return { ok: r.exitCode === 0, out: (r.stdout.toString() + r.stderr.toString()).trim() }
  } catch (err) {
    // A program that isn't there is a failure like any other (Windows throws for it).
    return { ok: false, out: err instanceof Error ? err.message : String(err) }
  }
}

/** `run`, without holding anything else up meanwhile (the daemon has hooks to answer); given up on after 20 s. */
export async function runAsync(argv: string[]): Promise<{ ok: boolean; out: string }> {
  try {
    const proc = Bun.spawn(argv, { env: { ...process.env, PATH: searchPath() }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', windowsHide: true })
    const timer = setTimeout(() => proc.kill(), 20_000)
    try {
      const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
      return { ok: code === 0, out: (out + err).trim() }
    } finally {
      clearTimeout(timer)
    }
  } catch (err) {
    return { ok: false, out: err instanceof Error ? err.message : String(err) }
  }
}

/** Runs a command in this terminal (its prompts and output shown); false if it failed or isn't there. */
export function runHere(argv: string[]): boolean {
  try {
    return Bun.spawnSync(argv, { stdio: ['inherit', 'inherit', 'inherit'] }).exitCode === 0
  } catch {
    return false
  }
}

/**
 * Installs `pkg` with this system's package manager, without asking (sudo may ask for the
 * password, in this terminal). `ran` tells whether there was a command to run at all, and `by` which
 * package manager it was.
 */
export function installPackage(pkg: string, cmd: string[][] | null = installCommand(pkg)): { ok: boolean; ran: boolean; by?: string } {
  if (!cmd) return { ok: false, ran: false }
  for (const step of cmd) {
    console.log(`  $ ${step.join(' ')}`)
    if (!runHere(step)) return { ok: false, ran: true }
  }
  return { ok: true, ran: true, by: cmd[0]!.find(word => word !== 'sudo') }
}

export function daemonUrl(path: string): string {
  return `http://127.0.0.1:${process.env.CQ_PORT ?? loadConfig().port}${path}`
}

/** The daemon's port; its usual one while config.json can't be read (`cq doctor` says what's wrong with it). */
export function daemonPort(): number {
  if (process.env.CQ_PORT) return Number(process.env.CQ_PORT)
  try {
    return loadConfig().port
  } catch {
    return DEFAULT_CONFIG.port
  }
}

/** Whether anything listens on that port of this computer. */
export async function portTaken(port: number): Promise<boolean> {
  try {
    const socket = await Bun.connect({ hostname: '127.0.0.1', port, socket: { data() {} } })
    socket.end()
    return true
  } catch {
    return false
  }
}

export async function daemonHealth(): Promise<Health | null> {
  try {
    const res = await localFetch(`http://127.0.0.1:${daemonPort()}/api/health`, { signal: AbortSignal.timeout(3000) })
    return (await res.json()) as Health
  } catch {
    return null
  }
}

export async function daemonTelegram(): Promise<TelegramStatus | null> {
  try {
    const res = await localFetch(daemonUrl('/api/telegram'), {
      headers: { 'x-cq-token': readToken() ?? '' },
      signal: AbortSignal.timeout(3000),
    })
    return res.ok ? ((await res.json()) as TelegramStatus) : null
  } catch {
    return null
  }
}

/** Set up to run in the background (a LaunchAgent, a systemd user service). */
export function agentLoaded(): boolean {
  return service().installed()
}

/** Restarts the installed daemon; false when it isn't installed. */
export function restartAgent(): boolean {
  return service().restart()
}

/** Asks a question on the terminal; empty input returns the default. */
export function ask(question: string, fallback = ''): string {
  const answer = prompt(`${question}${fallback ? ` [${fallback}]` : ''}`)
  return (answer ?? '').trim() || fallback
}

export function confirmYes(question: string): boolean {
  return /^y(es)?$/i.test(ask(`${question} (Y/n)`, 'y'))
}

/** For what can't be undone: only a yes is one, not Enter, nor nobody at the terminal. */
export function confirmNo(question: string): boolean {
  return /^y(es)?$/i.test(ask(`${question} (y/N)`, 'n'))
}

/** A link as a QR code for a phone's camera: white on black whatever the terminal's colours, so phones read it on light themes too. */
export function qr(text: string): string {
  const art = renderUnicodeCompact(text, { ecc: 'L', border: 2 })
  if (!process.stdout.isTTY) return art
  return art
    .split('\n')
    .map(line => `  \x1b[97;40m${line}\x1b[0m`)
    .join('\n')
}

/**
 * A value as one argument of a command to paste: quoted when it needs to be, for sh (bash, zsh and
 * fish too) or for PowerShell, where the curly quotes of "Sam’s iPhone" end a string as well. The
 * page `cq web` opens runs this same function in the browser, so it uses nothing from outside itself.
 */
export function shellQuote(value: string, windows: boolean): string {
  if ((windows ? /^[\w:./\\~+-]+$/ : /^[\w:./~+-]+$/).test(value)) return value
  return windows ? `'${value.replace(/['\u2018-\u201b]/g, '$&$&')}'` : `'${value.replace(/'/g, `'\\''`)}'`
}
