// The installers, and what each does when something it needs is missing: install.sh, the line people
// paste, run with the real /bin/sh against a local "release", in a throwaway home; install.ps1's way to
// Git; and `cq install`'s own. Nothing on the machine it runs on is installed.

import { afterAll, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { ensureDevTools, ensureTmux, hasDevTools, installerLine, updateByHand } from '../src/cli/install'
import { releaseAsset } from '../src/daemon/release'
import { readAdded } from '../src/shared/added'
import { release } from './fakes'

const repo = join(import.meta.dir, '..')
const script = join(repo, 'install.sh')
const posix = process.platform !== 'win32'
const mac = process.platform === 'darwin'
/** A UTF-8 locale that every one of them has. */
const utf8 = mac ? 'en_US.UTF-8' : 'C.UTF-8'

/** What answers for tmux in these tests' releases. */
const TMUX = '#!/bin/sh\necho "tmux 3.8a"\n'
describe('install.sh', () => {
  test('no variable is followed directly by a non-ASCII character (macOS sh reads it as part of the name)', () => {
    const bad = readFileSync(script, 'utf8')
      .split('\n')
      .map((line, i) => ({ line, n: i + 1 }))
      .filter(({ line }) => /\$[A-Za-z_][A-Za-z0-9_]*[^\x00-\x7F]/.test(line))
    expect(bad).toEqual([])
  })

  // install.sh is for macOS and Linux (Windows has install.ps1), and needs a POSIX sh.
  test.skipIf(process.platform === 'win32')('downloads, checks the checksum, installs and puts cq on the PATH, in a UTF-8 locale', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cq-install-'))
    const home = join(root, 'home')
    const stubs = join(root, 'bin')
    mkdirSync(home)
    mkdirSync(stubs)
    for (const tool of ['tmux', 'claude']) {
      writeFileSync(join(stubs, tool), '#!/bin/sh\nexit 0\n')
      chmodSync(join(stubs, tool), 0o755)
    }
    // The "release": a cq that answers version and install, and its checksums.
    const cq = '#!/bin/sh\ncase "$1" in version) echo 9.9.9 ;; install) mkdir -p "$HOME/.afterhours/bin" && cp "$0" "$HOME/.afterhours/bin/cq" && echo stub-installed ;; esac\n'
    const os = process.platform === 'darwin' ? 'darwin' : 'linux'
    const arch = process.arch === 'arm64' ? 'arm64' : 'x64'
    const asset = `cq-${os}-${arch}`
    const sum = new Bun.CryptoHasher('sha256').update(cq).digest('hex')
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname
        if (path === `/${asset}`) return new Response(cq)
        if (path === '/SHA256SUMS') return new Response(`${sum}  ${asset}\n`)
        return new Response('not found', { status: 404 })
      },
    })
    try {
      const run = async (base: string) => {
        const proc = Bun.spawn(['sh', script], {
          env: { PATH: `${stubs}:/usr/bin:/bin`, HOME: home, SHELL: '/bin/zsh', LANG: utf8, LC_ALL: utf8, AFTERHOURS_REPO: 'owner/repo', AFTERHOURS_BASE_URL: base, AFTERHOURS_NO_SETUP: '1' },
          stdin: 'ignore',
          stdout: 'pipe',
          stderr: 'pipe',
        })
        const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
        return { out, err, code }
      }
      const ok = await run(`http://127.0.0.1:${server.port}`)
      expect(ok.err).toBe('')
      expect(ok.code).toBe(0)
      expect(ok.out).toContain(`Downloading ${asset}…`)
      expect(ok.out).toContain('Installing Afterhours 9.9.9')
      expect(ok.out).toContain('stub-installed')
      // It ends with where to go on.
      expect(ok.out).toMatch(/\n {2}cq setup\n.*\n {2}cq web\n$/)
      expect(existsSync(join(home, '.afterhours', 'bin', 'cq'))).toBe(true)
      expect(readFileSync(join(home, '.zshrc'), 'utf8')).toContain('.local/bin')

      // A download that doesn't match its checksum installs nothing.
      rmSync(join(home, '.afterhours'), { recursive: true })
      const wrong = Bun.serve({ port: 0, fetch: req => (new URL(req.url).pathname === '/SHA256SUMS' ? new Response(`${'0'.repeat(64)}  ${asset}\n`) : new Response(cq)) })
      try {
        const bad = await run(`http://127.0.0.1:${wrong.port}`)
        expect(bad.code).not.toBe(0)
        expect(bad.err).toContain("doesn't match its checksum")
        expect(existsSync(join(home, '.afterhours'))).toBe(false)
      } finally {
        wrong.stop(true)
      }
    } finally {
      server.stop(true)
      rmSync(root, { recursive: true, force: true })
    }
  })

  // What a friend on a fresh machine has: something missing, and nobody to ask (a pipe, ssh without a tty).
  describe.skipIf(!posix)('with something missing', () => {
    const hidden = new Set(['tmux', 'claude', 'sudo', 'apt-get', 'dnf', 'yum', 'pacman', 'zypper', 'apk', 'xbps-install', 'brew', 'xcode-select', 'xcrun', 'pgrep', 'sleep', 'uname'])
    const root = mkdtempSync(join(tmpdir(), 'cq-install-'))
    afterAll(() => rmSync(root, { recursive: true, force: true }))
    // One program stands in for all of them, whichever name it's called by: macOS takes a moment to look
    // over each new program. What it does as each is in the computer's `does` folder.
    const standIn = join(root, 'stand-in')
    writeFileSync(standIn, '#!/bin/sh\n. "${0%/*}/../does/${0##*/}"\n', { mode: 0o755 })
    let made = 0
    /** Everything in /usr/bin and /bin but the installers, tmux and Claude Code, and but `without`. */
    const systems = new Map<string, string>()
    function system(without: string[]): string {
      const known = systems.get(without.join())
      if (known) return known
      const dir = join(root, `system-${without.join('-')}`)
      mkdirSync(dir)
      // By name, not by looking: a link in there can point nowhere, and /bin is often /usr/bin itself.
      const skip = new Set([...hidden, ...without])
      for (const from of ['/usr/bin', '/bin']) {
        for (const name of readdirSync(from)) {
          if (skip.has(name)) continue
          skip.add(name)
          symlinkSync(join(from, name), join(dir, name))
        }
      }
      systems.set(without.join(), dir)
      return dir
    }

    /**
     * A computer to install on: `os`, whichever one this really is; `manager`, a package manager (with
     * `sudo`, on Linux) that installs by putting a program on the PATH; `without`, tools it doesn't have.
     */
    function machine(o: { os?: 'mac' | 'linux'; manager?: boolean; sudo?: boolean; claude?: boolean; without?: string[] } = {}) {
      const { os = mac ? 'mac' : 'linux', manager = false, sudo = manager, claude = true, without = [] } = o
      const dir = join(root, String(++made))
      const [home, bin, does, tools, calls] = ['home', 'bin', 'does', 'tools', 'calls'].map(name => join(dir, name)) as [string, string, string, string, string]
      for (const d of [home, bin, does]) mkdirSync(d, { recursive: true })
      writeFileSync(calls, '')
      const stub = (name: string, body: string) => {
        rmSync(join(bin, name), { force: true })
        symlinkSync(standIn, join(bin, name))
        writeFileSync(join(does, name), `${body}\n`)
      }
      stub('uname', `case "$1" in -s) echo ${os === 'mac' ? 'Darwin' : 'Linux'} ;; *) exec ${Bun.which('uname')} "$@" ;; esac`)
      if (claude) stub('claude', 'exit 0')
      const installs = (name: string) => `echo "${name} $*" >>"${calls}"\ncase "$*" in *install*) for last; do :; done; printf '#!/bin/sh\\nexit 0\\n' >"${bin}/$last"; chmod +x "${bin}/$last" ;; esac`
      if (manager) stub(os === 'mac' ? 'brew' : 'apt-get', installs(os === 'mac' ? 'brew' : 'apt-get'))
      if (sudo && os === 'linux') stub('sudo', `echo "sudo $*" >>"${calls}"\nexec "$@"`)
      if (os === 'mac') {
        // Apple's command line tools, complete.
        mkdirSync(join(tools, 'usr', 'bin'), { recursive: true })
        writeFileSync(join(tools, 'usr', 'bin', 'git'), '', { mode: 0o755 })
        stub('xcode-select', `echo "xcode-select $*" >>"${calls}"\ncase "$1" in -p) echo "${tools}" ;; esac`)
        stub('xcrun', 'exit 0')
      }
      return { home, path: `${bin}:${system(without)}`, tools, stub, calls: () => readFileSync(calls, 'utf8').trim().split('\n').filter(c => c && c !== 'xcode-select -p') }
    }

    const cq = '#!/bin/sh\ncase "$1" in version) echo 9.9.9 ;; install) echo stub-installed ;; esac\n'
    const arch = process.arch === 'arm64' ? 'arm64' : 'x64'
    const names = (os: 'mac' | 'linux') => ({ cq: `cq-${os === 'mac' ? 'darwin' : 'linux'}-${arch}`, tmux: `tmux-${os === 'mac' ? 'darwin' : 'linux'}-${arch}` })
    // The releases these tests install from: the usual one, and one from before tmux was in it.
    const both = { [names('mac').cq]: cq, [names('linux').cq]: cq }
    const withTmux = { ...both, [names('mac').tmux]: TMUX, [names('linux').tmux]: TMUX }

    async function install(m: ReturnType<typeof machine>, files: Record<string, string> = withTmux, sums?: Record<string, string>) {
      const from = release(files, sums)
      try {
        const proc = Bun.spawn(['/bin/sh', script], {
          env: { PATH: m.path, HOME: m.home, SHELL: '/bin/zsh', LANG: utf8, LC_ALL: utf8, AFTERHOURS_REPO: 'owner/repo', AFTERHOURS_BASE_URL: from.url, AFTERHOURS_NO_SETUP: '1' },
          stdin: 'ignore',
          stdout: 'pipe',
          stderr: 'pipe',
        })
        const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
        const read = (...path: string[]) => (existsSync(join(m.home, '.afterhours', ...path)) ? readFileSync(join(m.home, '.afterhours', ...path), 'utf8') : null)
        return { out, err, code, asked: from.asked, calls: m.calls(), tmux: read('bin', 'tmux'), added: read('added') }
      } finally {
        from.stop()
      }
    }
    /** It went through to the end, with nothing on stderr. */
    const wentOn = (r: Awaited<ReturnType<typeof install>>) => expect({ err: r.err, code: r.code, installed: r.out.includes('stub-installed') }).toEqual({ err: '', code: 0, installed: true })

    for (const [who, m] of [
      ['a Mac without Homebrew', () => machine({ os: 'mac' })],
      ['a Linux account without sudo', () => machine({ os: 'linux', manager: true, sudo: false })],
      ['a computer with a package manager', () => machine({ manager: true })],
    ] as const) {
      test(`tmux comes from the release: ${who}`, async () => {
        const computer = m()
        const r = await install(computer)
        wentOn(r)
        expect(r.tmux).toBe(TMUX)
        expect(statSync(join(computer.home, '.afterhours', 'bin', 'tmux')).mode & 0o777).toBe(0o755)
        // Nobody else gets into the folder its token goes in.
        expect(statSync(join(computer.home, '.afterhours')).mode & 0o777).toBe(0o700)
        // No package manager, so no password either.
        expect(r.calls).toEqual([])
        // It goes with the folder it's in.
        expect(r.added).toBeNull()
      }, 20_000)
    }

    test('a tmux that is already there is left alone, the system’s or one from before', async () => {
      const own = machine()
      own.stub('tmux', 'exit 0')
      const before = machine()
      mkdirSync(join(before.home, '.afterhours', 'bin'), { recursive: true })
      writeFileSync(join(before.home, '.afterhours', 'bin', 'tmux'), 'from before', { mode: 0o755 })
      for (const [m, tmux] of [[own, null], [before, 'from before']] as const) {
        const r = await install(m)
        wentOn(r)
        expect(r.tmux).toBe(tmux)
        expect(r.asked.filter(name => name.startsWith('tmux'))).toEqual([])
        expect(r.out).not.toContain('What Afterhours needs')
      }
    }, 20_000)

    test('a tmux that isn’t in the release, isn’t the one its checksum is of, or doesn’t run here: the package manager’s instead', async () => {
      const wrong = { [names('mac').tmux]: '0'.repeat(64), [names('linux').tmux]: '0'.repeat(64) }
      const broken = { ...withTmux, [names('mac').tmux]: '#!/bin/sh\nexit 1\n', [names('linux').tmux]: '#!/bin/sh\nexit 1\n' }
      for (const [files, sums] of [[both], [withTmux, wrong], [broken]] as const) {
        const r = await install(machine({ manager: true }), files, sums)
        wentOn(r)
        expect(r.tmux).toBeNull()
        expect(r.added).toBe(`tmux ${mac ? 'brew' : 'apt-get'}\n`)
        expect(r.out).toContain('Installing tmux with')
        if (mac) expect(r.calls).toEqual(['brew install tmux'])
        else if (process.getuid?.() === 0) expect(r.calls).toEqual(['apt-get update -qq', 'apt-get install -y tmux'])
        else expect(r.calls).toContain('sudo apt-get install -y tmux')
      }
    }, 20_000)

    test('no tmux to be had at all: it stops and says so, instead of asking', async () => {
      const r = await install(machine(), both)
      expect(r.code).not.toBe(0)
      expect(r.err).toMatch(/tmux couldn't be downloaded/)
      expect(r.err).not.toContain('[Y/n]')
      expect(r.err).not.toContain('Homebrew')
    }, 20_000)

    test('a cq that isn’t the one its checksum is of: nothing is installed, tmux neither', async () => {
      const m = machine()
      const r = await install(m, withTmux, { [names('mac').cq]: '0'.repeat(64), [names('linux').cq]: '0'.repeat(64) })
      expect(r.code).not.toBe(0)
      expect(r.err).toContain('Nothing was installed')
      expect(existsSync(join(m.home, '.afterhours'))).toBe(false)
    }, 20_000)

    test('Claude Code is installed with its own installer, without asking, and the install goes on', async () => {
      const m = machine({ claude: false })
      // Anthropic's installer, without going online: it puts a claude where the real one does.
      const installer = 'mkdir -p "$HOME/.local/bin"; printf "#!/bin/sh\\nexit 0\\n" > "$HOME/.local/bin/claude"; chmod +x "$HOME/.local/bin/claude"'
      const asked = join(m.home, 'asked')
      m.stub('curl', `case "$*" in *claude.ai*) echo "curl $*" >>"${asked}"; echo '${installer}' ;; *) exec /usr/bin/curl "$@" ;; esac`)
      const r = await install(m)
      wentOn(r)
      expect(r.added).toBe('claude\n')
      expect(readFileSync(asked, 'utf8')).toBe('curl -fsSL https://claude.ai/install.sh\n')
      expect(existsSync(join(m.home, '.local', 'bin', 'claude'))).toBe(true)
    }, 20_000)

    describe('a Mac whose git only opens Apple’s installer', () => {
      /** Without Apple's tools, with their installer's window `open` or not. `then` is what happens during the `$n`th sleep. */
      function bare(open: boolean, then: (tools: string) => string = () => '') {
        const m = machine({ os: 'mac' })
        rmSync(m.tools, { recursive: true })
        const slept = join(m.home, 'slept')
        m.stub('xcrun', `[ -e "${m.tools}/sdk" ]`)
        m.stub('pgrep', open ? 'exit 0' : 'exit 1')
        m.stub('sleep', `echo z >>"${slept}"\nn=$(($(wc -l <"${slept}")))\n${then(m.tools)}`)
        return { ...m, slept: () => (existsSync(slept) ? readFileSync(slept, 'utf8').trim().split('\n').length : 0) }
      }

      test('that is started, and waited for until the compiler has what it needs too', async () => {
        // git after longer than a closed window is given, and the SDK a little later.
        const m = bare(true, tools => `case "$n" in 20) mkdir -p "${tools}/usr/bin"; : >"${tools}/usr/bin/git"; chmod +x "${tools}/usr/bin/git" ;; 23) : >"${tools}/sdk" ;; esac`)
        const r = await install(m)
        wentOn(r)
        expect(r.calls).toEqual(['xcode-select --install'])
        expect(m.slept()).toBe(23)
        expect(r.out).toContain('click Install')
        expect(r.out).toContain("Apple's tools are installed.")
        expect(r.added).toBe('apple-tools\n')
      }, 20_000)

      test('not for an Xcode that can’t build anything yet (its license wasn’t accepted): git is there', async () => {
        const m = machine({ os: 'mac' })
        m.stub('xcrun', 'exit 69')
        const r = await install(m)
        wentOn(r)
        expect(r.calls).toEqual([])
      }, 20_000)

      test('closed, but with another git: it goes on', async () => {
        const m = bare(false)
        m.stub('git', 'echo "git version 2.52.0"')
        const r = await install(m)
        wentOn(r)
        expect(r.out).toContain('another git here')
        expect(r.added).toBeNull()
      }, 20_000)

      test('closed instead: it stops, and says what to do', async () => {
        const m = bare(false)
        const r = await install(m)
        expect(r.code).not.toBe(0)
        expect(m.slept()).toBe(14)
        // A Mac that has them all along (like the ones this runs on), but is set to use others, is told that.
        expect(r.err).toContain(existsSync('/Library/Developer/CommandLineTools/usr/bin/git') ? 'sudo xcode-select --reset' : 'Run this again and click Install')
        expect(r.asked).toEqual([])
        expect(existsSync(join(m.home, '.afterhours'))).toBe(false)
      }, 20_000)
    })

    test('Linux without git: installed where that’s possible, and otherwise it goes on without', async () => {
      const can = await install(machine({ os: 'linux', manager: true, without: ['git'] }))
      wentOn(can)
      expect(can.calls.filter(c => c.startsWith('apt-get'))).toEqual(['apt-get update -qq', 'apt-get install -y git'])
      expect(can.out).not.toContain('no git')
      expect(can.added).toBe('git apt-get\n')
      const cannot = await install(machine({ os: 'linux', manager: true, sudo: false, without: ['git'] }))
      if (process.getuid?.() === 0) return
      wentOn(cannot)
      expect(cannot.calls).toEqual([])
      expect(cannot.out).toContain("There's no git, and it couldn't be installed. Afterhours works without it")
      expect(cannot.tmux).toBe(TMUX)
      expect(cannot.added).toBeNull()
    }, 20_000)

    test('Linux without curl, and no way to get it: it stops and says why', async () => {
      const r = await install(machine({ os: 'linux', without: ['curl'] }))
      expect(r.code).not.toBe(0)
      expect(r.err).toContain("curl isn't here and couldn't be installed")
    }, 20_000)
  })
})

