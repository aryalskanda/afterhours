import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { UpdateInfo } from '@afterhours/protocol'
import launcherSource from '../../bin/cq-launcher.c' with { type: 'text' }
import { installRelease, LATEST, releaseAsset, replaceBinary, verifiedDownload } from '../daemon/release'
import { homebrewLink, isNewer, latestRelease } from '../daemon/updates'
import { BRAND, LEGACY } from '../shared/brand'
import { CQ_HOME, ensureHome, findExecutable, LAUNCH_AGENT_LABEL, loadConfig, paths, writeFileAtomic } from '../shared/config'
import { inContainer, installHint, isMac, isWindows, isWsl } from '../platform/os'
import { desktopLid } from '../platform/linux-lid'
import { windowsLidSwitch, type SleepSwitch } from '../platform/power'
import { noteAdded, startNote } from '../shared/added'
import { samePath } from '../shared/paths'
import { BUILT_FROM, selfCommand, VERSION } from '../shared/self'
import { launchAgentsDir, launchDomain, service, type Service } from '../platform/service'
import { migrateLegacy } from './migrate'
import { installPackage, run, shellQuote } from './util'

/** macOS: the small launcher that holds Full Disk Access, so updates don't undo it. */
export const launcherPath = join(paths.bin, 'cq-launcher')

export { homebrewLink }

/** How this cq got here, which decides how it's updated and removed. */
export type InstallKind =
  | { kind: 'release' }
  /** `cq` is the link Homebrew keeps pointing at the current version. */
  | { kind: 'homebrew'; cq: string }
  /** Run or built from this checkout. */
  | { kind: 'source'; dir: string }

export function installKind(self = selfCommand(), builtFrom = BUILT_FROM): InstallKind {
  const dir = self.length > 1 ? checkoutOf(self[1]!) : builtFrom
  // Built from a checkout that's gone since: there's nothing left to build from, so it's as good as a release.
  if (dir && existsSync(join(dir, 'src', 'cli', 'cq.ts'))) return { kind: 'source', dir }
  const brew = homebrewLink(self[0]!)
  return brew ? { kind: 'homebrew', cq: brew } : { kind: 'release' }
}

/** <checkout>/src/cli/cq.ts → <checkout> */
function checkoutOf(entry: string): string {
  return resolve(entry, '..', '..', '..')
}

/** The state folder, when it isn't the usual one in your home folder (CQ_HOME). */
export const customHome: string | null = samePath(CQ_HOME, join(homedir(), BRAND.homeDir)) ? null : CQ_HOME

/**
 * What runs this cq from any terminal: `cq` once it's installed, until then what started it. With
 * CQ_HOME set, that goes along: the terminal it's pasted into may not have it.
 */
export function cqCommand(self = selfCommand()): string {
  const [program, entry] = self as [string, string?]
  const cq = existsSync(paths.binary) || homebrewLink(program) ? 'cq' : entry ? `bun ${shellQuote(entry, isWindows)}` : `${isWindows ? '& ' : ''}${shellQuote(program, isWindows)}`
  return withHome(cq)
}

/** The same by its full path, for a terminal that doesn't know `cq` yet, or no longer (`cq uninstall`). */
export function cqByPath(kind = installKind()): string {
  if (kind.kind === 'homebrew') return withHome(kind.cq)
  if (!existsSync(paths.binary)) return cqCommand()
  if (customHome) return withHome(`${isWindows ? '& ' : ''}${shellQuote(paths.binary, isWindows)}`)
  return isWindows ? `& "$env:USERPROFILE\\${BRAND.homeDir}\\bin\\cq.exe"` : `~/${BRAND.homeDir}/bin/cq`
}

/** `command`, for the state folder this cq uses. */
function withHome(command: string): string {
  if (!customHome) return command
  return isWindows ? `$env:CQ_HOME = ${shellQuote(customHome, true)}; ${command}` : `CQ_HOME=${shellQuote(customHome, false)} ${command}`
}

/** What you paste to update this install, whichever kind it is. */
export function updateLine(kind = installKind()): string {
  if (kind.kind !== 'source') return kind.kind === 'homebrew' ? `brew upgrade ${BRAND.formula}` : `${cqCommand()} update`
  const install = withHome('bun src/cli/cq.ts install')
  // Windows PowerShell has no &&.
  return isWindows
    ? `cd ${shellQuote(kind.dir, true)}; git pull; if ($?) { bun install; ${install} }`
    : `cd ${shellQuote(kind.dir, false)} && git pull && bun install && ${install}`
}

