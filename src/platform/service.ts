// Running the daemon in the background, started at login or boot: a LaunchAgent on macOS, a
// systemd user service on Linux, a startup app on Windows. Where none is available (a container,
// WSL without systemd), it says how to run `cq daemon` instead.

import { spawn } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { basename, join } from 'node:path'
import { noteAdded } from '../shared/added'
import { BRAND } from '../shared/brand'
import { CQ_HOME, LAUNCH_AGENT_LABEL, paths, searchPath, writeFileAtomic } from '../shared/config'
import { isMac, isWindows, isWsl } from './os'
import { processList } from './win32'

export interface ServiceResult {
  ok: boolean
  message: string
}

export interface Service {
  readonly kind: 'launchd' | 'systemd' | 'windows' | 'none'
  /** e.g. "LaunchAgent dev.afterhours.agent". */
  readonly name: string
  /** Writes the service for `program` (run as `program daemon`) and starts it, replacing a running one. */
  install(program: string): Promise<ServiceResult>
  /** Stops the running daemon (Claude sessions in tmux keep running). */
  stop(): void
  uninstall(): void
  /** False when it isn't installed. */
  restart(): boolean
  /** Set up to start by itself. */
  installed(): boolean
  /** The state folder it was set up with: another one's when CQ_HOME is set here. Null when nothing says. */
  home(): string | null
  /** Linux: whether it keeps running after you log out (and starts at boot). */
  lingers?(): boolean
  /** Linux: turns that off again; false where it takes sudo. */
  stopLingering?(): boolean
}

function exec(argv: string[], env: Record<string, string> = {}): { ok: boolean; out: string } {
  try {
    const r = Bun.spawnSync(argv, { env: { ...process.env, PATH: searchPath(), ...env }, stdout: 'pipe', stderr: 'pipe' })
    return { ok: r.exitCode === 0, out: (r.stdout.toString() + r.stderr.toString()).trim() }
  } catch (err) {
    // A program that isn't there (no loginctl, say) is a failure like any other.
    return { ok: false, out: err instanceof Error ? err.message : String(err) }
  }
}

/** Who we are. Bun can't always name the account (no USER in a bare `docker exec`): loginctl takes the uid. */
function account(): { uid: number; name: string } {
  const info = userInfo()
  const known = info.username && info.username !== 'unknown' ? info.username : ''
  return { uid: info.uid, name: process.env.USER || process.env.LOGNAME || known || String(info.uid) }
}

