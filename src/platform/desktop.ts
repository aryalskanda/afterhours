// Things a desktop computer has and a server doesn't: sleep, Full Disk Access.

import type { Subprocess } from 'bun'
import { closeSync, openSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { BRAND } from '../shared/brand'
import { hasDisplay, isLinux, isMac, isWindows, isWsl } from './os'
import { powershell } from './power'
import { DesktopAwake } from './session-bus'

/**
 * Keeps the computer from going to sleep while there's queued or running work, with the system's own
 * tools: a `caffeinate` assertion on macOS; a systemd-inhibit lock on Linux, which with `lid` holds
 * off the lid switch too, and the desktop's own lock (session-bus.ts); on Windows (natively or from
 * WSL2), SetThreadExecutionState in a powershell.exe that lives as long as this does. Each ends with
 * the daemon, even if it crashes. One that ends by itself is started again.
 */
export class KeepAwake {
  private proc: Subprocess | null = null
  private lid = false
  private retryAt = 0

  constructor(
    private readonly o: {
      log?: (line: string) => void
      now?: () => number
      command?: typeof keepAwakeCommand
      desktop?: Pick<DesktopAwake, 'set'> | null
    } = {},
  ) {
    this.desktop = o.desktop !== undefined ? o.desktop : isLinux && !isWsl() ? new DesktopAwake({ who: BRAND.name, why: WHY }) : null
  }
  private readonly desktop: Pick<DesktopAwake, 'set'> | null

  /** Whether the lock that was taken last is held: settles once it is, or was refused. */
  private taken: Promise<boolean> = Promise.resolve(false)

  /** Takes the lock on the lid switch too, and waits for it (Linux). */
  async lidLock(): Promise<boolean> {
    this.set(true, { lid: true })
    // Slow isn't refused: asked again later, it's there.
    return this.proc !== null && (await Promise.race([this.taken, Bun.sleep(5000).then(() => false)]))
  }

  /** Holding the computer awake right now. */
  get holding(): boolean {
    return this.proc !== null
  }

  /** It should be held awake, but the system wouldn't: tried, and trying again. */
  get refused(): boolean {
    return this.proc === null && this.retryAt > 0
  }

  /** The tool that holds it awake ended: refused (nobody is logged in, on Linux), or stopped by something. */
  private ended(proc: Subprocess): void {
    if (this.proc !== proc) return // let go of on purpose
    this.proc = null
    if (this.retryAt === 0) this.o.log?.(`awake: what keeps the computer awake ended by itself (exit code ${proc.exitCode}); trying again every ${RETRY_MS / 1000} seconds`)
    this.retryAt = (this.o.now ?? Date.now)() + RETRY_MS
  }

  set(on: boolean, o: { lid?: boolean } = {}): void {
    const lid = o.lid ?? false
    // The lid switch changed while holding: hold again, the new way.
    if (on && this.proc && lid !== this.lid) this.letGo()
    this.desktop?.set(on)
    if (!on) this.retryAt = 0
    if (on && !this.proc && (this.o.now ?? Date.now)() >= this.retryAt) {
      const argv = (this.o.command ?? keepAwakeCommand)(process.pid, { lid })
      try {
        // Windows: powershell.exe stops once its input closes, which is when this process ends.
        const windows = isWindows || isWsl()
        if (argv) {
          const proc = Bun.spawn(argv, { stdin: windows ? 'pipe' : 'ignore', stdout: isLinux && !windows ? 'pipe' : 'ignore', stderr: 'ignore', windowsHide: true })
          this.proc = proc
          void proc.exited.then(() => this.ended(proc))
          // systemd-inhibit runs its command, which says so, once it has the lock.
          const says = proc.stdout ? proc.stdout.getReader().read().then(r => !r.done, () => false) : true
          this.taken = Promise.race([says, proc.exited.then(() => false)])
        }
        this.lid = lid
      } catch {
        // Staying awake is a nicety; never worth failing over.
      }
    } else if (!on) this.letGo()
  }

  /** Lets go, and waits until it's really gone: until then Linux refuses to sleep. */
  async release(): Promise<void> {
    const proc = this.proc
    this.set(false)
    if (proc) await Promise.race([proc.exited, Bun.sleep(2000)])
  }

  private letGo(): void {
    const proc = this.proc
    this.proc = null
    proc?.kill()
  }
}

const RETRY_MS = 30_000
/** What the system shows as the reason it stays awake. */
const WHY = 'Claude Code tasks are running, or it is set to stay reachable'

/** Windows: system required (continuously) until stdin closes. ES_CONTINUOUS | ES_SYSTEM_REQUIRED. */
const WINDOWS_AWAKE = `$s = Add-Type -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint f);' -Name P -Namespace W -PassThru; [void]$s::SetThreadExecutionState(0x80000001); while ($null -ne [Console]::In.ReadLine()) {}`

export function keepAwakeCommand(pid: number, o: { lid?: boolean } = {}): string[] | null {
  if (isMac) return ['caffeinate', '-i', '-w', String(pid)]
  if (isWindows || isWsl()) {
    const ps = powershell()
    return ps ? [ps, '-NoProfile', '-NonInteractive', '-Command', WINDOWS_AWAKE] : null
  }
  const inhibit = isLinux ? Bun.which('systemd-inhibit') : null
  if (!inhibit) return null
  return [
    inhibit,
    `--what=idle:sleep${o.lid ? ':handle-lid-switch' : ''}`,
    `--who=${BRAND.name}`,
    `--why=${WHY}`,
    '--mode=block',
    'sh',
    '-c',
    `echo held; while kill -0 ${pid} 2>/dev/null; do sleep 30; done`,
  ]
}

/**
 * Whether this process may read files macOS protects with Full Disk Access (and so work in
 * ~/Documents without prompts nobody is there to click). Other systems have no such thing.
 */
export function hasFullDiskAccess(): boolean {
  if (!isMac) return true
  try {
    // A file macOS protects with Full Disk Access; reading it never pops up a prompt.
    closeSync(openSync(join(homedir(), 'Library', 'Messages', 'chat.db'), 'r'))
    return true
  } catch {
    return false
  }
}