/** What decides whether a release can replace itself: this program is the installed cq, and something starts that again when it ends. */
function placed(): { installed: boolean; restarts: boolean; container: boolean } {
  const real = (path: string) => (existsSync(path) ? realpathSync(path) : path)
  const daemon = service()
  return {
    installed: samePath(real(selfCommand()[0]!), real(paths.binary)),
    restarts: samePath(daemon.home() ?? '', CQ_HOME) && daemon.installed(),
    container: inContainer(),
  }
}

/** What to do at the computer to update this install, where it can't put a new version in itself; null where it can. */
export function updateByHand(kind = installKind(), at = placed): UpdateInfo['byHand'] {
  if (kind.kind === 'homebrew') return { say: 'It came with Homebrew. On the computer, run:', run: updateLine(kind) }
  if (kind.kind === 'source') return { say: 'It was built from the code. On the computer, run:', run: updateLine(kind) }
  const { installed, restarts, container } = at()
  if (installed && restarts) return null
  // The image's own: `cq update` would put another one beside it, which nothing starts.
  if (container && !installed) return { say: 'It’s part of its container. Get the new image, then make the container again from it.', run: null }
  return { say: 'Nothing starts it again by itself here. On the computer, run this, then start it again:', run: updateLine(kind) }
}

/** Moves a pre-rename install over (macOS only). False if it can't happen yet (a job is running). */
export function migrateIfNeeded(): boolean {
  if (!isMac) return true
  const result = migrateLegacy({
    home: CQ_HOME,
    legacyHome: join(homedir(), LEGACY.homeDir),
    agentsDir: launchAgentsDir,
    domain: launchDomain(),
    run,
    tmuxBin: findExecutable('tmux'),
  })
  if (result.message) console.log(result.message)
  return result.moved || result.message === null
}

/**
 * Compiles the small launcher the LaunchAgent runs (bin/cq-launcher.c) when it's missing or
 * its source changed. Full Disk Access is granted to it, so updating cq doesn't undo that.
 */
export function buildLauncher(): { path: string; built: boolean } | null {
  const stamp = `${launcherPath}.sha256`
  const hash = new Bun.CryptoHasher('sha256').update(launcherSource).digest('hex')
  if (existsSync(launcherPath) && existsSync(stamp) && readFileSync(stamp, 'utf8').trim() === hash) {
    return { path: launcherPath, built: false }
  }
  // Without Apple's tools there's a clang too, but it only opens their installer.
  const clang = hasDevTools() ? findExecutable('clang') : null
  if (!clang) {
    console.log(`No C compiler (it comes with Apple's command line tools), so ${BRAND.name} runs without its launcher.`)
    return null
  }
  const source = join(paths.bin, 'cq-launcher.c')
  writeFileAtomic(source, launcherSource)
  const build = run([clang, '-O2', '-Wall', '-o', launcherPath, source])
  rmSync(source, { force: true })
  if (!build.ok) {
    console.log(`Couldn't build the launcher, so ${BRAND.name} runs without it:\n${build.out}`)
    return null
  }
  run(['codesign', '--force', '--sign', '-', '--identifier', `${LAUNCH_AGENT_LABEL}.launcher`, launcherPath])
  writeFileAtomic(stamp, hash + '\n')
  console.log(`Built the launcher (${launcherPath}).`)
  return { path: launcherPath, built: true }
}

/** Puts the cq binary at paths.binary: built from source, copied, or linked to Homebrew's. */
function placeBinary(): void {
  const binary = paths.binary
  const self = selfCommand()
  if (self.length > 1) {
    const entry = resolve(self[1]!)
    console.log(`Building ${binary} from ${entry} …`)
    // Windows: built beside it, then swapped in (see replaceBinary); bun wants the .exe there too.
    const out = isWindows ? `${binary}.${process.pid}.new.exe` : binary
    // It remembers the checkout, so it can say how to update it (installKind).
    const define = `AFTERHOURS_CHECKOUT=${JSON.stringify(checkoutOf(entry))}`
    const build = Bun.spawnSync([self[0]!, 'build', entry, '--compile', '--define', define, '--outfile', out], { stdio: ['inherit', 'inherit', 'inherit'] })
    if (build.exitCode !== 0) process.exit(build.exitCode ?? 1)
    if (isWindows) replaceBinary(out)
  } else {
    const brew = homebrewLink(self[0]!)
    if (brew) {
      // `brew upgrade` swaps the version behind this link; the daemon notices and restarts.
      rmSync(binary, { force: true })
      symlinkSync(brew, binary)
      console.log(`Using Homebrew's cq (${brew}).`)
      return
    }
    if (!samePath(resolve(self[0]!), binary)) {
      const tmp = `${binary}.${process.pid}.new`
      copyFileSync(self[0]!, tmp)
      chmodSync(tmp, 0o755)
      replaceBinary(tmp)
    }
  }
  if (!isMac) return
  const identity = process.env.CQ_SIGN_IDENTITY ?? '-'
  const sign = run(['codesign', '--force', '--sign', identity, '--identifier', LAUNCH_AGENT_LABEL, binary])
  if (!sign.ok) console.log(`codesign failed: ${sign.out}`)
}

