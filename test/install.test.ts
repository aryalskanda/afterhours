// install.sh, the line people paste: its download path, run with the real /bin/sh against a local
// "release", in a throwaway home. Nothing on the machine it runs on is installed.

import { describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const script = join(import.meta.dir, '..', 'install.sh')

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
          env: { PATH: `${stubs}:/usr/bin:/bin`, HOME: home, SHELL: '/bin/zsh', LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8', AFTERHOURS_REPO: 'owner/repo', AFTERHOURS_BASE_URL: base, AFTERHOURS_NO_SETUP: '1' },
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

  // What a friend on a fresh machine has: no tmux or no Claude Code, and nobody to ask (a pipe, ssh without a tty).
  describe.skipIf(process.platform === 'win32')('with something missing', () => {
    const hidden = new Set(['tmux', 'claude', 'sudo', 'apt-get', 'dnf', 'yum', 'pacman', 'zypper', 'apk', 'xbps-install', 'brew'])
    const mac = process.platform === 'darwin'

    /** A machine without tmux: every tool in /usr/bin and /bin but the installers and tmux, plus stubs. Or with tmux, and without Claude Code. */
    function machine(o: { manager: boolean; claude?: boolean }) {
      const root = mkdtempSync(join(tmpdir(), 'cq-install-'))
      const home = join(root, 'home')
      const bin = join(root, 'bin')
      const calls = join(root, 'calls')
      mkdirSync(home)
      mkdirSync(bin)
      writeFileSync(calls, '')
      for (const dir of ['/usr/bin', '/bin']) {
        for (const name of readdirSync(dir)) {
          if (hidden.has(name) || existsSync(join(bin, name))) continue
          try {
            symlinkSync(join(dir, name), join(bin, name))
          } catch {
            // Already there.
          }
        }
      }
      const stub = (name: string, body: string) => {
        writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`)
        chmodSync(join(bin, name), 0o755)
      }
      if (o.claude === false) {
        stub('tmux', 'exit 0')
        // Anthropic's installer, without going online: it puts a claude where the real one does.
        const installer = 'mkdir -p "$HOME/.local/bin"; printf "#!/bin/sh\\nexit 0\\n" > "$HOME/.local/bin/claude"; chmod +x "$HOME/.local/bin/claude"'
        rmSync(join(bin, 'curl'), { force: true })
        stub('curl', `case "$*" in *claude.ai*) echo "curl $*" >> "${calls}"; echo '${installer}' ;; *) exec /usr/bin/curl "$@" ;; esac`)
      } else stub('claude', 'exit 0')
      if (o.manager) {
        // The package manager "installs" tmux by putting one on the path.
        const manager = mac ? 'brew' : 'apt-get'
        stub(manager, `echo "${manager} $*" >> "${calls}"\ncase "$*" in *install*tmux*) printf '#!/bin/sh\\nexit 0\\n' > "${bin}/tmux"; chmod +x "${bin}/tmux" ;; esac`)
        if (!mac) stub('sudo', `echo "sudo $*" >> "${calls}"\nexec "$@"`)
      }
      return { root, home, bin, calls }
    }

    const cq = '#!/bin/sh\ncase "$1" in version) echo 9.9.9 ;; install) echo stub-installed ;; esac\n'
    const asset = `cq-${mac ? 'darwin' : 'linux'}-${process.arch === 'arm64' ? 'arm64' : 'x64'}`
    const sum = new Bun.CryptoHasher('sha256').update(cq).digest('hex')

    async function install(m: ReturnType<typeof machine>) {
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
        const proc = Bun.spawn(['/bin/sh', script], {
          env: { PATH: m.bin, HOME: m.home, SHELL: '/bin/zsh', LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8', AFTERHOURS_REPO: 'owner/repo', AFTERHOURS_BASE_URL: `http://127.0.0.1:${server.port}`, AFTERHOURS_NO_SETUP: '1' },
          stdin: 'ignore',
          stdout: 'pipe',
          stderr: 'pipe',
        })
        const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
        return { out, err, code }
      } finally {
        server.stop(true)
      }
    }

    test('tmux is installed with the package manager, without asking, and the install goes on', async () => {
      const m = machine({ manager: true })
      try {
        const r = await install(m)
        expect(r.err).toBe('')
        expect(r.code).toBe(0)
        expect(r.out).toContain('Installing what Afterhours uses: tmux')
        expect(r.out).toContain('stub-installed')
        const calls = readFileSync(m.calls, 'utf8').trim().split('\n')
        if (mac) expect(calls).toEqual(['brew install tmux'])
        else if (process.getuid?.() === 0) expect(calls.some(c => c.startsWith('apt-get install -y tmux'))).toBe(true)
        else expect(calls).toContain('sudo apt-get install -y tmux')
      } finally {
        rmSync(m.root, { recursive: true, force: true })
      }
    })

    test('Claude Code is installed with its own installer, without asking, and the install goes on', async () => {
      const m = machine({ manager: false, claude: false })
      try {
        const r = await install(m)
        expect(r.err).toBe('')
        expect(r.code).toBe(0)
        expect(readFileSync(m.calls, 'utf8')).toBe('curl -fsSL https://claude.ai/install.sh\n')
        expect(existsSync(join(m.home, '.local', 'bin', 'claude'))).toBe(true)
        expect(r.out).toContain('stub-installed')
      } finally {
        rmSync(m.root, { recursive: true, force: true })
      }
    })

    test('no package manager: it stops and says so, instead of asking', async () => {
      const m = machine({ manager: false })
      try {
        const r = await install(m)
        expect(r.code).not.toBe(0)
        expect(r.err).toMatch(/tmux/)
        expect(r.err).not.toContain('[Y/n]')
      } finally {
        rmSync(m.root, { recursive: true, force: true })
      }
    })
  })
})
