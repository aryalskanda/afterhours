// `cq web`: who may see the page, what it says for each system and install, and the command itself,
// with and without a daemon. Browsers are stand-ins, and every home and port is a throwaway.

import { afterAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { MachineMessage, Request as AppRequest, Result, Snapshot } from '@afterhours/protocol'
import { formatChecks, type Check } from '../src/cli/doctor'
import { installKind, updateLine } from '../src/cli/install'
import { shellQuote } from '../src/cli/util'
import { localHost, sshAddress, tunnelHelp, Web, type Control } from '../src/cli/web'
import { claudeRemoval, groups, type Env } from '../src/cli/web-commands'
import { found, page, type PageInfo } from '../src/cli/web-page'
import { inContainer, isWsl } from '../src/platform/os'
import { findExecutable } from '../src/shared/config'

const repo = join(import.meta.dir, '..')
const posix = process.platform !== 'win32'
const root = realpathSync(mkdtempSync(join(tmpdir(), 'cq-web-')))
afterAll(() => rmSync(root, { recursive: true, force: true }))

const MAC: Env = {
  name: 'Mac',
  os: 'mac',
  install: { kind: 'release' },
  service: 'launchd',
  cq: 'cq',
  fullPath: '~/.afterhours/bin/cq',
  update: 'cq update',
  customHome: null,
  socket: 'afterhours',
  ownTmux: false,
  lid: true,
  wifi: true,
  lidRule: null,
  removeTool: 'brew uninstall tmux',
  removeClaude: 'rm -f ~/.local/bin/claude; rm -rf ~/.local/share/claude',
}
const BREW: Env = { ...MAC, install: { kind: 'homebrew', cq: '/opt/homebrew/bin/cq' }, fullPath: '/opt/homebrew/bin/cq', update: 'brew upgrade afterhours', lidRule: '/etc/sudoers.d/afterhours' }
const SOURCE: Env = { ...MAC, os: 'linux', service: 'systemd', install: { kind: 'source', dir: "/home/sam/Sam's code" }, removeTool: 'sudo apt remove tmux' }
const WINDOWS: Env = { ...MAC, name: 'PC', os: 'windows', service: 'windows', fullPath: '& "$env:USERPROFILE\\.afterhours\\bin\\cq.exe"', removeTool: 'winget uninstall --id Git.Git -e', removeClaude: null }
const SERVER: Env = { ...MAC, name: 'server', os: 'linux', service: 'none', lid: false, wifi: false }

/** A folder of stand-in programs, for the front of a PATH. */
function stubs(name: string, programs: Record<string, string>, first = ''): string {
  const bin = join(root, name)
  mkdirSync(bin)
  for (const [program, body] of Object.entries(programs)) writeFileSync(join(bin, program), `#!/bin/sh\n${first}\n${body}\n`, { mode: 0o755 })
  return bin
}

const cards = (env: Env) => groups(env).flatMap(g => g.cards)
const runs = (env: Env) => cards(env).flatMap(c => c.lines.map(l => l.run))
const card = (env: Env, title: string) => cards(env).find(c => c.title === title)

describe('the commands', () => {
  test('are ones cq knows', () => {
    const known = new Set(['src/cli/cq.ts', 'src/daemon/commands.ts'].flatMap(f => [...readFileSync(join(repo, f), 'utf8').matchAll(/^ +case '([\w-]+)':/gm)].map(m => m[1])))
    for (const env of [MAC, BREW, SOURCE, WINDOWS, SERVER]) {
      const used = runs(env).flatMap(r => [...r.matchAll(/(?:^|; |&& )(?:cq|\S+\/cq|& "[^"]+cq\.exe"|bun src\/cli\/cq\.ts) ([\w-]+)/g)].map(m => m[1]!))
      expect(used.length).toBeGreaterThan(10)
      expect(used.filter(c => !known.has(c))).toEqual([])
    }
  })

  test('update and remove it the way it was installed', () => {
    const removal = (env: Env) => card(env, 'Remove it completely')!.lines[0]!.run
    const scratch = (env: Env) => card(env, 'Start from scratch')!.lines[0]!.run
    expect(card(BREW, 'Update it')!.lines[0]!.run).toBe('brew upgrade afterhours')
    expect(removal(BREW)).toEndWith(' && brew uninstall afterhours && sudo rm /etc/sudoers.d/afterhours')
    expect(scratch(BREW)).toEndWith(' && /opt/homebrew/bin/cq setup')
    expect(removal(MAC)).not.toContain('brew')
    expect(removal(MAC)).not.toContain('sudo')
    expect(scratch(MAC)).toEndWith('/releases/latest/download/install.sh | sh')
    expect(scratch(SOURCE)).toEndWith(` && cd '/home/sam/Sam'\\''s code' && bun src/cli/cq.ts setup`)
    expect(scratch(WINDOWS)).toEndWith('/releases/latest/download/install.ps1 | iex }')
  })

  test('Windows PowerShell has no && and no rm', () => {
    for (const run of runs(WINDOWS)) expect(run).not.toMatch(/&&|\brm\b|\/dev\/null|~\//)
  })

  test('leave out what this computer has no use for', () => {
    const titles = cards(SERVER).map(c => c.title)
    for (const no of ['Restart it', 'Follow its log', 'Stop it', 'Keep working with the lid closed', 'Reconnect the Wi-Fi when it drops']) expect(titles).not.toContain(no)
    expect(card(SERVER, 'Start it')!.lines[0]!.run).toBe('cq daemon')
    expect(card(SERVER, 'Remove it completely')!.say).toStartWith('First press Ctrl-C where cq daemon runs.')
    expect(cards({ ...MAC, removeTool: null, removeClaude: null }).map(c => c.title)).not.toContain('Remove what it was installed with')
  })

  test('never delete a state folder that isn’t the usual one: CQ_HOME could be anything', () => {
    for (const os of ['mac', 'windows'] as const) {
      const env: Env = { ...MAC, os, customHome: '/Users/sam/Documents', removeClaude: null }
      for (const run of runs(env)) expect(run).not.toMatch(/\brm\b|Remove-Item/)
      expect(card(env, 'Start from scratch')).toBeUndefined()
      expect(card(env, 'Remove it completely')!.say).toContain('/Users/sam/Documents')
    }
  })

  test.skipIf(!posix)('removing it, run for real: nothing is deleted unless it has stopped', () => {
    const removal = card(MAC, 'Remove it completely')!.lines[0]!.run
    const scratch = card(MAC, 'Start from scratch')!.lines[0]!.run
    // One set of stand-ins for every run: macOS takes a moment to look over each new program.
    const bin = stubs('remove', { cq: 'exit $UNINSTALL', tmux: 'echo "no server running" >&2; exit 1', 'own-tmux': 'echo "  which is $0" >>"$LOG"', curl: 'echo \'echo installed >>"$LOG"\'' }, 'echo "${0##*/} $*" >>"$LOG"')
    const go = (shell: string, line: string, uninstall: number) => {
      const home = mkdtempSync(join(root, 'home-'))
      const log = join(home, 'log')
      mkdirSync(join(home, '.afterhours', 'bin'), { recursive: true })
      // The tmux that came with it, which isn't on the PATH: it calls itself by where it is.
      symlinkSync(join(bin, 'own-tmux'), join(home, '.afterhours', 'bin', 'tmux'))
      writeFileSync(join(home, '.afterhours', 'config.json'), '{}')
      Bun.spawnSync([shell, '-c', line], { env: { HOME: home, PATH: `${bin}:/usr/bin:/bin`, LOG: log, UNINSTALL: String(uninstall) }, stdout: 'ignore', stderr: 'ignore' })
      return { kept: existsSync(join(home, '.afterhours')), log: readFileSync(log, 'utf8').trim().split('\n') }
    }
    for (const shell of ['sh', 'bash', 'zsh'].filter(s => Bun.which(s))) {
      expect(go(shell, removal, 1)).toEqual({ kept: true, log: ['cq uninstall'] })
      expect(go(shell, removal, 0)).toEqual({ kept: false, log: ['cq uninstall', 'tmux -L afterhours kill-server'] })
      expect(go(shell, scratch, 0)).toEqual({ kept: false, log: ['cq uninstall', 'tmux -L afterhours kill-server', expect.stringMatching(/^curl -fsSL https:.*install\.sh$/), 'installed'] })
      const own = go(shell, card({ ...MAC, ownTmux: true }, 'Remove it completely')!.lines[0]!.run, 0)
      expect(own).toEqual({ kept: false, log: ['cq uninstall', 'tmux -L afterhours kill-server', expect.stringMatching(/which is \S+\/\.afterhours\/bin\/tmux$/)] })
    }
  }, 20_000)

  test('Claude Code goes the way it came', () => {
    expect(claudeRemoval('/Users/sam/.local/share/claude/versions/2.1.0', false)).toBe('rm -f ~/.local/bin/claude; rm -rf ~/.local/share/claude')
    expect(claudeRemoval('/opt/homebrew/Caskroom/claude-code/2.1.0/claude', false)).toBe('brew uninstall --cask claude-code')
    expect(claudeRemoval('/usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js', false)).toBe('npm uninstall -g @anthropic-ai/claude-code')
    expect(claudeRemoval('C:\\Users\\Sam\\.local\\bin\\claude.exe', true)).toContain('Remove-Item')
    expect(claudeRemoval('C:\\Users\\Sam\\AppData\\Local\\Microsoft\\WinGet\\Links\\claude.exe', true)).toBe('winget uninstall Anthropic.ClaudeCode')
    expect(claudeRemoval('/usr/bin/claude', false)).toBeNull()
    expect(claudeRemoval(null, false)).toBeNull()
  })
})

describe('this install', () => {
  test('from source: run there, or built there (as long as the checkout is still around)', () => {
    expect(installKind(['/usr/local/bin/bun', join(repo, 'src', 'cli', 'cq.ts')], null)).toEqual({ kind: 'source', dir: repo })
    expect(installKind(['/home/sam/.afterhours/bin/cq'], repo)).toEqual({ kind: 'source', dir: repo })
    expect(installKind(['/home/sam/.afterhours/bin/cq'], join(root, 'gone'))).toEqual({ kind: 'release' })
    expect(installKind(['/home/sam/.afterhours/bin/cq'], null)).toEqual({ kind: 'release' })
    expect(updateLine({ kind: 'source', dir: '/code/after hours' })).toContain(posix ? "cd '/code/after hours' && git pull && bun install && " : "cd '/code/after hours'; git pull; if ($?) {")
    expect(updateLine({ kind: 'homebrew', cq: '/opt/homebrew/bin/cq' })).toBe('brew upgrade afterhours')
  })

  test('a build remembers its checkout', async () => {
    const built = await Bun.build({ entrypoints: [join(repo, 'src', 'shared', 'self.ts')], target: 'bun', define: { AFTERHOURS_CHECKOUT: JSON.stringify("/code/Sam's hours") } })
    const file = join(root, 'self.js')
    await Bun.write(file, built.outputs[0]!)
    expect(((await import(file)) as { BUILT_FROM: string | null }).BUILT_FROM).toBe("/code/Sam's hours")
  })
})

describe('quoting what you type', () => {
  const values = ['~/code', "Sam's iPhone", 'Sam’s iPhone', '$HOME `id` "x"', 'a\\b', 'Café; rm -rf x', '!!', '*']

  test.skipIf(!posix)('comes out of sh as it went in', () => {
    for (const v of values) {
      const r = Bun.spawnSync(['sh', '-c', `printf %s ${shellQuote(v, false)}`], { env: { HOME: '/home/sam', PATH: '/usr/bin:/bin' }, stdout: 'pipe' })
      expect(r.stdout.toString()).toBe(v === '~/code' ? '/home/sam/code' : v)
    }
  })

  test('PowerShell takes curly quotes for quotes too', () => {
    expect(shellQuote('Sam’s iPhone', true)).toBe("'Sam’’s iPhone'")
    expect(shellQuote("it's $x", true)).toBe("'it''s $x'")
    expect(shellQuote('C:\\Users\\sam\\code', true)).toBe('C:\\Users\\sam\\code')
    expect(shellQuote('123456:AA-_x', true)).toBe('123456:AA-_x')
  })
})

const ok: Check = { level: 'ok', text: 'tmux: tmux 3.5a' }
const down: Check = { level: 'bad', text: 'Afterhours is not running', hint: ' (cq install)', fix: [{ say: 'This starts it:', run: 'cq install' }] }
const token: Check = { level: 'bad', text: 'no token', hint: ' (the daemon creates it)', follows: true }
const telegram: Check = { level: 'info', text: 'Telegram: not set up', hint: ' (cq telegram <token>)', fix: [{ say: 'Send /newbot to @BotFather:', run: 'cq telegram', blank: 'token' }] }
const disk: Check = { level: 'bad', text: 'Disk: only 1 GB free' }

describe('the checks', () => {
  test('in the terminal, the words and what to do follow each other, as ever', () => {
    expect(formatChecks([ok, down, telegram])).toBe('✔ tmux: tmux 3.5a\n✖ Afterhours is not running (cq install)\n• Telegram: not set up (cq telegram <token>)')
  })

  test('on the page, problems come first, each with its fix, then what’s worth doing', () => {
    const f = found([ok, telegram, down, token, disk], '1.0.0')
    expect(f).toMatchObject({ level: 'bad', title: '2 things to fix' })
    expect(f.html.indexOf('Afterhours is not running')).toBeLessThan(f.html.indexOf('Telegram: not set up'))
    expect(f.html).toContain('<code>cq install</code>')
    // A command says it better than the words for the terminal, and one fix can do for two problems.
    expect(f.html).not.toContain('(cq install)')
    expect(f.html).not.toContain('no token')
    expect(f.all).toContain('no token (the daemon creates it)')
    expect(found([down], '1').title).toBe('One thing to fix')
    expect(found([ok, telegram], '1')).toMatchObject({ level: 'ok', title: 'Everything’s fine' })
  })

  test('BotFather opens with /newbot typed, except where that isn’t what to send', () => {
    expect(found([telegram], '1').html).toContain('href="https://t.me/BotFather?text=/newbot"')
    const refused: Check = { level: 'bad', text: 'Telegram: Unauthorized', fix: [{ say: 'Ask @BotFather for the token again (/mybots):', run: 'cq telegram', blank: 'token' }] }
    expect(found([refused], '1').html).toContain('href="https://t.me/BotFather"')
  })
})

const INFO: PageInfo = { env: MAC, system: 'macOS 26.1', version: '1.0.0', standalone: false }

/** The page as the daemon serves it: it can do things. */
const CONTROL: PageInfo = { ...INFO, control: { store: 'cq_web_1', key: 'abc' } }

describe('the page', () => {
  test('has the tasks and the settings where a daemon serves it, else the commands alone', () => {
    const tabs = (info: PageInfo) => [...page(info, 'n').matchAll(/<a class="tab" href="#(\w+)"/g)].map(m => m[1]!)
    expect(tabs(CONTROL)).toEqual(['tasks', 'finished', 'settings', 'commands'])
    expect(tabs(INFO)).toEqual([])
    for (const info of [INFO, CONTROL]) expect(page(info, 'n')).toContain('<h2>Every day</h2>')
    // It can do things there, and doesn't say otherwise.
    expect(page(INFO, 'n')).toContain('it can’t run anything itself')
    expect(page(CONTROL, 'n')).not.toContain('it can’t run anything itself')
  })

  test('is one style and one script, which ends where it should and is JavaScript', () => {
    const scripts = [INFO, CONTROL].map(info => {
      const html = page(info, 'n')
      expect(html.match(/<\/?(script|style)\b/g)).toEqual(['<style', '</style', '<script', '</script'])
      return /<script nonce="n">([\s\S]*)<\/script>/.exec(html)![1]!
    })
    for (const script of scripts) expect(() => new Function(script)).not.toThrow()
    // Only the checks are read as HTML, and they come escaped from the daemon: what a task says never is.
    const [alone, control] = scripts.map(s => s.match(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(/g)?.length)
    expect(control).toBe(alone!)
  })

  test('escapes what it’s given', () => {
    const evil = '<img src=x onerror=alert(1)>"\''
    const given = { env: { ...MAC, name: evil, customHome: evil }, system: evil, version: evil }
    const html = page({ ...INFO, ...given }, 'n') + page({ ...CONTROL, ...given }, 'n') + found([{ level: 'bad', text: evil, fix: [{ say: evil, run: evil }] }], '1').html
    expect(html).not.toContain('<img')
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;&quot;&#39;')
  })

  test('says which computer’s terminal, when you look at it through a tunnel', () => {
    expect(page({ ...INFO, env: SERVER, tunnel: true }, 'n')).toContain('a terminal on <b>server</b>, not on the computer you’re at')
    expect(page(INFO, 'n')).not.toContain('not on the computer you’re at')
    for (const title of ['Start from scratch', 'Remove it completely']) expect(card(SERVER, title)!.warn).toContain('on server')
  })
})

test('answers only to this computer’s own names', () => {
  for (const yes of ['127.0.0.1', '127.0.0.1:7787', 'localhost:7787', 'LOCALHOST', '[::1]:7787']) expect(localHost(yes)).toBe(true)
  for (const no of [null, '', 'evil.example', '127.0.0.1.evil.example', 'localhost.evil.example:7787', 'evil.example:127.0.0.1', '127.0.0.1:7787@evil.example', '192.168.1.5:7787', '0.0.0.0']) expect(localHost(no)).toBe(false)
})

describe('who gets the page', () => {
  function serve(over: Partial<ConstructorParameters<typeof Web>[0]> = {}) {
    let now = 1_000_000
    const web = new Web({ secret: 'secret', info: () => INFO, checks: async () => [ok], now: () => now, ...over })
    const get = (path: string, cookie = '', method = 'GET') => web.handle(new Request(`http://127.0.0.1:7787${path}`, { method, headers: cookie ? { cookie } : {} }), 7787)
    return { web, get, later: (ms: number) => (now += ms) }
  }
  const cookieOf = (res: Response) => res.headers.get('set-cookie')!.split(';')[0]!

  test('a key works once, and becomes a cookie', async () => {
    const s = serve()
    const link = s.web.link()
    const first = await s.get(link)
    expect(first.status).toBe(200)
    expect(first.headers.get('set-cookie')).toMatch(/^cq_web_[0-9a-f]{8}=\d+\.[0-9a-f]{64}; Path=\/web; Max-Age=604800; HttpOnly; SameSite=Strict$/)
    const cookie = cookieOf(first)
    expect((await s.get(link)).status).toBe(401)
    // The same link again in the browser that used it: the cookie lets it in, and no new one is given out.
    const again = await s.get(link, cookie)
    expect([again.status, again.headers.get('set-cookie')]).toEqual([200, null])
    expect((await s.get('/web', cookie)).status).toBe(200)
    expect((await (await s.get('/web/checks', cookie)).json()) as object).toMatchObject({ title: 'Everything’s fine' })
  })

  test('nobody else does, and they learn nothing', async () => {
    const s = serve()
    const cookie = cookieOf(await s.get(s.web.link()))
    const other = serve({ secret: 'another' })
    const forged = cookie.replace(/=\d+/, m => `=${Number(m.slice(1)) + 1}`)
    for (const c of ['', 'cq_web=1', forged, cookie.slice(0, -1), cookieOf(await other.get(other.web.link()))]) {
      const res = await s.get('/web', c)
      expect(res.status).toBe(401)
      expect(await res.text()).not.toContain('Mac')
      expect((await s.get('/web/checks', c)).status).toBe(401)
    }
    expect((await s.get('/web?key=')).status).toBe(401)
    expect((await s.get('/web?key=guess')).status).toBe(401)
  })

  test('keys last ten minutes, cookies a week', async () => {
    const s = serve()
    const [early, late] = [s.web.link(), s.web.link()]
    s.later(9 * 60_000)
    const cookie = cookieOf(await s.get(early))
    s.later(2 * 60_000)
    expect((await s.get(late)).status).toBe(401)
    s.later(6 * 86_400_000)
    expect((await s.get('/web', cookie)).status).toBe(200)
    s.later(86_400_000)
    expect((await s.get('/web', cookie)).status).toBe(401)
  })

  test('it only answers, and only its own script and style run', async () => {
    const s = serve()
    const res = await s.get(s.web.link())
    const csp = res.headers.get('content-security-policy')!
    const nonce = /script-src 'nonce-([^']+)'/.exec(csp)![1]!
    expect(csp).toStartWith("default-src 'none'; ")
    expect(csp).toContain("frame-ancestors 'none'")
    const html = await res.text()
    expect(html.match(/<(script|style)\b[^>]*>/g)).toEqual([`<style nonce="${nonce}">`, `<script nonce="${nonce}">`])
    expect(html).not.toMatch(/ (style|on\w+)="/)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(res.headers.get('referrer-policy')).toBe('no-referrer')
    const cookie = cookieOf(res)
    expect((await s.get('/web', cookie, 'POST')).status).toBe(405)
    expect((await s.get('/web/other', cookie)).status).toBe(404)
  })

  test('several tabs share one round of checks, and a check that fails is a problem on the page', async () => {
    let rounds = 0
    const s = serve({ checks: async () => (rounds++, await Bun.sleep(20), [ok]) })
    const cookie = cookieOf(await s.get(s.web.link()))
    await Promise.all([s.get('/web/checks', cookie), s.get('/web/checks', cookie)])
    expect(rounds).toBe(1)
    await s.get('/web/checks', cookie)
    expect(rounds).toBe(2)
    const broken = serve({ checks: () => Promise.reject(new Error('no luck')) })
    const seen = (await (await broken.get('/web/checks', cookieOf(await broken.get(broken.web.link())))).json()) as { level: string; html: string }
    expect(seen.level).toBe('bad')
    expect(seen.html).toContain('no luck')
  })
})

describe('what the page has done', () => {
  const HOST = '127.0.0.1:7787'
  const PAUSED = { type: 'event', seq: 1, at: 1, notice: { type: 'empty' }, text: 'Queue empty.' } as unknown as MachineMessage

  /** A page just opened with `cq web`, and what the router behind it hears and says. */
  async function open(over: Partial<ConstructorParameters<typeof Web>[0]> = {}) {
    let now = 1_000_000
    const asked: AppRequest[] = []
    const pages = new Set<(message: MachineMessage) => void>()
    const control: Control = {
      ask: async request => (asked.push(request), { type: 'result', id: request.id, ok: true, text: 'Done.' }),
      listen: send => {
        pages.add(send)
        send(PAUSED)
        return () => pages.delete(send)
      },
    }
    const web = new Web({ secret: 'secret', info: () => INFO, checks: async () => [ok], now: () => now, control, ...over })
    const get = (path: string, headers: Record<string, string> = {}) => web.handle(new Request(`http://${HOST}${path}`, { headers }), 7787)
    /** What `cq web` gives a browser: the cookie, and the key that's only in this first page. */
    const enter = async () => {
      const res = await get(web.link())
      return { cookie: res.headers.get('set-cookie')!.split(';')[0]!, key: /data-key="([0-9a-f]{64})"/.exec(await res.text())?.[1] ?? '' }
    }
    const me = await enter()
    const mine = { host: HOST, origin: `http://${HOST}`, 'content-type': 'application/json', cookie: me.cookie, 'x-cq-page': me.key }
    const post = (path: string, body: unknown, headers: Record<string, string> = {}, method = 'POST') =>
      web.handle(new Request(`http://${HOST}${path}`, { method, headers: Object.fromEntries(Object.entries({ ...mine, ...headers }).filter(([, v]) => v !== '')), ...(method === 'GET' ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }) }), 7787)
    return { web, asked, pages, get, post, enter, me, later: (ms: number) => (now += ms) }
  }
  const pause = { type: 'control', id: 'page-0001', action: 'pause' }

  /** A page's news, line by line. */
  function reading(res: Response) {
    const reader = res.body!.getReader()
    const text = new TextDecoder()
    let rest = ''
    return {
      leave: () => reader.cancel(),
      /** The next line; null once there are no more. */
      async line(): Promise<string | null> {
        while (!rest.includes('\n')) {
          const { done, value } = await reader.read()
          if (done) return null
          rest += text.decode(value, { stream: true })
        }
        const at = rest.indexOf('\n')
        const line = rest.slice(0, at)
        rest = rest.slice(at + 1)
        return line
      },
    }
  }

  test('is what it asks for, once it shows who it is', async () => {
    const s = await open()
    const res = await s.post('/web/ask', pause)
    expect([res.status, await res.json()] as unknown[]).toEqual([200, { type: 'result', id: 'page-0001', ok: true, text: 'Done.' }])
    expect(s.asked).toEqual([pause as AppRequest])
  })

  test('nothing is, with any piece of that missing or wrong', async () => {
    const s = await open()
    const other = await open({ secret: 'another' })
    const wrong: [Record<string, string>, number][] = [
      [{ cookie: '' }, 401],
      [{ cookie: other.me.cookie }, 401],
      // Another program on this computer that you opened in the browser gets the cookie, and no more.
      [{ 'x-cq-page': '' }, 401],
      [{ 'x-cq-page': other.me.key }, 401],
      [{ 'x-cq-page': s.me.key.slice(1) }, 401],
      [{ 'x-cq-page': s.me.cookie.split('.')[1]! }, 401],
      // Another page of the browser.
      [{ origin: '' }, 403],
      [{ origin: 'null' }, 403],
      [{ origin: 'http://evil.example' }, 403],
      [{ origin: 'http://127.0.0.1:3000' }, 403],
      [{ origin: `https://${HOST}` }, 403],
      // What a plain form can send.
      [{ 'content-type': 'text/plain' }, 415],
      [{ 'content-type': 'application/x-www-form-urlencoded' }, 415],
      [{ 'content-length': String(9 * 1024 * 1024) }, 413],
    ]
    for (const path of ['/web/ask', '/web/live']) {
      for (const [headers, status] of wrong) expect([path, headers, (await s.post(path, pause, headers)).status]).toEqual([path, headers, status])
      expect((await s.post(path, pause, {}, 'GET')).status).toBe(405)
      expect((await s.post(path, pause, {}, 'OPTIONS')).status).toBe(405)
    }
    expect(s.asked).toEqual([])
    expect(s.pages.size).toBe(0)
  })

  test('the page’s key comes with the link from cq web, once; the cookie alone doesn’t bring it', async () => {
    const s = await open()
    const html = await (await s.get('/web', { cookie: s.me.cookie })).text()
    expect(html).toContain('data-store="cq_web_')
    expect(html).not.toMatch(/<body[^>]* data-key=/)
    expect(html).not.toContain(s.me.key)
    // Typing cq web again makes another cookie and key. A tab from before finds the new key where the old one was.
    s.later(1000)
    const again = await s.enter()
    expect(again.key).not.toBe(s.me.key)
    expect((await s.post('/web/ask', pause, { cookie: again.cookie, 'x-cq-page': again.key })).status).toBe(200)
    expect((await s.post('/web/ask', pause, { cookie: again.cookie })).status).toBe(401)
    // It lasts as long as the cookie it came with.
    s.later(8 * 86_400_000)
    expect((await s.post('/web/ask', pause)).status).toBe(401)
  })

  test('what isn’t a request comes back, saying so', async () => {
    const s = await open()
    expect((await s.post('/web/ask', '{')).status).toBe(400)
    expect((await s.post('/web/ask', 'null')).status).toBe(400)
    const res = await s.post('/web/ask', { type: 'control', id: 'page-0001', action: 'explode' })
    expect(res.status).toBe(400)
    expect((await res.json()) as Result).toMatchObject({ type: 'result', id: 'page-0001', ok: false, code: 'invalid' })
    expect(s.asked).toEqual([])
  })

  test('it hears news line by line, until it’s closed', async () => {
    const s = await open()
    const res = await s.post('/web/live', {})
    expect(res.headers.get('content-type')).toContain('application/x-ndjson')
    const news = reading(res)
    expect(JSON.parse((await news.line())!)).toMatchObject({ type: 'event', text: 'Queue empty.' })
    for (const send of s.pages) send({ type: 'activity', job: 4, at: 1, phase: 'start', tool: 'Bash', detail: 'a\nb' })
    expect(JSON.parse((await news.line())!)).toMatchObject({ type: 'activity', job: 4, detail: 'a\nb' })
    await news.leave()
    expect(s.pages.size).toBe(0)
  })

  test('four pages at a time: with one more, the one open longest is told to wait', async () => {
    const s = await open()
    const pages: ReturnType<typeof reading>[] = []
    for (let i = 0; i < 5; i++) pages.push(reading(await s.post('/web/live', {})))
    for (const page of pages) expect(JSON.parse((await page.line())!)).toMatchObject({ type: 'event' })
    expect(await pages[0]!.line()).toBe('{"type":"later"}')
    expect(await pages[0]!.line()).toBeNull()
    expect(s.pages.size).toBe(4)
    await Promise.all(pages.slice(1).map(p => p.leave()))
    expect(s.pages.size).toBe(0)
  })

  test('a fifth that nobody looks at waits itself: after a restart, they all come back at once', async () => {
    const s = await open()
    const pages: ReturnType<typeof reading>[] = []
    for (let i = 0; i < 4; i++) pages.push(reading(await s.post('/web/live', { hidden: i > 0 })))
    const fifth = reading(await s.post('/web/live', { hidden: true }))
    expect(await fifth.line()).toBe('{"type":"later"}')
    expect(await fifth.line()).toBeNull()
    expect(s.pages.size).toBe(4)
    for (const page of pages) expect(JSON.parse((await page.line())!)).toMatchObject({ type: 'event' })
    await Promise.all(pages.map(p => p.leave()))
    expect(s.pages.size).toBe(0)
  })

  test('and each asks again after a while, so nothing is kept for one that’s asleep', async () => {
    const s = await open({ liveMs: 20 })
    const news = reading(await s.post('/web/live', {}))
    expect(await news.line()).toContain('Queue empty.')
    expect(await news.line()).toBeNull()
    expect(s.pages.size).toBe(0)
  })

  test('without a daemon there’s nothing to ask', async () => {
    const s = await open({ control: undefined })
    const html = await (await s.get(s.web.link())).text()
    expect(html).not.toContain('data-store')
    expect(html).not.toContain('data-key')
    expect((await s.post('/web/ask', pause)).status).toBe(405)
    expect((await s.post('/web/live', {}, {}, 'GET')).status).toBe(404)
  })
})

describe('without a screen', () => {
  test('it prints the ssh line and the address at its other end', () => {
    const help = tunnelHelp({ port: 7787, path: '/web?key=k', user: 'sam', connection: '203.0.113.9 51000 198.51.100.7 2222' })
    expect(help).toContain('  ssh -L 17787:127.0.0.1:7787 -p 2222 sam@198.51.100.7\n')
    expect(help).toEndWith('  http://127.0.0.1:17787/web?key=k')
    expect(tunnelHelp({ port: 7787, path: '/web?key=k', user: 'sam' })).toContain('  ssh -L 17787:127.0.0.1:7787 sam@your-server\n')
  })

  test('with the address only where that’s the one you typed', () => {
    expect(sshAddress('192.168.1.20 5 192.168.1.5 22')).toEqual({ host: '192.168.1.5', port: '22' })
    expect(sshAddress('2001:db8::9 5 2001:db8::7 22')).toEqual({ host: '2001:db8::7', port: '22' })
    expect(sshAddress('::ffff:203.0.113.9 5 ::ffff:198.51.100.7 22')).toEqual({ host: '198.51.100.7', port: '22' })
    // Behind a router: it only knows the address it has there.
    expect(sshAddress('203.0.113.9 5 172.16.0.4 22')).toBeNull()
    expect(sshAddress('203.0.113.9 5 100.96.1.2 22')).toBeNull()
    expect(sshAddress('127.0.0.1 5 127.0.0.1 22')).toBeNull()
    expect(sshAddress(undefined)).toBeNull()
  })
})

// --- the real thing ---------------------------------------------------------------------------------

const cq = [process.execPath, join(repo, 'src', 'cli', 'cq.ts')]

/** A port nothing listens on. */
async function freePort(): Promise<number> {
  const s = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() })
  const port = s.port!
  await s.stop(true)
  return port
}

/** cq's environment, with a home of its own and nothing of an Afterhours or an ssh session around the tests. */
function scratch(home: string, port: number, over: Record<string, string> = {}): Record<string, string> {
  const env = { ...process.env, CQ_HOME: home, CQ_PORT: String(port), CQ_TMUX_SOCKET: `cq-web-test-${process.pid}`, CQ_NO_UPDATE_CHECK: '1' } as Record<string, string>
  for (const k of ['CQ_JOB_ID', 'SSH_CONNECTION', 'SSH_TTY']) delete env[k]
  return { ...env, ...over }
}

/** What a program has said by the time it says `what`. Its output stays open, so it can go on talking. */
async function readUntil(proc: { stdout: ReadableStream<Uint8Array> }, what: RegExp): Promise<string> {
  const reader = proc.stdout.getReader()
  const text = new TextDecoder()
  let out = ''
  while (!what.test(out)) {
    const { done, value } = await reader.read()
    if (done) break
    out += text.decode(value, { stream: true })
  }
  reader.releaseLock()
  return out
}

test('cq help and the installers’ last words name it', () => {
  expect(Bun.spawnSync([...cq, 'help'], { env: scratch(join(root, 'help'), 1) }).stdout.toString()).toMatch(/^ {2}cq web +/m)
  expect(readFileSync(join(repo, 'install.ps1'), 'utf8')).toContain('web)"')
})

test.skipIf(inContainer())('cq web serves the page itself when nothing else does, config.json broken or not', async () => {
  const home = join(root, 'alone')
  mkdirSync(home)
  writeFileSync(join(home, 'config.json'), '{ "port": 7787, }')
  const proc = Bun.spawn([...cq, 'web'], { env: scratch(home, await freePort(), { SSH_CONNECTION: '203.0.113.9 51000 198.51.100.7 22' }), stdout: 'pipe', stderr: 'inherit' })
  try {
    const out = await readUntil(proc, /Ctrl-C ends it/)
    const port = /17787:127\.0\.0\.1:(\d+)/.exec(out)![1]!
    const path = /17787(\/web\?key=\S+)/.exec(out)![1]!
    const at = `http://127.0.0.1:${port}`
    // A website that points its own name here gets nothing, and doesn't use up the key.
    expect((await fetch(at + path, { headers: { host: 'evil.example' } })).status).toBe(403)
    const first = await fetch(at + path)
    expect(first.status).toBe(200)
    expect(await first.text()).toContain('this page comes from there')
    const checks = (await (await fetch(`${at}/web/checks`, { headers: { cookie: first.headers.get('set-cookie')!.split(';')[0]! } })).json()) as { html: string }
    expect(checks.html).toContain('cannot parse')
    expect(checks.html).toContain('is not running')
    // Nothing of it is written down.
    expect(existsSync(join(home, 'token'))).toBe(false)
  } finally {
    proc.kill()
    await proc.exited
  }
}, 30_000)

test.skipIf(!posix || inContainer() || isWsl() || !findExecutable('tmux'))('the daemon serves it, and cq web opens it in the browser', async () => {
  const home = join(root, 'daemon')
  const project = join(home, 'shop')
  const opened = join(root, 'opened')
  mkdirSync(project, { recursive: true })
  const open = `echo "$1" >'${opened}'`
  const bin = stubs('daemon-bin', { claude: `case "$1" in --version) echo '2.1.0 (Claude Code)' ;; auth) echo '{"loggedIn":false}' ;; esac`, open, 'xdg-open': open })
  const port = await freePort()
  const quiet = { claudePath: join(bin, 'claude'), telegram: { enabled: false }, keepAwake: false, network: { reconnect: false, prefer: [] }, watchSessions: false, autoContinueChats: false, reopenInVsCode: false, digest: { at: null }, folders: { roots: [home] } }
  writeFileSync(join(home, 'config.json'), JSON.stringify({ port, ...quiet }))
  const env = scratch(home, port, { PATH: `${bin}:${process.env.PATH}`, DISPLAY: ':0' })
  const daemon = Bun.spawn([...cq, 'daemon'], { env, stdout: 'pipe', stderr: 'inherit' })
  try {
    expect(await readUntil(daemon, /listening on/)).toContain(`127.0.0.1:${port}`)
    const at = `http://127.0.0.1:${port}`
    const status = async (path: string, init?: RequestInit) => (await fetch(at + path, init)).status
    expect(await status('/api/health')).toBe(200)
    expect(await status('/api/health', { headers: { host: 'evil.example' } })).toBe(403)
    expect(await status('/web', { headers: { host: 'evil.example' } })).toBe(403)
    expect(await status('/web')).toBe(401)
    expect(await status('/api/web', { method: 'POST' })).toBe(401)

    const web = Bun.spawnSync([...cq, 'web'], { env, stdout: 'pipe', stderr: 'inherit' })
    const url = readFileSync(opened, 'utf8').trim()
    expect(web.exitCode).toBe(0)
    expect(web.stdout.toString()).toContain(url)
    expect(url).toStartWith(`${at}/web?key=`)
    const first = await fetch(url)
    expect(first.status).toBe(200)
    // It has a key of its own, never the token the terminal uses.
    const html = await first.text()
    expect(html).not.toContain(readFileSync(join(home, 'token'), 'utf8').trim())
    const cookie = first.headers.get('set-cookie')!.split(';')[0]!
    const seen = (await (await fetch(`${at}/web/checks`, { headers: { cookie } })).json()) as { html: string; all: string }
    expect(seen.html).toContain('<code>claude auth login</code>')
    expect(seen.all).toContain(`is running (pid ${daemon.pid}`)

    // What the page has done, by the same router as an app's: here with no bot, no app and no remote access.
    const mine = { cookie, origin: at, 'content-type': 'application/json', 'x-cq-page': /data-key="(\w+)"/.exec(html)![1]! }
    const post = (path: string, body: object) => fetch(at + path, { method: 'POST', headers: mine, body: JSON.stringify(body) })
    let n = 0
    const ask = async (type: string, body: object = {}) => (await (await post('/web/ask', { type, id: `page-${1000 + n++}`, ...body })).json()) as Result & { data: Snapshot & { job: { id: number } } }
    const gone = new AbortController()
    const live = (await fetch(`${at}/web/live`, { method: 'POST', headers: mine, body: '{}', signal: gone.signal })).body!.pipeThrough(new TextDecoderStream()).getReader()
    let news = ''
    const hears = async (what: RegExp) => {
      while (!what.test(news)) news += (await live.read()).value ?? ''
    }
    await hears(/"type":"snapshot"/)
    expect(await ask('control', { action: 'pause' })).toMatchObject({ ok: true })
    const task = { folder: project, options: { plan: false, policy: 'new', isolate: false } }
    const { job: one } = (await ask('queue', { ...task, prompt: 'One' })).data
    const { job: two } = (await ask('queue', { ...task, prompt: 'Two' })).data
    expect(await ask('job', { action: 'move', job: two.id, to: 0 })).toMatchObject({ ok: true })
    expect(await ask('command', { text: 'default ask sonnet low' })).toMatchObject({ ok: true })
    const { data: now } = await ask('snapshot')
    expect(now).toMatchObject({ role: 'owner', paused: true, defaults: { plan: false, mode: 'plan', model: 'sonnet', effort: 'low' }, queued: [{ id: two.id }, { id: one.id }] })
    expect(JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'))).toMatchObject({ defaults: { model: 'sonnet' }, remote: { enabled: false } })
    await hears(/"paused":true/)
    gone.abort()
  } finally {
    daemon.kill()
    await daemon.exited
  }
}, 30_000)
