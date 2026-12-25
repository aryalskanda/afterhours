import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { checksumFor, releaseAsset } from '../src/daemon/release'
import { keepAwakeCommand } from '../src/platform/desktop'
import { installCommand, installHint, isMac, removeLine } from '../src/platform/os'
import { launchdPlist, noServiceHelp, plistHome, serviceEnvFile, sessionEnv, systemdUnit, unitHome } from '../src/platform/service'
import { cleanEnv, CQ_HOME } from '../src/shared/config'

describe('the background service', () => {
  // A unit file is for Linux: its paths (CQ_HOME, PATH) are this machine's, so it's checked where it runs.
  test.skipIf(process.platform === 'win32')('systemd: restarts after a crash or an update, but stopping it leaves the Claude sessions running', () => {
    const unit = systemdUnit('/home/me/.afterhours/bin/cq')
    expect(unit).toContain('ExecStart="/home/me/.afterhours/bin/cq" daemon')
    expect(unit).toContain('Restart=on-failure')
    expect(unit).toContain('KillMode=process')
    expect(unit).toContain(`Environment="CQ_HOME=${CQ_HOME}"`)
    expect(unit).toContain(`EnvironmentFile=-${serviceEnvFile}`)
    expect(unit).toContain('WantedBy=default.target')
    // systemd refuses a quoted WorkingDirectory ("path is not absolute").
    expect(unit).toMatch(/^WorkingDirectory=\/[^"\n]*$/m)
    // Setup run a few times in a row starts it each time, instead of leaving it stopped.
    expect(unit.split('[Service]')[0]).toContain('\nStartLimitIntervalSec=0\n')
  })

  test("systemd: paths with % or spaces don't break the unit", () => {
    const unit = systemdUnit('/opt/odd dir/100%/cq')
    expect(unit).toContain('ExecStart="/opt/odd dir/100%%/cq" daemon')
  })

  test('launchd: the plist runs the program as the daemon, escaped', () => {
    const plist = launchdPlist('/Users/me/A&B/cq-launcher')
    expect(plist).toContain('<string>/Users/me/A&amp;B/cq-launcher</string><string>daemon</string>')
    expect(plist).toContain('<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>')
  })

  test('systemd: your own services are found after su or sudo -u too', () => {
    const own = import.meta.dir
    const found = { XDG_RUNTIME_DIR: own, DBUS_SESSION_BUS_ADDRESS: `unix:path=${own}/bus` }
    expect([undefined, '', '/run/user/0'].map(set => sessionEnv(set, own))).toEqual([found, found, found])
    // As a login leaves it, or without a folder to lead to: nothing is changed.
    expect([own, `${own}/`].map(set => sessionEnv(set, own))).toEqual([{}, {}])
    expect(sessionEnv('/somewhere', join(own, 'nothing-here'))).toEqual({})
  })

  test('its own file says which state folder it was set up with, whatever is in the name', () => {
    expect(plistHome(launchdPlist('/x/cq-launcher'))).toBe(CQ_HOME)
    expect(plistHome('<key>CQ_HOME</key><string>/Users/me/A&amp;B &lt;1&gt; &amp;lt;</string>')).toBe('/Users/me/A&B <1> &lt;')
    // On Windows the paths in it have backslashes, which a unit file never does.
    if (process.platform !== 'win32') expect(unitHome(systemdUnit('/x/cq'))).toBe(CQ_HOME)
    expect(unitHome('Environment="PATH=/bin"\nEnvironment="CQ_HOME=/srv/100%% \\"mine\\" a\\\\b"\n')).toBe('/srv/100% "mine" a\\b')
    for (const read of [plistHome, unitHome]) expect(read('something else')).toBeNull()
  })

  test('without a service manager it says how to run it instead', () => {
    expect(noServiceHelp()).toContain('cq daemon')
  })
})

describe('updates', () => {
  test('the release file for each system', () => {
    expect(releaseAsset('darwin', 'arm64')).toBe('cq-darwin-arm64')
    expect(releaseAsset('darwin', 'x64')).toBe('cq-darwin-x64')
    expect(releaseAsset('linux', 'arm64')).toBe('cq-linux-arm64')
    expect(releaseAsset('linux', 'x64')).toBe('cq-linux-x64')
    // One Windows build: Windows on Arm runs x64 programs as they are.
    expect(releaseAsset('win32', 'x64')).toBe('cq-windows-x64.exe')
    expect(releaseAsset('win32', 'arm64')).toBe('cq-windows-x64.exe')
  })

  test('checksums are read from a SHA256SUMS file', () => {
    const a = 'a'.repeat(64)
    const b = 'B'.repeat(64)
    const sums = `${a}  cq-darwin-arm64\n${b} *cq-linux-x64\n`
    expect(checksumFor(sums, 'cq-darwin-arm64')).toBe(a)
    expect(checksumFor(sums, 'cq-linux-x64')).toBe(b.toLowerCase())
    expect(checksumFor(sums, 'cq-linux-arm64')).toBeNull()
  })
})

describe('what Claude sessions get from the environment', () => {
  test('a headless sign-in token and proxies pass; nesting markers and anything else stay out', () => {
    const saved = { ...process.env }
    try {
      Object.assign(process.env, { CLAUDE_CODE_OAUTH_TOKEN: 'tok', HTTPS_PROXY: 'http://proxy:3128', CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli', SECRET_THING: 'x' })
      const env = cleanEnv()
      expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe('tok')
      expect(env.HTTPS_PROXY).toBe('http://proxy:3128')
      expect(env.CLAUDECODE).toBeUndefined()
      expect(env.CLAUDE_CODE_ENTRYPOINT).toBeUndefined()
      expect(env.SECRET_THING).toBeUndefined()
    } finally {
      for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
      Object.assign(process.env, saved)
    }
  })

  test('a shell and a locale that exist on this system', async () => {
    const saved = { ...process.env }
    try {
      delete process.env.SHELL
      delete process.env.LANG
      const env = cleanEnv()
      if (process.platform === 'win32') {
        // Claude Code finds Git Bash itself; a POSIX shell path would mislead it. Windows' own variables stay.
        expect(env.SHELL).toBeUndefined()
        expect(env.SystemRoot).toBeTruthy()
        expect(env.PATH).toContain('System32')
        return
      }
      expect(await Bun.file(env.SHELL!).exists()).toBe(true)
      expect(env.LANG).toBe(process.platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8')
    } finally {
      Object.assign(process.env, saved)
    }
  })
})

describe('desktop bits', () => {
  test('staying awake ends with the daemon', () => {
    const argv = keepAwakeCommand(4242)
    if (isMac) expect(argv).toEqual(['caffeinate', '-i', '-w', '4242'])
    // Windows: it holds while powershell's input is open, which closes when the daemon ends.
    else if (process.platform === 'win32') expect(argv?.join(' ')).toContain('SetThreadExecutionState')
    else if (argv) expect(argv.join(' ')).toContain('kill -0 4242')
  })

  test('install hints name a package manager', () => {
    expect(installHint('tmux')).toMatch(/tmux/)
    if (isMac) expect(installHint('tmux')).toBe('brew install tmux')
  })
})

describe('installCommand', () => {
  const only = (...bins: string[]) => (bin: string) => (bins.includes(bin) ? `/usr/bin/${bin}` : null)

  test('what installs a package without asking, for each package manager', () => {
    const user = { root: false, mac: false, windows: false }
    expect(installCommand('tmux', { ...user, which: only('apt-get', 'sudo') })).toEqual([
      ['sudo', 'apt-get', 'update', '-qq'],
      ['sudo', 'apt-get', 'install', '-y', 'tmux'],
    ])
    expect(installCommand('tmux', { ...user, which: only('dnf', 'sudo') })).toEqual([['sudo', 'dnf', 'install', '-y', 'tmux']])
    expect(installCommand('tmux', { ...user, which: only('yum', 'sudo') })).toEqual([['sudo', 'yum', 'install', '-y', 'tmux']])
    expect(installCommand('tmux', { ...user, which: only('pacman', 'sudo') })).toEqual([['sudo', 'pacman', '-S', '--needed', '--noconfirm', 'tmux']])
    expect(installCommand('tmux', { ...user, which: only('zypper', 'sudo') })).toEqual([['sudo', 'zypper', 'install', '-y', 'tmux']])
    expect(installCommand('tmux', { ...user, which: only('apk', 'sudo') })).toEqual([['sudo', 'apk', 'add', 'tmux']])
    expect(installCommand('tmux', { ...user, which: only('xbps-install', 'sudo') })).toEqual([['sudo', 'xbps-install', '-Sy', 'tmux']])
    // Homebrew on Linux when it's the only one (no sudo).
    expect(installCommand('tmux', { ...user, which: only('brew') })).toEqual([['brew', 'install', 'tmux']])
  })

  test('as root there is no sudo; without root and without sudo there is nothing to run', () => {
    expect(installCommand('tmux', { root: true, mac: false, windows: false, which: only('apt-get') })).toEqual([
      ['apt-get', 'update', '-qq'],
      ['apt-get', 'install', '-y', 'tmux'],
    ])
    expect(installCommand('tmux', { root: false, mac: false, windows: false, which: only('apt-get') })).toBeNull()
  })

  test('what removes it again, for each of them, and lets the package manager ask', () => {
    const line = (manager: string) => removeLine('tmux', manager, false)
    expect(['apt-get', 'dnf', 'yum', 'pacman', 'zypper', 'apk', 'xbps-install', 'brew'].map(line)).toEqual([
      'sudo apt remove tmux',
      'sudo dnf remove tmux',
      'sudo yum remove tmux',
      'sudo pacman -R tmux',
      'sudo zypper remove tmux',
      'sudo apk del tmux',
      'sudo xbps-remove tmux',
      'brew uninstall tmux',
    ])
    expect(removeLine('git', 'apt-get', true)).toBe('apt remove git')
    expect(line('nix')).toBeNull()
  })

  test('a Mac needs Homebrew; Windows and an unknown system get nothing', () => {
    expect(installCommand('tmux', { mac: true, windows: false, which: only('brew') })).toEqual([['brew', 'install', 'tmux']])
    expect(installCommand('tmux', { mac: true, windows: false, which: only() })).toBeNull()
    expect(installCommand('tmux', { windows: true, which: only('apt-get', 'sudo') })).toBeNull()
    expect(installCommand('tmux', { root: true, mac: false, windows: false, which: only() })).toBeNull()
  })
})
