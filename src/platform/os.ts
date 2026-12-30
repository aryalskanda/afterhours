// Which operating system this is, in the few places where it matters.

import { existsSync, readFileSync } from 'node:fs'
import { release } from 'node:os'
import { posix } from 'node:path'

export const isMac = process.platform === 'darwin'
export const isLinux = process.platform === 'linux'
/** Windows itself (not WSL, which is Linux). */
export const isWindows = process.platform === 'win32'

/** Windows' build number (22631, 26100…); 0 elsewhere. */
export function windowsBuild(): number {
  return isWindows ? Number(release().split('.')[2] ?? 0) : 0
}

/** Pseudo consoles (ConPTY), which tasks run in on Windows, arrived in Windows 10 1809 (build 17763). */
export const MIN_WINDOWS_BUILD = 17763

/** Linux inside Windows (WSL2). */
export function isWsl(): boolean {
  if (!isLinux) return false
  if (process.env.WSL_DISTRO_NAME) return true
  try {
    return /microsoft/i.test(readFileSync('/proc/version', 'utf8'))
  } catch {
    return false
  }
}

/** Inside a container (Docker, Podman): no service manager, no desktop, nothing that sleeps. */
export function inContainer(): boolean {
  return isLinux && (existsSync('/.dockerenv') || existsSync('/run/.containerenv'))
}

/** A desktop to open windows on (always on a Mac and on Windows; on Linux, an X11 or Wayland session). */
export function hasDisplay(): boolean {
  return isMac || isWindows || Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY)
}