// Windows' own PowerShell, or PowerShell 7 where that's here (GitHub's Macs and Linux machines have it).
const powershell = Bun.which('powershell.exe') ?? Bun.which('pwsh')

describe.skipIf(!powershell)('install.ps1 gets Git for Windows', () => {
  const root = mkdtempSync(join(tmpdir(), 'cq-git-'))
  afterAll(() => rmSync(root, { recursive: true, force: true }))
  // Its own functions, with stand-ins for winget, the network, the signature check and starting programs.
  const harness = join(root, 'harness.ps1')
  writeFileSync(
    harness,
    `
$ErrorActionPreference = 'Stop'
function Did($what) { [Console]::Out.WriteLine($what) }
# All of it but the last lines, which run it.
. ([scriptblock]::Create(([IO.File]::ReadAllText($env:T_SCRIPT) -replace '(?s)\\r?\\ntry \\{\\r?\\n  Install-Afterhours.*$', '')))
$env:PATH = ''
$script:installed = $false
function Say($text) { Did "say $text" }
function Refresh-Path {}
function Find-GitBash { if ($script:installed) { 'bash.exe' } }
if ($env:T_WINGET) { function winget.exe { Did "winget $args"; $script:installed = $env:T_WINGET -eq 'works' } }
$env:PROCESSOR_ARCHITECTURE = $env:T_ARCH
$env:PROCESSOR_ARCHITEW6432 = ''
function Invoke-RestMethod { param([switch]$UseBasicParsing, $Uri) Did "ask $Uri"; ConvertFrom-Json $env:T_RELEASE }
function Invoke-WebRequest {
  param([switch]$UseBasicParsing, $Uri, $OutFile)
  Did "download $Uri"
  $script:setup = $OutFile
  if ($env:T_FILE) { Copy-Item -LiteralPath $env:T_FILE -Destination $OutFile } else { Set-Content -LiteralPath $OutFile 'setup' }
}
if ($env:T_STATUS) {
  function Get-AuthenticodeSignature {
    param($LiteralPath)
    if (-not (Test-Path -LiteralPath $LiteralPath)) { throw 'nothing to check' }
    $certificate = if ($env:T_SIGNER) { New-Object psobject | Add-Member -PassThru -MemberType ScriptMethod -Name GetNameInfo -Value { param($type, $issuer) if ($type -eq 'SimpleName' -and -not $issuer) { $env:T_SIGNER } } }
    New-Object psobject -Property @{ Status = $env:T_STATUS; SignerCertificate = $certificate }
  }
}
function Start-Process {
  param($FilePath, $ArgumentList, [switch]$Wait)
  if (-not (Test-Path -LiteralPath $FilePath)) { throw 'nothing to run' }
  Did "run $(Split-Path -Leaf $FilePath) $ArgumentList$(if ($Wait) { ', and wait' })"
  $script:installed = $true
}
try { Install-Git } catch { Did "error $($_.Exception.Message)" }
Did "left $(if ($script:setup) { Test-Path -LiteralPath $script:setup })"
`,
  )
  const at = 'https://github.com/git-for-windows/git/releases/download/v2.56.1.windows.2'
  // What their release has, in its order.
  const files = ['Git-2.56.1.2-32-bit.exe', 'Git-2.56.1.2-64-bit.exe', 'Git-2.56.1.2-64-bit.tar.bz2', 'Git-2.56.1.2-arm64.exe', 'MinGit-2.56.1.2-64-bit.zip', 'PortableGit-2.56.1.2-64-bit.7z.exe']
  const newest = JSON.stringify({ assets: files.map(name => ({ name, size: 75_000_000, browser_download_url: `${at}/${name}` })) })
  const maker = 'Johannes Schindelin'

  /** What it did, in order, on a PC with this winget (or none), whose download is signed like this. */
  async function getGit(o: { winget?: 'works' | 'fails'; arch?: 'AMD64' | 'ARM64'; status?: string; signer?: string; file?: string } = {}): Promise<string[]> {
    const { winget = '', arch = 'AMD64', status = 'Valid', signer = maker, file = '' } = o
    const env: Record<string, string | undefined> = { ...process.env, T_SCRIPT: join(repo, 'install.ps1'), T_WINGET: winget, T_ARCH: arch, T_RELEASE: newest, T_STATUS: status, T_SIGNER: signer, T_FILE: file }
    // PowerShell 7's modules, when that's where the tests were started: Windows' own can't load them.
    delete env.PSModulePath
    const proc = Bun.spawn([powershell!, '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', harness], { env, stdin: 'ignore', stdout: 'pipe', stderr: 'inherit' })
    const out = await new Response(proc.stdout).text()
    return out.split(/\r?\n/).filter(line => line && !line.startsWith('say '))
  }
  const ask = 'ask https://api.github.com/repos/git-for-windows/git/releases/latest'
  const quietly = '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP-, and wait'

  test('without winget, with Git’s own installer: downloaded, checked, run quietly, and cleared away', async () => {
    expect(await getGit()).toEqual([ask, `download ${at}/Git-2.56.1.2-64-bit.exe`, `run Git-2.56.1.2-64-bit.exe ${quietly}`, 'left False'])
    expect(await getGit({ arch: 'ARM64' })).toEqual([ask, `download ${at}/Git-2.56.1.2-arm64.exe`, `run Git-2.56.1.2-arm64.exe ${quietly}`, 'left False'])
  }, 60_000)

  test('winget comes first, and its installer only when that didn’t work', async () => {
    const winget = 'winget install --id Git.Git -e --source winget --accept-package-agreements --accept-source-agreements'
    expect(await getGit({ winget: 'works' })).toEqual([winget, 'left '])
    expect(await getGit({ winget: 'fails' })).toEqual([winget, ask, `download ${at}/Git-2.56.1.2-64-bit.exe`, `run Git-2.56.1.2-64-bit.exe ${quietly}`, 'left False'])
  }, 60_000)

  test('an installer its maker didn’t sign, or that was changed since, is never run', async () => {
    for (const signed of [{ status: 'NotSigned', signer: '' }, { status: 'Valid', signer: 'Somebody Else' }, { status: 'HashMismatch', signer: maker }, { status: 'NotTrusted', signer: maker }]) {
      const did = await getGit(signed)
      expect(did.filter(d => d.startsWith('run'))).toEqual([])
      expect(did.at(-2)).toStartWith('error The installer it downloaded is not signed by')
      expect(did.at(-1)).toBe('left False')
    }
  }, 60_000)

  test('what it installed is noted for cq uninstall --all, and nothing that was there or didn’t install', async () => {
    const steps = join(root, 'steps.ps1')
    writeFileSync(
      steps,
      `
# Its own steps 1 and 2, on a Windows new enough, with stand-ins for looking and installing.
. ([scriptblock]::Create(([IO.File]::ReadAllText($env:T_SCRIPT) -replace '(?s)\\r?\\ntry \\{\\r?\\n  Install-Afterhours.*$', '').Replace('[Environment]::OSVersion.Version.Build', '26100')))
function Step($text) { if ($text -like '3.*') { throw 'far enough' } }
$script:git = $env:T_GIT
$script:claude = $env:T_CLAUDE
function Find-GitBash { if ($script:git -eq 'here') { 'bash.exe' } }
function Find-Claude { if ($script:claude -eq 'here') { 'claude.exe' } }
function Refresh-Path {}
function Install-Git { if ($script:git -eq 'missing') { $script:git = 'here' } }
function powershell.exe { if ($script:claude -eq 'missing') { $script:claude = 'here' } }
try { Install-Afterhours } catch { [Console]::Out.Write($_.Exception.Message) }
`,
    )
    type Was = 'here' | 'missing' | 'cannot'
    const noted = async (git: Was, claude: Was) => {
      const home = join(root, `git ${git}, claude ${claude}`)
      const env: Record<string, string | undefined> = { ...process.env, T_SCRIPT: join(repo, 'install.ps1'), T_GIT: git, T_CLAUDE: claude, CQ_HOME: home, AFTERHOURS_REPO: 'owner/repo' }
      delete env.PSModulePath
      const proc = Bun.spawn([powershell!, '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', steps], { env, stdin: 'ignore', stdout: 'pipe', stderr: 'inherit' })
      const out = await new Response(proc.stdout).text()
      return { note: readAdded(join(home, 'added')), done: out.endsWith('far enough') }
    }
    const all = await Promise.all([noted('missing', 'missing'), noted('here', 'missing'), noted('here', 'here'), noted('cannot', 'missing'), noted('here', 'cannot')])
    expect(all).toEqual([
      { note: new Map([['git', ''], ['claude', '']]), done: true },
      { note: new Map([['claude', '']]), done: true },
      { note: null, done: true },
      { note: null, done: false },
      { note: null, done: false },
    ])
  }, 60_000)

  test('AFTERHOURS_NO_SETUP=1 starts it and asks nothing; without it, cq setup runs', async () => {
    const last = join(root, 'last.ps1')
    writeFileSync(
      last,
      `
# Its own last step, with a stand-in for cq.exe that says how it was called.
$text = [IO.File]::ReadAllText($env:T_SCRIPT)
$from = $text.IndexOf('# --- 4. cq setup')
$to = [regex]::Match($text, '(?m)^# Inside a function').Index
function Say($text) { [Console]::Out.WriteLine($text) }
function Step($text) {}
function Fail($text) { throw $text }
function cq-stand-in { [Console]::Out.WriteLine("cq $args"); $global:LASTEXITCODE = [int]$env:T_EXIT }
$cq = 'cq-stand-in'
. ([scriptblock]::Create('function Last-Step {' + $text.Substring($from, $to - $from)))
try { Last-Step } catch { [Console]::Out.WriteLine("failed: $($_.Exception.Message)") }
`,
    )
    const run = async (noSetup: string | undefined, exit = '0') => {
      const env: Record<string, string | undefined> = { ...process.env, T_SCRIPT: join(repo, 'install.ps1'), T_EXIT: exit, AFTERHOURS_NO_SETUP: noSetup }
      delete env.PSModulePath
      const proc = Bun.spawn([powershell!, '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', last], { env, stdin: 'ignore', stdout: 'pipe', stderr: 'inherit' })
      return (await new Response(proc.stdout).text()).split(/\r?\n/).filter(Boolean)
    }
    const [quiet, asked, broken] = await Promise.all([run('1'), run(undefined), run('1', '1')])
    expect(quiet[0]).toBe('cq install')
    expect(quiet[1]).toStartWith('Installed.')
    expect(quiet).not.toContain('cq setup')
    expect(asked[0]).toBe('cq setup')
    expect(broken).toHaveLength(2)
    expect(broken[1]).toStartWith('failed: Afterhours is installed, but did not start.')
  }, 60_000)

  test.skipIf(posix)('with Windows’ own check: neither what Microsoft signed nor what nobody did', async () => {
    const unsigned = join(root, 'unsigned.exe')
    writeFileSync(unsigned, 'MZ')
    for (const file of [powershell!, unsigned]) {
      const did = await getGit({ status: '', file })
      expect(did.filter(d => d.startsWith('run'))).toEqual([])
      expect(did.at(-2)).toEndWith('so it was not run.')
    }
  }, 60_000)
})

