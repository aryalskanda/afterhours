import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import launcherSource from '../../bin/cq-launcher.c' with { type: 'text' }
import { homebrewLink, isNewer, latestRelease } from '../daemon/updates'
import { BRAND, LEGACY } from '../shared/brand'
import { CQ_HOME, ensureHome, findExecutable, LAUNCH_AGENT_LABEL, loadConfig, paths, writeFileAtomic } from '../shared/config'
import { installHint, isMac, isWindows, isWsl } from '../platform/os'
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
  const clang = findExecutable('clang')
  if (!clang) {
    console.log(`No C compiler (install Xcode's command line tools to get one), so ${BRAND.name} runs without its launcher.`)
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

/**
 * Moves `next` into place as the cq binary. Windows won't overwrite a program that's running (the
 * terminal host runs cq.exe), but it lets it be renamed: the old one goes aside, and the daemon
 * deletes it once nothing runs it any more.
 */
export function replaceBinary(next: string, binary = paths.binary): void {
  if (isWindows && existsSync(binary)) renameSync(binary, `${binary}.old-${Date.now()}`)
  renameSync(next, binary)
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

function linkOntoPath(): void {
  if (isWindows) return userPath('add')
  const link = join(homedir(), '.local', 'bin', 'cq')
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
  ensureTmux()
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
 * tmux runs every task, so it comes with the install (a machine set up another way, or updated
 * from a version that never needed it, gets it here). Says what to do if it can't be installed.
 */
export function ensureTmux(): boolean {
  if (isWindows || findExecutable('tmux')) return true
  console.log('tmux (it runs the tasks) is missing; installing it…')
  const r = installPackage('tmux')
  if (r.ok && findExecutable('tmux')) return true
  console.log(`Couldn't install tmux${r.ran ? '' : ' (no package manager found)'}. Install it (${installHint('tmux')}), then run cq install again.`)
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

export function uninstall(): void {
  service().uninstall()
  if (isWindows) {
    userPath('remove')
    console.log(`Stopped ${BRAND.name} and removed it from the startup apps and your Path. Your queue and settings stay in ${CQ_HOME}.`)
    return
  }
  const link = join(homedir(), '.local', 'bin', 'cq')
  try {
    if (lstatSync(link).isSymbolicLink() && readlinkSync(link) === paths.binary) rmSync(link)
  } catch {
    // no link
  }
  console.log(`Stopped ${BRAND.name} and removed it from what starts by itself. Your queue and settings stay in ${CQ_HOME}.`)
}

/** Updates a direct (non-Homebrew) install from the latest GitHub release. */
export async function update(): Promise<void> {
  const self = selfCommand()
  if (homebrewLink(self[0]!)) {
    console.log(`Installed with Homebrew: run  brew upgrade ${BRAND.formula}`)
    return
  }
  if (self.length > 1) {
    console.log('Running from source: pull the latest code, then run  bun src/cli/cq.ts install')
    return
  }
  const release = await latestRelease()
  if (!isNewer(release.version, VERSION)) {
    console.log(`Already on the latest version (${VERSION}).`)
    return
  }
  const asset = release.assets.find(a => a.name === releaseAsset())
  if (!asset) throw new Error(`release ${release.tag} has no build for ${process.platform} ${process.arch}`)
  const sums = release.assets.find(a => a.name === 'SHA256SUMS')
  if (!sums) throw new Error(`release ${release.tag} has no SHA256SUMS to check the download against`)
  const expected = checksumFor(await (await fetch(sums.browser_download_url)).text(), asset.name)
  const bytes = new Uint8Array(await (await fetch(asset.browser_download_url)).arrayBuffer())
  const actual = new Bun.CryptoHasher('sha256').update(bytes).digest('hex')
  if (!expected || actual !== expected) throw new Error(`the download of ${asset.name} doesn't match its checksum; nothing was changed`)
  // Next to the binary, so the final rename stays on one volume and is atomic.
  const tmp = `${paths.binary}.${process.pid}.download`
  writeFileSync(tmp, bytes, { mode: 0o755 })
  replaceBinary(tmp)
  console.log(`Updated to ${release.tag}. ${BRAND.name} restarts itself with it in a moment.`)
}

/** The release file for this computer: cq-darwin-arm64, cq-linux-x64, cq-windows-x64.exe… */
export function releaseAsset(platform: string = process.platform, arch: string = process.arch): string {
  // One Windows build: Windows on Arm runs x64 programs as they are.
  if (platform === 'win32') return 'cq-windows-x64.exe'
  return `cq-${platform === 'darwin' ? 'darwin' : 'linux'}-${arch === 'arm64' ? 'arm64' : 'x64'}`
}

/** The SHA-256 a SHA256SUMS file (`sha256sum` format) lists for `name`. */
export function checksumFor(sums: string, name: string): string | null {
  for (const line of sums.split('\n')) {
    const m = /^([0-9a-f]{64})\s+\*?(\S+)$/i.exec(line.trim())
    if (m && m[2] === name) return m[1]!.toLowerCase()
  }
  return null
}