/** What a service's own file says; null without one. */
function inFile(path: string, find: (text: string) => string | null): string | null {
  try {
    return find(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

/** Optional settings for the service, one KEY=value per line: CLAUDE_CODE_OAUTH_TOKEN (from `claude setup-token`), HTTPS_PROXY… */
export const serviceEnvFile = join(CQ_HOME, 'env')

// --- macOS: a LaunchAgent -------------------------------------------------------------------

export const launchAgentsDir = join(homedir(), 'Library', 'LaunchAgents')
export const plistPath = join(launchAgentsDir, `${LAUNCH_AGENT_LABEL}.plist`)

export function launchDomain(): string {
  return `gui/${userInfo().uid}`
}

export function launchdPlist(program: string): string {
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LAUNCH_AGENT_LABEL}</string>
  <key>ProgramArguments</key>
  <array><string>${esc(program)}</string><string>daemon</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ProcessType</key><string>Interactive</string>
  <key>LimitLoadToSessionType</key><string>Aqua</string>
  <key>WorkingDirectory</key><string>${esc(homedir())}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>${esc(searchPath())}</string>
    <key>CQ_HOME</key><string>${esc(CQ_HOME)}</string>
  </dict>
  <key>StandardOutPath</key><string>${esc(paths.log)}</string>
  <key>StandardErrorPath</key><string>${esc(paths.log)}</string>
</dict>
</plist>
`
}

/** The state folder in such a plist. */
export function plistHome(plist: string): string | null {
  const home = /<key>CQ_HOME<\/key><string>(.*?)<\/string>/.exec(plist)?.[1]
  return home?.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&') ?? null
}

const launchd: Service = {
  kind: 'launchd',
  name: `LaunchAgent ${LAUNCH_AGENT_LABEL}`,
  async install(program) {
    mkdirSync(launchAgentsDir, { recursive: true })
    writeFileAtomic(plistPath, launchdPlist(program))
    exec(['launchctl', 'bootout', `${launchDomain()}/${LAUNCH_AGENT_LABEL}`])
    // launchd can still be tearing down the old instance for a moment after bootout.
    let boot = exec(['launchctl', 'bootstrap', launchDomain(), plistPath])
    for (let i = 0; i < 5 && !boot.ok; i++) {
      await Bun.sleep(1000)
      boot = exec(['launchctl', 'bootstrap', launchDomain(), plistPath])
    }
    return boot.ok
      ? { ok: true, message: `Started ${BRAND.name} in the background (starts at login).` }
      : { ok: false, message: `launchctl bootstrap failed: ${boot.out}` }
  },
  stop() {
    exec(['launchctl', 'bootout', `${launchDomain()}/${LAUNCH_AGENT_LABEL}`])
  },
  uninstall() {
    this.stop()
    rmSync(plistPath, { force: true })
  },
  restart() {
    return exec(['launchctl', 'kickstart', '-k', `${launchDomain()}/${LAUNCH_AGENT_LABEL}`]).ok
  },
  installed() {
    return exec(['launchctl', 'print', `${launchDomain()}/${LAUNCH_AGENT_LABEL}`]).ok
  },
  home() {
    return inFile(plistPath, plistHome)
  },
}

// --- Linux: a systemd user service ----------------------------------------------------------

export const SYSTEMD_UNIT = `${BRAND.slug}.service`

export function systemdUnitPath(): string {
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'systemd', 'user', SYSTEMD_UNIT)
}

export function systemdUnit(program: string): string {
  // systemd reads % as the start of a specifier, so it's doubled. ExecStart and Environment take
  // quotes (for spaces); WorkingDirectory and the file settings take the path as it is.
  const quote = (s: string) => `"${s.replace(/%/g, '%%').replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
  const plain = (s: string) => s.replace(/%/g, '%%')
  return `# Written by \`cq install\`. Remove it with \`cq uninstall\`.
[Unit]
Description=${BRAND.name}: queue Claude Code tasks and run them while you're away
After=network-online.target
Wants=network-online.target
# Every start you ask for happens: setup, run again right after you stopped it, would soon reach
# systemd's limit of 5 in 10 seconds. A crash loop stays slow all the same (RestartSec below).
StartLimitIntervalSec=0

[Service]
ExecStart=${quote(program)} daemon
WorkingDirectory=${plain(homedir())}
Environment=${quote(`PATH=${searchPath()}`)}
Environment=${quote(`CQ_HOME=${CQ_HOME}`)}
# Optional: CLAUDE_CODE_OAUTH_TOKEN=… (from claude setup-token) to sign Claude Code in without a browser.
EnvironmentFile=-${plain(serviceEnvFile)}
StandardOutput=append:${plain(paths.log)}
StandardError=append:${plain(paths.log)}
# A non-zero exit (e.g. 75: a new version was installed) starts it again.
Restart=on-failure
RestartSec=5
# Stopping it stops only the daemon: the tmux server with the running Claude sessions stays, and
# the next start picks them up.
KillMode=process

[Install]
WantedBy=default.target
`
}

/** The state folder in such a unit. */
export function unitHome(unit: string): string | null {
  const home = /^Environment="CQ_HOME=(.*)"$/m.exec(unit)?.[1]
  return home?.replace(/\\(["\\])/g, '$1').replace(/%%/g, '%') ?? null
}

/**
 * What leads systemctl to your own services. `su` and `sudo -u` leave it unset, or as it was for whoever
 * you were: then the service would look like it isn't there, and `cq uninstall` would leave it.
 */
export function sessionEnv(set = process.env.XDG_RUNTIME_DIR, own = `/run/user/${account().uid}`): Record<string, string> {
  if (set?.replace(/\/+$/, '') === own || !existsSync(own)) return {}
  return { XDG_RUNTIME_DIR: own, DBUS_SESSION_BUS_ADDRESS: `unix:path=${own}/bus` }
}

function systemctl(...args: string[]): { ok: boolean; out: string } {
  return exec(['systemctl', '--user', ...args], sessionEnv())
}

const systemd: Service = {
  kind: 'systemd',
  name: `systemd user service ${SYSTEMD_UNIT}`,
  async install(program) {
    const unit = systemdUnitPath()
    mkdirSync(join(unit, '..'), { recursive: true })
    writeFileAtomic(unit, systemdUnit(program))
    systemctl('daemon-reload')
    const enable = systemctl('enable', SYSTEMD_UNIT)
    const start = systemctl('restart', SYSTEMD_UNIT)
    if (!enable.ok || !start.ok) return { ok: false, message: `systemctl failed: ${(enable.ok ? start : enable).out}` }
    let linger = this.lingers!()
    // Allowed for your own account on most systems; otherwise it takes sudo (said below).
    if (!linger) {
      linger = exec(['loginctl', 'enable-linger', String(account().uid)]).ok && this.lingers!()
      if (linger) noteAdded('linger')
    }
    const when = linger
      ? 'starts at boot and keeps running after you log out'
      : `starts when you log in. To keep it running after you log out (a server), run: sudo loginctl enable-linger ${account().name}`
    return { ok: true, message: `Started ${BRAND.name} in the background (${SYSTEMD_UNIT}): it ${when}.` }
  },
  stop() {
    systemctl('stop', SYSTEMD_UNIT)
  },
  uninstall() {
    systemctl('disable', '--now', SYSTEMD_UNIT)
    rmSync(systemdUnitPath(), { force: true })
    systemctl('daemon-reload')
  },
  restart() {
    return existsSync(systemdUnitPath()) && systemctl('restart', SYSTEMD_UNIT).ok
  },
  installed() {
    return systemctl('is-enabled', SYSTEMD_UNIT).out === 'enabled'
  },
  home() {
    return inFile(systemdUnitPath(), unitHome)
  },
  lingers() {
    return /^Linger=yes$/m.test(exec(['loginctl', 'show-user', String(account().uid), '--property=Linger']).out)
  },
  stopLingering() {
    exec(['loginctl', 'disable-linger', String(account().uid)])
    return !this.lingers!()
  },
}

// --- Windows: a startup app ----------------------------------------------------------------------
//
// Windows' own services run before anyone signs in, without the desktop, Claude Code's sign-in or
// the PC's sleep settings, and installing one takes administrator rights. So, like the macOS
// LaunchAgent, Afterhours starts when you sign in: a value under the Run key (Settings → Apps →
// Startup lists it). It starts `cq service`, which keeps `cq daemon` running the way launchd and
// systemd do; conhost --headless keeps both without a console window.

export const WINDOWS_RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'
export const WINDOWS_RUN_VALUE = BRAND.name

export function conhost(): string {
  return join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'conhost.exe')
}

/** What the Run key starts at sign-in. */
export function windowsRunCommand(program: string): string {
  return `"${conhost()}" --headless "${program}" service`
}

function readPid(path: string): number | null {
  try {
    const pid = Number(readFileSync(path, 'utf8').trim())
    return Number.isInteger(pid) && pid > 0 ? pid : null
  } catch {
    return null
  }
}

/** Our processes (cq.exe), as pids are reused on Windows: a stale pid file must never end something else. */
function ours(): { pid: number; ppid: number }[] {
  const exe = basename(paths.binary).toLowerCase()
  return processList().filter(p => p.exe.toLowerCase() === exe)
}

/** `cq service`: runs the daemon, and starts it again 5 s after it stops with an error (or after an update, exit 75). */
export async function runService(): Promise<void> {
  const running = readPid(paths.servicePid)
  if (running && running !== process.pid && ours().some(p => p.pid === running)) return // already supervising
  writeFileAtomic(paths.servicePid, `${process.pid}\n`, 0o600)
  mkdirSync(paths.logs, { recursive: true })
  for (;;) {
    const log = openSync(paths.log, 'a')
    // Read each time: an update puts the new cq.exe here and the old one aside.
    const child = spawn(paths.binary, ['daemon'], { cwd: homedir(), stdio: ['ignore', log, log], windowsHide: true, env: { ...process.env, PATH: searchPath(), CQ_HOME } })
    const code = await new Promise<number>(resolve => {
      child.on('exit', c => resolve(c ?? 1))
      child.on('error', () => resolve(1))
    })
    closeSync(log)
    // 0: stopped on purpose, or another daemon already runs.
    if (code === 0) break
    await Bun.sleep(5000)
  }
  if (readPid(paths.servicePid) === process.pid) rmSync(paths.servicePid, { force: true })
}

/**
 * Starts `cq service` the way the Run key does, but through WMI: the process then belongs to
 * neither this terminal nor its job, so closing the terminal doesn't end it.
 */
function startWindowsService(program: string): { ok: boolean; out: string } {
  const command = windowsRunCommand(program).replace(/'/g, "''")
  const dir = homedir().replace(/'/g, "''")
  return exec([
    'powershell.exe',
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '${command}'; CurrentDirectory = '${dir}' }; exit $r.ReturnValue`,
  ])
}

/** The cq.exe the Run key starts; null when it isn't there. */
function windowsProgram(): string | null {
  const value = exec(['reg.exe', 'query', WINDOWS_RUN_KEY, '/v', WINDOWS_RUN_VALUE])
  return (value.ok && /"[^"]+" --headless "([^"]+)" service/.exec(value.out)?.[1]) || null
}

const windows: Service = {
  kind: 'windows',
  name: `startup app "${WINDOWS_RUN_VALUE}"`,
  async install(program) {
    const set = exec(['reg.exe', 'add', WINDOWS_RUN_KEY, '/v', WINDOWS_RUN_VALUE, '/t', 'REG_SZ', '/d', windowsRunCommand(program), '/f'])
    if (!set.ok) return { ok: false, message: `Couldn't add ${BRAND.name} to the startup apps: ${set.out}` }
    this.stop()
    const start = startWindowsService(program)
    if (!start.ok) return { ok: false, message: `Couldn't start ${BRAND.name}: ${start.out || 'Windows refused'}` }
    return { ok: true, message: `Started ${BRAND.name} in the background: it starts by itself when you sign in to Windows.` }
  },
  stop() {
    // The supervisor first, so it doesn't start the daemon again; then the daemon under it. The
    // terminal host and the Claude sessions in it keep running, as tmux does elsewhere.
    const supervisor = readPid(paths.servicePid)
    const procs = ours()
    const targets = procs.filter(p => p.pid === supervisor || p.ppid === supervisor).map(p => p.pid)
    for (const pid of targets) {
      try {
        process.kill(pid)
      } catch {
        // already gone
      }
    }
    // Gone before anything starts again: a new daemon would find the port still taken, and stop.
    for (let i = 0; i < 50 && ours().some(p => targets.includes(p.pid)); i++) Bun.sleepSync(100)
    rmSync(paths.servicePid, { force: true })
  },
  uninstall() {
    this.stop()
    exec(['reg.exe', 'delete', WINDOWS_RUN_KEY, '/v', WINDOWS_RUN_VALUE, '/f'])
  },
  restart() {
    const program = windowsProgram()
    if (!program) return false
    this.stop()
    return startWindowsService(program).ok
  },
  installed() {
    return exec(['reg.exe', 'query', WINDOWS_RUN_KEY, '/v', WINDOWS_RUN_VALUE]).ok
  },
  home() {
    // cq.exe is in its bin folder.
    const program = windowsProgram()
    return program && join(program, '..', '..')
  },
}

// --- neither ---------------------------------------------------------------------------------

/** What to do without a service manager. */
export function noServiceHelp(): string {
  const wsl = isWsl()
    ? '\n  In WSL, turn systemd on: add these lines to /etc/wsl.conf, then run `wsl --shutdown` in Windows and open Ubuntu again:\n      [boot]\n      systemd=true\n  Then run cq install again.'
    : ''
  // The one that came with Afterhours isn't on the PATH.
  const tmux = Bun.which('tmux') ? 'tmux' : paths.tmux
  return (
    `There's no systemd user session here, so ${BRAND.name} can't start by itself. Run it yourself:\n` +
    '  • in a container: make `cq daemon` the command (the Docker image does);\n' +
    `  • in a terminal that stays open: ${tmux} new -d -s ${BRAND.slug}-daemon cq daemon` +
    wsl
  )
}

const none: Service = {
  kind: 'none',
  name: 'no service manager',
  async install() {
    return { ok: false, message: noServiceHelp() }
  },
  stop() {},
  uninstall() {},
  restart() {
    return false
  },
  installed() {
    return false
  },
  home() {
    return null
  },
}

/** systemd's user manager answers (not the case in most containers, or WSL without systemd). */
function hasSystemdUser(): boolean {
  return Bun.which('systemctl') !== null && systemctl('show-environment').ok
}

export function service(): Service {
  if (isMac) return launchd
  if (isWindows) return windows
  if (process.platform === 'linux' && hasSystemdUser()) return systemd
  return none
}