const DISPLAY_KEYS = ['DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'XDG_CURRENT_DESKTOP', 'XDG_SESSION_TYPE']
/** The environments that take systemd's desktop, each with the one it started with. */
const borrowers = new WeakMap<object, Record<string, string>>()

const onScreen = (env: Record<string, string | undefined>) => Boolean(env.DISPLAY || env.WAYLAND_DISPLAY)

/** Whether the screen in `env` is still there, by its socket. One on another computer (ssh -X) can't be seen from here. */
function screenThere(env: Record<string, string | undefined>, there: (path: string) => boolean): boolean {
  const x = /^(?:unix)?:(\d+)/.exec(env.DISPLAY ?? '')
  if (x ? there(`/tmp/.X11-unix/X${x[1]}`) : env.DISPLAY) return true
  return Boolean(env.WAYLAND_DISPLAY) && there(posix.resolve(env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid?.()}`, env.WAYLAND_DISPLAY!))
}

/** What `systemctl --user show-environment` says of the desktop. A value it had to quote ($'…') isn't one of ours. */
export function displayIn(environment: string): Record<string, string> {
  const pairs = environment.split('\n').map((line): [string, string] => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])
  return Object.fromEntries(pairs.filter(([key, value]) => DISPLAY_KEYS.includes(key) && value && !value.startsWith('$')))
}

/** What systemd knows of the desktop now; null without systemd. */
function askSystemd(): string | null {
  try {
    const r = Bun.spawnSync(['systemctl', '--user', 'show-environment'], { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', timeout: 3000 })
    return r.success ? r.stdout.toString() : null
  } catch {
    return null
  }
}

/**
 * Linux: the desktop of whoever is logged in now. A service that started at boot, before anyone logged
 * in, doesn't know it, and one that started later knows the one from then: each login can have another
 * screen, and has another key to it. The desktop tells systemd, so it's asked each time. Where it
 * doesn't (startx, some window managers), a screen you gave the service yourself is used while it's there.
 */
export function borrowDisplay(env: Record<string, string | undefined> = process.env, ask = askSystemd, linux = isLinux && !isWsl(), there: (path: string) => boolean = existsSync): void {
  if (!linux) return
  // systemd says so to the program it started itself, and to nothing that one starts.
  const service = env.SYSTEMD_EXEC_PID === String(process.pid)
  if (!service && !borrowers.has(env) && onScreen(env)) return
  const said = ask()
  if (said === null) return
  const own = borrowers.get(env) ?? Object.fromEntries(DISPLAY_KEYS.flatMap(key => (env[key] ? [[key, env[key]]] : [])))
  borrowers.set(env, own)
  for (const key of DISPLAY_KEYS) delete env[key]
  const now = displayIn(said)
  Object.assign(env, onScreen(now) || !screenThere({ ...own, XDG_RUNTIME_DIR: env.XDG_RUNTIME_DIR }, there) ? now : own)
}

/** "macOS 26.1", "Windows 11 (build 26100)", "Ubuntu 24.04.1 LTS (WSL)", "Debian GNU/Linux 12 (bookworm)". */
export function osLabel(): string {
  if (isMac) {
    const version = Bun.spawnSync(['sw_vers', '-productVersion'], { stdout: 'pipe', stderr: 'ignore' }).stdout.toString().trim()
    return `macOS ${version}`.trim()
  }
  if (isLinux) {
    let name = 'Linux'
    try {
      name = /^PRETTY_NAME="?(.*?)"?$/m.exec(readFileSync('/etc/os-release', 'utf8'))?.[1] ?? name
    } catch {
      // no os-release
    }
    return isWsl() ? `${name} (WSL)` : inContainer() ? `${name} (container)` : name
  }
  if (isWindows) {
    const build = windowsBuild()
    return `Windows ${build >= 22000 ? 11 : 10} (build ${build})`
  }
  return process.platform
}

/** winget's id for the packages Afterhours asks for on Windows. */
const WINGET_IDS: Record<string, string> = { git: 'Git.Git', gh: 'GitHub.cli' }

/**
 * The command that installs `pkg` without asking anything (apart from sudo's password), as argv
 * steps run in turn: `[['sudo','apt-get','update','-qq'], ['sudo','apt-get','install','-y','tmux']]`.
 * Null where there's no package manager it knows (or on Windows, which has no tmux).
 */
export function installCommand(pkg: string, o: { which?: (bin: string) => string | null; root?: boolean; mac?: boolean; windows?: boolean } = {}): string[][] | null {
  const which = o.which ?? ((bin: string) => Bun.which(bin))
  if (o.windows ?? isWindows) return null
  const root = o.root ?? process.getuid?.() === 0
  // As root there's no sudo to run; otherwise it must be there.
  const sudo = root ? [] : which('sudo') ? ['sudo'] : null
  if (o.mac ?? isMac) return which('brew') ? [['brew', 'install', pkg]] : null
  const withSudo = (cmd: string[]): string[] | null => (sudo ? [...sudo, ...cmd] : null)
  const make = (...cmds: string[][]): string[][] | null => {
    const out = cmds.map(withSudo)
    return out.every(Boolean) ? (out as string[][]) : null
  }
  if (which('apt-get')) return make(['apt-get', 'update', '-qq'], ['apt-get', 'install', '-y', pkg])
  if (which('dnf')) return make(['dnf', 'install', '-y', pkg])
  if (which('yum')) return make(['yum', 'install', '-y', pkg])
  if (which('pacman')) return make(['pacman', '-S', '--needed', '--noconfirm', pkg])
  if (which('zypper')) return make(['zypper', 'install', '-y', pkg])
  if (which('apk')) return make(['apk', 'add', pkg])
  if (which('xbps-install')) return make(['xbps-install', '-Sy', pkg])
  if (which('brew')) return [['brew', 'install', pkg]]
  return null
}

/** Linux's package managers: what you type to install a package with each, and to remove it. */
const MANAGERS: [bin: string, install: string, remove: string][] = [
  ['apt-get', 'sudo apt install', 'sudo apt remove'],
  ['dnf', 'sudo dnf install', 'sudo dnf remove'],
  ['yum', 'sudo yum install', 'sudo yum remove'],
  ['pacman', 'sudo pacman -S', 'sudo pacman -R'],
  ['zypper', 'sudo zypper install', 'sudo zypper remove'],
  ['apk', 'sudo apk add', 'sudo apk del'],
  ['xbps-install', 'sudo xbps-install -S', 'sudo xbps-remove'],
]

/**
 * What you type here to install a package, or to remove it: "brew install tmux", "sudo apt remove
 * tmux", "winget install --id Git.Git -e". Null without a package manager it knows.
 */
export function packageLine(action: 'install' | 'remove', pkg: string): string | null {
  const install = action === 'install'
  if (isMac) return `brew ${install ? 'install' : 'uninstall'} ${pkg}`
  if (isWindows) return `winget ${install ? 'install' : 'uninstall'} --id ${WINGET_IDS[pkg] ?? pkg} -e`
  const found = MANAGERS.find(([bin]) => Bun.which(bin))
  return found ? `${install ? found[1] : found[2]} ${pkg}` : null
}

/**
 * What removes a package that `manager` installed (installCommand), as you'd type it. Without a -y: only
 * the package manager knows what else needs it by now, so it says so and asks, or refuses.
 */
export function removeLine(pkg: string, manager: string, root = process.getuid?.() === 0): string | null {
  if (manager === 'brew') return `brew uninstall ${pkg}`
  const line = MANAGERS.find(([bin]) => bin === manager)?.[2]
  return line ? `${root ? line.replace(/^sudo /, '') : line} ${pkg}` : null
}

/** How to install a package here, in words where there's no command for it. */
export function installHint(pkg: string): string {
  return packageLine('install', pkg) ?? `install ${pkg} with your package manager`
}