describe('cq install gets what’s missing', () => {
  const root = mkdtempSync(join(tmpdir(), 'cq-get-'))
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  test.skipIf(!posix)('a program of the system’s comes before the one in ~/.afterhours/bin', () => {
    const [home, path] = [join(root, 'home'), join(root, 'path')]
    const put = (dir: string) => (mkdirSync(dir, { recursive: true }), writeFileSync(join(dir, 'cq-test-tool'), '', { mode: 0o755 }), join(dir, 'cq-test-tool'))
    const find = () => {
      const code = `import { findExecutable } from ${JSON.stringify(join(repo, 'src', 'shared', 'config.ts'))}; console.log(findExecutable('cq-test-tool'))`
      return Bun.spawnSync([process.execPath, '-e', code], { env: { ...process.env, CQ_HOME: home, PATH: `${path}${delimiter}${process.env.PATH}` } }).stdout.toString().trim()
    }
    expect(find()).toBe('null')
    const ours = put(join(home, 'bin'))
    expect(find()).toBe(ours)
    expect(find()).not.toBe(put(path))
    expect(find()).toBe(join(path, 'cq-test-tool'))
  }, 20_000)

  /** ensureTmux on a computer without one, against this release; `byPackage` is what the package manager does, if there is one. */
  async function getTmux(files: Record<string, string>, o: { sums?: Record<string, string>; byPackage?: boolean } = {}) {
    const from = release(files, o.sums)
    // Where nothing has been yet: `cq setup` can come first.
    const to = join(mkdtempSync(join(root, 'home-')), '.afterhours', 'bin', 'tmux')
    const said: string[] = []
    const noted: string[] = []
    let packages = 0
    try {
      const ok = await ensureTmux({
        find: () => (existsSync(to) ? to : packages > 0 && o.byPackage ? '/usr/bin/tmux' : null),
        from: from.url,
        to,
        byPackage: () => (packages++, { ok: o.byPackage === true, ran: o.byPackage !== undefined, by: 'apt-get' }),
        say: line => said.push(line),
        again: 'cq setup',
        note: (what, by) => void noted.push(`${what} ${by}`),
      })
      return { ok, packages, noted, said: said.join('\n'), tmux: existsSync(to) ? readFileSync(to, 'utf8') : null, left: readdirSync(join(to, '..')), mode: statSync(join(to, '..', '..')).mode & 0o777 }
    } finally {
      from.stop()
    }
  }
  const tmux = releaseAsset().replace('cq-', 'tmux-')

  test.skipIf(!posix)('tmux, as one file from the release', async () => {
    const r = await getTmux({ [tmux]: TMUX })
    expect(r).toMatchObject({ ok: true, packages: 0, noted: [], tmux: TMUX, left: ['tmux'], mode: 0o700 })
    expect(r.said).toContain('Installed tmux 3.8a')
  }, 20_000)

  test.skipIf(!posix)('or with the package manager, when that isn’t there, isn’t right or doesn’t run', async () => {
    for (const [files, sums] of [[{}], [{ [tmux]: TMUX }, { [tmux]: '0'.repeat(64) }], [{ [tmux]: '#!/bin/sh\nexit 1\n' }]] as [Record<string, string>, Record<string, string>?][]) {
      expect(await getTmux(files, { sums, byPackage: true })).toMatchObject({ ok: true, packages: 1, noted: ['tmux apt-get'], tmux: null, left: [] })
    }
    const neither = await getTmux({}, {})
    expect(neither).toMatchObject({ ok: false, packages: 1, noted: [] })
    expect(neither.said).toMatch(/Couldn't install tmux \(no package manager found\)\. .*, then run cq setup again\.$/)
  }, 20_000)

  test.skipIf(!posix)('and nothing when there is a tmux', async () => {
    const never = () => {
      throw new Error('nothing to get')
    }
    expect(await ensureTmux({ find: () => '/usr/bin/tmux', from: 'http://127.0.0.1:1', byPackage: never, say: never })).toBe(true)
  })

  /** ensureDevTools on a Mac where git is there after `after` looks (never: null) and the rest 3 later, with Apple's window `open`. */
  async function getTools(o: { after: number | null; open?: boolean; tty?: boolean }) {
    const said: string[] = []
    const noted: string[] = []
    let [started, looks] = [0, 0]
    const ok = await ensureDevTools({
      has: () => o.after !== null && looks >= o.after,
      complete: () => o.after !== null && looks >= o.after + 3,
      start: () => void started++,
      installerOpen: () => o.open ?? true,
      sleep: async () => void looks++,
      tty: o.tty ?? true,
      say: line => said.push(line),
      note: what => void noted.push(what),
    })
    return { ok, started, looks, noted, said: said.join('\n') }
  }

  test('Apple’s tools: their installer is started once and waited for, however long it takes', async () => {
    expect(await getTools({ after: 0 })).toEqual({ ok: true, started: 0, looks: 0, noted: [], said: '' })
    const r = await getTools({ after: 200 })
    expect(r).toMatchObject({ ok: true, started: 1, looks: 203, noted: ['apple-tools'] })
    expect(r.said).toContain('click Install')
  })

  test('Apple’s tools: closed, or with nobody there to click, it goes on without them', async () => {
    expect(await getTools({ after: null, open: false })).toMatchObject({ ok: false, started: 1, looks: 15, noted: [] })
    const nobody = await getTools({ after: null, tty: false })
    expect(nobody).toMatchObject({ ok: false, started: 0, looks: 0 })
    expect(nobody.said).toContain('xcode-select --install')
  })

  test.skipIf(!mac)('a Mac has them when the folder it’s set to has git in it', () => {
    const was = process.env.DEVELOPER_DIR
    expect(hasDevTools()).toBe(true)
    try {
      process.env.DEVELOPER_DIR = root
      expect(hasDevTools()).toBe(false)
    } finally {
      if (was === undefined) delete process.env.DEVELOPER_DIR
      else process.env.DEVELOPER_DIR = was
    }
  })
})

describe('updating itself', () => {
  const at = (installed: boolean, restarts: boolean, container = false) => () => ({ installed, restarts, container })

  test('a release can, when it’s the one that’s installed and something starts it again', () => {
    expect(updateByHand({ kind: 'release' }, at(true, true))).toBeNull()
    // WSL without systemd, or another computer's leftovers: it would end and stay ended.
    expect(updateByHand({ kind: 'release' }, at(true, false))).toEqual({ say: expect.stringContaining('then start it again'), run: expect.stringMatching(/ update$/) })
    expect(updateByHand({ kind: 'release' }, at(false, true))?.run).toMatch(/ update$/)
  })

  test('the rest says what to do instead', () => {
    const never = () => {
      throw new Error('nothing to look at')
    }
    expect(updateByHand({ kind: 'homebrew', cq: '/opt/homebrew/bin/cq' }, never)?.run).toBe('brew upgrade afterhours')
    expect(updateByHand({ kind: 'source', dir: '/code/afterhours' }, never)?.run).toContain('git pull')
    expect(updateByHand({ kind: 'release' }, at(false, false, true))).toEqual({ say: expect.stringContaining('Get the new image'), run: null })
    // Installed inside a container, it's updated like anywhere else that nothing starts it.
    expect(updateByHand({ kind: 'release' }, at(true, false, true))?.run).toMatch(/ update$/)
  })
})

test('the command that installs it again goes to the state folder in use', () => {
  const at = 'https://github.com/aryalskanda/afterhours/releases/latest/download'
  expect(installerLine(false, null)).toBe(`curl -fsSL ${at}/install.sh | sh`)
  // Before sh, not curl: that's what reads it.
  expect(installerLine(false, '/data/my ah')).toBe(`curl -fsSL ${at}/install.sh | CQ_HOME='/data/my ah' sh`)
  expect(installerLine(true, null)).toBe(`irm ${at}/install.ps1 | iex`)
  expect(installerLine(true, 'D:\\ah')).toStartWith('$env:CQ_HOME = ')
})