/**
 * Windows: a symlink takes administrator rights or Developer Mode, so the folder cq.exe is in goes
 * on your own Path instead (new terminals see it).
 */
export function userPath(change: 'add' | 'remove', dir = paths.bin): void {
  const d = dir.replace(/'/g, "''")
  // Through the registry, not [Environment]: that would write out every %VARIABLE% in your Path.
  // Setting and clearing a variable after tells Windows (and new terminals) the Path changed.
  const script = [
    `$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)`,
    `$parts = @(([string]$key.GetValue('Path', '', 'DoNotExpandEnvironmentNames')) -split ';' | Where-Object { $_ })`,
    `$others = @($parts | Where-Object { $_.TrimEnd('\\') -ne '${d}' })`,
    change === 'add' ? `if ($others.Count -lt $parts.Count) { 'present'; exit }; $others += '${d}'` : `if ($others.Count -eq $parts.Count) { 'absent'; exit }`,
    `$key.SetValue('Path', ($others -join ';'), 'ExpandString')`,
    `[Environment]::SetEnvironmentVariable('AFTERHOURS_PATH_CHANGED', '1', 'User'); [Environment]::SetEnvironmentVariable('AFTERHOURS_PATH_CHANGED', $null, 'User')`,
    `'changed'`,
  ].join('; ')
  const r = run(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', script])
  if (change === 'add' && r.out.endsWith('changed')) console.log(`cq is on your Path (${dir}): open a new terminal to use it.`)
  else if (change === 'add' && !r.out.endsWith('present')) {
    console.log(`Couldn't add ${dir} to your Path (${r.out}). Add it in Settings → System → About → Advanced system settings → Environment Variables.`)
  }
}

/** What puts cq on your PATH on macOS and Linux. */
export const cqLink = (home = homedir()) => join(home, '.local', 'bin', 'cq')

function linkOntoPath(): void {
  if (isWindows) return userPath('add')
  const link = cqLink()
  mkdirSync(dirname(link), { recursive: true })
  try {
    const st = lstatSync(link)
    if (st.isSymbolicLink() && readlinkSync(link) === paths.binary) return
    if (!st.isSymbolicLink()) {
      console.log(`Left ${link} alone (it isn't a symlink). Add ${paths.bin} to your PATH instead.`)
      return
    }
    rmSync(link)
  } catch {
    // doesn't exist yet
  }
  symlinkSync(paths.binary, link)
  console.log(`cq is on your PATH via ${link}.`)
}

export interface InstallResult {
  program: string
  /** macOS: Full Disk Access must be granted (again): the launcher is new or its path changed. */
  needsAccess: boolean
  /** How it runs in the background ('none': you start `cq daemon` yourself). */
  service: Service['kind']
  /** False when the service manager failed to start it (not when there's no service manager). */
  started: boolean
}

export async function install(): Promise<InstallResult | null> {
  if (!migrateIfNeeded()) return null
  ensureHome()
  // The first time here: whatever is installed from now on is noted, for `cq uninstall --all`.
  if (!existsSync(paths.db)) startNote()
  // These can take minutes, so they come before the daemon is stopped.
  await ensureDevTools()
  await ensureTmux()
  const svc = service()
  // Stop a running daemon first: overwriting the binary under a live process can crash it.
  svc.stop()
  placeBinary()
  linkOntoPath()
  const launcher = isMac ? buildLauncher() : null
  const program = launcher?.path ?? paths.binary
  const started = await svc.install(program)
  console.log(started.message)
  return { program, needsAccess: isMac && (!launcher || launcher.built), service: svc.kind, started: started.ok || svc.kind === 'none' }
}

/**
 * tmux runs every task, so it comes with the install: the system's when it has one, else the one-file
 * build from our release, in ~/.afterhours/bin, else the package manager's. Ours goes first because it
 * takes no password and no Homebrew. `cq update` leaves it as it is, since running tasks live in it.
 * Says what to do when none of them works.
 */
export async function ensureTmux(
  o: {
    find?: () => string | null
    /** Where our builds are, and where one goes. */
    from?: string
    to?: string
    byPackage?: () => { ok: boolean; ran: boolean; by?: string }
    say?: (line: string) => void
    /** The command that comes back here. */
    again?: string
    note?: typeof noteAdded
  } = {},
): Promise<boolean> {
  const { find = () => findExecutable('tmux'), from = LATEST, to = paths.tmux, byPackage = () => installPackage('tmux'), say = console.log, again = 'cq install', note = noteAdded } = o
  if (isWindows || find()) return true
  say('tmux, which runs the tasks, is missing; downloading it…')
  const next = `${to}.${process.pid}.download`
  try {
    const name = releaseAsset().replace(/^cq-/, 'tmux-')
    // `cq setup` can be the first thing that runs. Only yours, as ensureHome makes it.
    mkdirSync(dirname(to), { recursive: true, mode: 0o700 })
    writeFileSync(next, await verifiedDownload(`${from}/${name}`, `${from}/SHA256SUMS`), { mode: 0o755 })
    const version = run([next, '-V'])
    if (!version.ok) throw new Error(`it doesn't run here: ${version.out}`)
    renameSync(next, to)
    say(`Installed ${version.out} (${to}).`)
    return true
  } catch (err) {
    rmSync(next, { force: true })
    say(`That didn't work: ${(err instanceof Error ? err.message : String(err)).replace(/[.?!\s]+$/, '')}.`)
  }
  const r = byPackage()
  if (r.ok && find()) {
    note('tmux', r.by)
    return true
  }
  say(`Couldn't install tmux${r.ran ? '' : ' (no package manager found)'}. Install it (${installHint('tmux')}), then run ${again} again.`)
  return false
}

/**
 * Whether Apple's command line tools are on this Mac: git, and the compiler the launcher is built with.
 * /usr/bin has a git and a clang without them too, but all those do is open Apple's installer.
 */
export function hasDevTools(): boolean {
  const dir = run(['xcode-select', '-p'])
  return dir.ok && existsSync(join(dir.out, 'usr', 'bin', 'git'))
}

/** macOS: starts Apple's installer for those tools when they're missing, and waits for it (install.sh does the same). */
export async function ensureDevTools(
  o: { has?: () => boolean; complete?: () => boolean; start?: () => void; installerOpen?: () => boolean; sleep?: () => Promise<void>; tty?: boolean; say?: (line: string) => void; note?: typeof noteAdded } = {},
): Promise<boolean> {
  const {
    // Another git will do: then only the launcher is missing, and it runs without that.
    has = () => !isMac || hasDevTools() || findExecutable('git') !== '/usr/bin/git',
    // The SDK is the last part to arrive, and nothing compiles without it.
    complete = () => hasDevTools() && run(['xcrun', '--show-sdk-path']).ok,
    start = () => void run(['xcode-select', '--install']),
    installerOpen = () => run(['pgrep', '-f', '[I]nstall Command Line Developer Tools.app']).ok,
    sleep = () => Bun.sleep(2000),
    tty = process.stdin.isTTY === true,
    say = console.log,
    note = noteAdded,
  } = o
  if (has()) return true
  // With nobody there to click Install, waiting would be for nothing.
  if (!tty) {
    say("Apple's command line tools (git and a compiler) aren't on this Mac. This gets them: xcode-select --install")
    return false
  }
  start()
  say("Apple's command line tools (git and a compiler) are missing. Apple has opened a window on this Mac's screen: click Install there, then Agree.")
  say("It takes a few minutes. This goes on by itself when it's done.")
  // Apple's window stays open until it's done. Half a minute without it: it was closed, or never came.
  for (let gone = 0; gone < 15; gone = installerOpen() ? 0 : gone + 1) {
    await sleep()
    if (complete()) {
      note('apple-tools')
      return true
    }
  }
  if (has()) return true
  say(
    existsSync('/Library/Developer/CommandLineTools/usr/bin/git')
      ? "They're on this Mac, but it's set to use others, which aren't. Put that right with: sudo xcode-select --reset"
      : `They didn't install, and Apple will ask again whenever a task uses git. To get them: xcode-select --install`,
  )
  return false
}

/** The steps printed after `cq install` (cq setup walks through them instead). */
export function nextSteps(result: InstallResult): string {
  const config = loadConfig()
  const steps = [
    ...(result.needsAccess
      ? [
          `Give ${BRAND.name} Full Disk Access, so the Claude sessions it starts can work in your folders unattended:\n` +
            `     System Settings → Privacy & Security → Full Disk Access → + → press ⌘⇧G and enter\n     ${result.program}\n` +
            (result.program === launcherPath
              ? '     (Once only: updating later keeps this permission.)'
              : '     (Without the launcher this has to be redone after each update.)'),
          'Restart it so the permission takes effect: cq restart',
        ]
      : []),
    ...(result.service === 'none' ? [`Start it: cq daemon (see above for keeping it running${isWsl() ? ', or turn on systemd in WSL' : ''})`] : []),
    ...(config.telegram.enabled ? [] : ['Connect your phone: create a bot with @BotFather in Telegram, then run cq telegram <token>']),
    'Check everything: cq doctor',
  ]
  const intro = isMac && !result.needsAccess ? 'Full Disk Access on the launcher still applies.\n' : ''
  return `${intro}\nNext:\n${steps.map((s, i) => `  ${i + 1}. ${s}`).join('\n')}`
}

/** Whether `cq` is the link `cq install` made: one of that name that leads somewhere else is yours. */
export function isOurLink(link = cqLink(), binary = paths.binary): boolean {
  try {
    return lstatSync(link).isSymbolicLink() && readlinkSync(link) === binary
  } catch {
    return false // no link
  }
}

/** Takes cq off your PATH again (linkOntoPath). */
export function offPath(): void {
  if (isWindows) userPath('remove')
  else if (isOurLink()) rmSync(cqLink())
}

/** A daemon that crashed, or couldn't as it stopped, left what closing the lid does changed: nothing else puts it back. */
export function putLidBack(there = existsSync(paths.lidAction), lid = (): Pick<SleepSwitch, 'setNow'> => (isWindows || isWsl() ? windowsLidSwitch : desktopLid())): boolean {
  return isMac || !there || lid().setNow(false)
}

export function uninstall(): void {
  service().uninstall()
  offPath()
  if (!putLidBack()) console.log('What closing the lid does couldn’t be put back: check it in your power settings.')
  console.log(`Stopped ${BRAND.name} and removed it from ${isWindows ? 'the startup apps and your Path' : 'what starts by itself'}. Your queue and settings stay in ${CQ_HOME}.`)
  console.log(`To remove those too, with everything else it left on this computer: ${cqByPath()} uninstall --all`)
}

/** `cq update`: puts the latest release in place of this one, or says what to do where that isn't how it's updated. */
export async function update(): Promise<void> {
  const kind = installKind()
  if (kind.kind !== 'release') {
    console.log(`${kind.kind === 'homebrew' ? 'Installed with Homebrew' : 'Built from the code'}. To update it, run:\n  ${updateLine(kind)}`)
    return
  }
  const byHand = updateByHand(kind)
  if (byHand && !byHand.run) {
    console.log(byHand.say)
    return
  }
  try {
    const release = await latestRelease()
    if (!isNewer(release.version, VERSION)) {
      console.log(`Already on the latest version (${VERSION}).`)
      return
    }
    await installRelease(release)
    console.log(`Updated to ${release.tag}. ${byHand ? `Start ${BRAND.name} again to use it.` : `${BRAND.name} restarts itself with it in a moment.`}`)
  } catch (err) {
    console.log(`Not updated, you still have ${VERSION}: ${err instanceof Error ? err.message : err}`)
    console.log(`If that goes on, this updates it too, and keeps your queue and settings:\n  ${installerLine()}`)
    process.exitCode = 1
  }
}

/** What you paste to install it again: it gets whatever is missing, and leaves your queue and settings as they are. */
export function installerLine(windows = isWindows, home = customHome): string {
  if (windows) return `${home ? `$env:CQ_HOME = ${shellQuote(home, true)}; ` : ''}irm ${LATEST}/install.ps1 | iex`
  return `curl -fsSL ${LATEST}/install.sh | ${home ? `CQ_HOME=${shellQuote(home, false)} ` : ''}sh`
}
