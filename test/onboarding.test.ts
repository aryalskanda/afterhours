// Setting it up: what it does without asking (Claude Code, Git, where your projects are) and what it
// stops for (signing in, Full Disk Access, the bot's token, the tap that pairs your phone). Real temp
// folders; nothing outside them is read, and nothing is installed, opened, copied or restarted.

import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { renderUnicodeCompact } from 'uqr'
import { findToken, maskToken } from '../src/cli/clipboard'
import { CLAUDE_INSTALLER, type ClaudeStatus } from '../src/cli/doctor'
import { chooseFolder, claudeStep, fullDiskAccess, gitStep, pickFolders, telegramStep } from '../src/cli/setup'
import { BOTFATHER, pairLink, pairPhone } from '../src/cli/telegram'
import { folderLabel, fromChats, suggestProjectFolders, windowsHomes, windowsName } from '../src/daemon/folder-suggest'
import { projectStoreDir } from '../src/daemon/sessions'
import { DEFAULT_CONFIG } from '../src/shared/config'
import type { TelegramStatus } from '../src/telegram/bot'

// Not under the system temp folder: the conversation lister hides chats that ran there.
const made: string[] = []
const tmp = () => {
  const dir = mkdtempSync(join(import.meta.dir, '.onb-'))
  made.push(dir)
  return dir
}
afterAll(() => made.forEach(d => rmSync(d, { recursive: true, force: true })))
const repo = (dir: string) => mkdirSync(join(dir, '.git'), { recursive: true })

/** A Claude Code conversation that ran in `cwd`. */
function chat(claudeDir: string, cwd: string, id: string) {
  const dir = projectStoreDir(cwd, claudeDir)
  mkdirSync(dir, { recursive: true })
  const path = join(dir, `${id}.jsonl`)
  const at = new Date().toISOString()
  const lines = [
    { type: 'user', cwd, timestamp: at, message: { role: 'user', content: 'hello' } },
    { type: 'assistant', timestamp: at, message: { model: 'claude-opus-5-5', content: [{ type: 'text', text: 'hi' }] } },
  ]
  writeFileSync(path, lines.map(l => JSON.stringify(l)).join('\n') + '\n')
  utimesSync(path, Date.now() / 1000, Date.now() / 1000)
}

/** Answers each question in turn from `replies`, and records what was asked and shown. */
function script(replies: string[]) {
  const asked: string[] = []
  const shown: string[] = []
  const prompt = globalThis.prompt
  const log = console.log
  globalThis.prompt = (q?: string) => (asked.push(String(q)), replies[asked.length - 1] ?? '')
  console.log = (...a: unknown[]) => void shown.push(a.join(' '))
  return { asked, shown, done: () => ((globalThis.prompt = prompt), (console.log = log)) }
}

/** Runs `what` with these answers at the terminal; what it returned, asked and showed. */
async function atTerminal<T>(replies: string[], what: () => T | Promise<T>): Promise<{ value: T; asked: string[]; shown: string }> {
  const t = script(replies)
  try {
    const value = await what()
    return { value, asked: t.asked, shown: t.shown.join('\n') }
  } finally {
    t.done()
  }
}

describe('finding your project folders', () => {
  test('folders where you have used Claude Code: several projects under one folder are that folder', () => {
    const home = tmp()
    const code = join(home, 'Work')
    for (const n of ['api', 'web', 'docs']) mkdirSync(join(code, n), { recursive: true })
    mkdirSync(join(home, 'solo'), { recursive: true })
    const found = fromChats([join(code, 'api'), join(code, 'web'), join(code, 'docs'), join(home, 'solo'), join(home, 'gone')], home)
    expect(found).toEqual([
      { path: code, projects: 3 },
      { path: join(home, 'solo'), projects: 1 },
    ])
  })

  test('suggestions come from chats first, then git projects, never the home folder, never twice', () => {
    const home = tmp()
    const claudeDir = tmp()
    // Used in Claude Code: two projects in ~/Work.
    for (const n of ['api', 'web']) {
      mkdirSync(join(home, 'Work', n), { recursive: true })
      chat(claudeDir, join(home, 'Work', n), `s-${n}`)
    }
    // Never used with Claude, but full of git projects.
    for (const n of ['a', 'b', 'c']) repo(join(home, 'Experiments', n))
    // One git project alone, in an unusual place: not enough to suggest.
    repo(join(home, 'Lonely'))
    const found = suggestProjectFolders({ home, claudeDir })
    expect(found.map(f => f.path)).toEqual([join(home, 'Work'), join(home, 'Experiments')])
    expect(found[0]!.why).toBe("2 projects you've used Claude Code in")
    expect(found[1]!.why).toBe('3 git projects')
    // What you already have isn't suggested again, nor what it covers.
    expect(suggestProjectFolders({ home, claudeDir, have: [join(home, 'Work')] }).map(f => f.path)).toEqual([join(home, 'Experiments')])
  })

  test('the first one is good enough to use without asking: worktrees count for their project, and ~/Downloads comes last', () => {
    const home = tmp()
    const claudeDir = tmp()
    // Five chats in worktrees of one project, two projects in ~/Work, and one chat each in ~/Downloads and ~/.claude.
    const app = join(home, 'Solo', 'app')
    for (const n of ['a', 'b', 'c', 'd', 'e']) {
      const tree = join(app, '.claude', 'worktrees', n)
      mkdirSync(tree, { recursive: true })
      chat(claudeDir, tree, `w-${n}`)
    }
    for (const at of ['Work/api', 'Work/web', 'Downloads', '.claude']) {
      mkdirSync(join(home, at), { recursive: true })
      chat(claudeDir, join(home, at), `s-${at.replace(/\W/g, '-')}`)
    }
    for (const n of ['x', 'y']) repo(join(home, 'Experiments', n))
    const found = suggestProjectFolders({ home, claudeDir }).map(f => f.path)
    expect(found.slice(0, 3)).toEqual([join(home, 'Work'), app, join(home, 'Experiments')])
    expect(found.slice(3).sort()).toEqual([join(home, '.claude'), join(home, 'Downloads')])
  })

  test('nothing to suggest when nothing is found', () => {
    expect(suggestProjectFolders({ home: tmp(), claudeDir: tmp() })).toEqual([])
  })

  test('Windows drives and user folders are looked at from WSL, and shown as Windows paths', () => {
    const mnt = tmp()
    for (const n of ['IT Works', 'x']) mkdirSync(join(mnt, 'd', n), { recursive: true })
    for (const n of ['p1', 'p2']) repo(join(mnt, 'd', 'IT Works', n))
    mkdirSync(join(mnt, 'c', 'Users', 'me', 'source'), { recursive: true })
    mkdirSync(join(mnt, 'c', 'Users', 'Public'), { recursive: true })
    expect(windowsHomes(mnt).sort()).toEqual([join(mnt, 'c'), join(mnt, 'c', 'Users', 'me'), join(mnt, 'd')].sort())
    const found = suggestProjectFolders({ home: tmp(), claudeDir: tmp(), wsl: true, mnt })
    expect(found.map(f => f.path)).toEqual([join(mnt, 'd', 'IT Works')])
    expect(windowsName('/mnt/d/IT Works')).toBe('D:\\IT Works')
    expect(windowsName('/mnt/c')).toBe('C:\\')
    expect(folderLabel('/mnt/d/IT Works', { home: '/home/me', wsl: true })).toBe('D:\\IT Works')
    expect(folderLabel('/home/me/code', { home: '/home/me', wsl: true })).toBe('~/code')
  })
})

describe('the Telegram token', () => {
  const token = '9210523850:AAGfQr-7YT_C5bSe_BGHz7TZsUQRmA3jVD4'

  test('found on the clipboard among other text, masked when shown', () => {
    expect(findToken(token)).toBe(token)
    expect(findToken(`Use this token to access the HTTP API:\n${token}\nKeep your token secure`)).toBe(token)
    expect(findToken('just some words 12345')).toBeNull()
    expect(findToken('')).toBeNull()
    expect(maskToken(token)).toBe('9210523850:AAGf…jVD4'.replace('jVD4', 'VD4'))
    expect(maskToken(token)).not.toContain('Qr-7YT')
  })
})

describe('what setup does without asking', () => {
  const missing: ClaudeStatus = { path: null, version: null, loggedIn: false, authMethod: null }
  const signedOut: ClaudeStatus = { path: '/home/me/.local/bin/claude', version: '2.1.358', loggedIn: false, authMethod: null }
  const signedIn: ClaudeStatus = { ...signedOut, loggedIn: true, authMethod: 'claude.ai' }

  /** claudeStep on a computer where Claude Code is in each of these states in turn. */
  async function claude(states: ClaudeStatus[], works = true) {
    const ran: string[][] = []
    const r = await atTerminal([], () => claudeStep({ status: async () => (states.length > 1 ? states.shift()! : states[0]!), here: argv => (ran.push(argv), works) }))
    return { ...r, ran }
  }

  test('Claude Code is installed, and signing in is claude auth login, which ends by itself', async () => {
    const r = await claude([missing, signedOut, signedIn])
    expect(r.asked).toEqual([])
    expect(r.ran.map(argv => argv.at(-1))).toEqual([CLAUDE_INSTALLER, '--claudeai'])
    expect(r.ran[1]).toEqual([signedOut.path!, 'auth', 'login', '--claudeai'])
    expect(r.value).toEqual(signedIn)
    expect(r.shown).toContain('✔ 2.1.358, signed in (claude.ai)')
    // Already there and signed in: nothing to run.
    expect(await claude([signedIn])).toMatchObject({ ran: [], asked: [], value: signedIn })
  })

  test('Claude Code that did not install, or is not signed in after all, ends setup and says what to do', async () => {
    const failed = await claude([missing], false)
    expect(failed.value).toBeNull()
    expect(failed.ran).toHaveLength(1)
    expect(failed.shown).toContain('did not finish')
    const left = await claude([signedOut])
    expect(left.value).toBeNull()
    expect(left.ran).toEqual([[signedOut.path!, 'auth', 'login', '--claudeai']])
    expect(left.shown).toContain('✖ Not signed in yet. Run cq setup again')
  })

  test('Git for Windows is installed when it is missing, and only then', async () => {
    const bash = 'C:\\Program Files\\Git\\bin\\bash.exe'
    const git = async (after: string | null, before: string | null = null) => {
      const ran: string[][] = []
      const r = await atTerminal([], () => gitStep({ find: () => (ran.length > 0 ? after : before), here: argv => (ran.push(argv), true) }))
      return { ...r, ran }
    }
    const installed = await git(bash)
    expect(installed).toMatchObject({ value: true, asked: [] })
    expect(installed.ran).toHaveLength(1)
    expect(installed.ran[0]!.slice(-4)).toEqual(['--source', 'winget', '--accept-package-agreements', '--accept-source-agreements'])
    expect(installed.shown).toContain(`(${bash})`)
    expect(await git(bash, bash)).toMatchObject({ value: true, ran: [] })
    // No winget, or it can't: the installer has another way, so nobody is sent to a website.
    const failed = await git(null)
    expect(failed.value).toBe(false)
    expect(failed.shown).toMatch(/irm https:\/\/github\.com\/\S+\/install\.ps1 \| iex/)
    expect(failed.shown).not.toContain('git-scm.com')
  })

  test('the folder is the best one found; folders you have stay as they are', () => {
    const found = [{ path: '/home/me/code', why: '6 git projects' }, { path: '/home/me/old', why: '2 git projects' }]
    expect(pickFolders([], () => found)).toEqual([found[0]!])
    expect(pickFolders([], () => [])).toEqual([])
    const looked = () => {
      throw new Error('no need to look')
    }
    expect(pickFolders(['/srv/a', '/srv/b'], looked)).toEqual([{ path: '/srv/a' }, { path: '/srv/b' }])
  })
})

describe('Full Disk Access', () => {
  const program = '/Users/me/.afterhours/bin/cq-launcher'

  /** The step, with access as each check in turn finds it, and everything it did in order. */
  async function step(access: boolean[], copies = true) {
    const did: string[] = []
    const r = await atTerminal([], () =>
      fullDiskAccess(program, {
        health: async () => ({ fullDiskAccess: access.length > 1 ? access.shift()! : access[0]! }),
        copy: text => (did.push(`copy ${text}`), copies),
        open: () => void did.push('open'),
        restart: async () => void did.push('restart'),
      }),
    )
    return { ...r, did }
  }

  test('its path is on the clipboard before the pane opens, and one Enter is all it asks', async () => {
    const r = await step([false, true])
    expect(r.did).toEqual([`copy ${program}`, 'open', 'restart'])
    expect(r.asked).toHaveLength(1)
    expect(r.shown).toContain('⌘⇧G, then ⌘V (the path is copied already)')
    expect(r.shown).toContain('✔ Granted.')
  })

  test('the path is shown to copy when the clipboard did not take it; granted already asks nothing', async () => {
    const r = await step([false, true], false)
    expect(r.shown).toContain('paste the path below')
    expect(r.shown).toContain(program)
    expect(await step([true])).toMatchObject({ did: [], asked: [] })
  })

  test('not switched on yet: it says so and asks again, and gives up in the end', async () => {
    const r = await step([false])
    expect(r.asked).toHaveLength(5)
    expect(r.shown).toContain('✖ Not yet. Check that the switch next to cq-launcher is on.')
    expect(r.shown).toContain('cq restart')
  })
})

describe('connecting Telegram in setup', () => {
  const token = '9210523850:AAGfQr-7YT_C5bSe_BGHz7TZsUQRmA3jVD4'
  const other = '1234567890:BBGfQr-7YT_C5bSe_BGHz7TZsUQRmA3jVD4'
  const none = DEFAULT_CONFIG.telegram

  /** The step, with these answers and this on the clipboard; Telegram knows only `token`. */
  async function step(replies: string[], o: { copied?: string; telegram?: typeof none; opens?: boolean } = {}) {
    const did: string[] = []
    const r = await atTerminal(replies, () =>
      telegramStep({
        telegram: o.telegram ?? none,
        open: async url => (did.push(`open ${url}`), o.opens ?? true),
        paste: () => o.copied ?? '',
        check: async t => (t === token ? '@my_bot' : null),
        connect: async (t, bot) => (did.push(`connect ${bot} ${t}`), true),
      }),
    )
    return { ...r, did }
  }

  test('BotFather opens with /newbot typed, and one Enter uses the token you copied', async () => {
    const r = await step([''], { copied: `Use this token to access the HTTP API:\n${token}\n` })
    expect(BOTFATHER).toBe('https://t.me/BotFather?text=/newbot')
    expect(r.did).toEqual([`open ${BOTFATHER}`, `connect @my_bot ${token}`])
    // Telegram may be only on your phone: the token still has to get to this computer.
    expect(r.shown).toContain('web.telegram.org')
    expect(r.asked).toHaveLength(1)
    expect(r.value).toBe(true)
    // What it found is shown, but not the secret in it.
    expect(r.shown).toContain(maskToken(token))
    expect(r.shown).not.toContain(token)
  })

  test('where no link can be opened (over SSH), it is shown instead, and it asks to paste the token', async () => {
    const r = await step(['', token], { opens: false })
    expect(r.shown).toContain(`Open ${BOTFATHER}`)
    expect(r.asked[0]).toContain('Paste the token here')
    expect(r.shown).toContain('then paste it here')
    expect(r.did.at(-1)).toBe(`connect @my_bot ${token}`)
  })

  test('nothing copied, not a token, or one Telegram refuses: it asks again', async () => {
    const r = await step(['', 'hello', other, token])
    expect(r.asked).toHaveLength(4)
    expect(r.shown).toContain("couldn't find a token on your clipboard")
    expect(r.shown).toContain("doesn't look like a bot token")
    expect(r.did).toEqual([`open ${BOTFATHER}`, `connect @my_bot ${token}`])
  })

  test('"skip" leaves it for later, and so does nobody at the terminal', async () => {
    const skipped = await step(['skip'])
    expect(skipped).toMatchObject({ value: false, asked: { length: 1 } })
    expect(skipped.shown).toContain('Connect it later with: cq telegram <token>')
    const nobody = await step([])
    expect(nobody.value).toBe(false)
    expect(nobody.shown).toContain('Connect it later with: cq telegram <token>')
  })

  test('a bot from last time only needs the tap on Start; a paired one needs nothing', async () => {
    const waiting = await step([], { telegram: { ...none, enabled: true, token } })
    expect(waiting).toMatchObject({ asked: [], did: [`connect @my_bot ${token}`], value: true })
    const paired = await step([], { telegram: { ...none, enabled: true, token, ownerId: 7, ownerName: '@me' } })
    expect(paired).toMatchObject({ asked: [], did: [], value: true })
    expect(paired.shown).toContain('paired with @me')
    // Telegram refuses that token by now (revoked): a new one, then.
    const revoked = await step([token], { telegram: { ...none, enabled: true, token: other } })
    expect(revoked.did).toEqual([`open ${BOTFATHER}`, `connect @my_bot ${token}`])
  })
})

describe('pairing your phone', () => {
  const waiting: TelegramStatus = { ok: true, bot: '@my_bot', paired: false, owner: null, pairCode: '123456', error: null }
  const link = 'https://t.me/my_bot?start=123456'

  test('your bot opens with Start to tap, the same link is there as a QR code, and the tap ends it', async () => {
    const opened: string[] = []
    const states = [null, waiting, { ...waiting, paired: true, owner: '@me', pairCode: null }]
    const r = await atTerminal([], () => pairPhone('@my_bot', '123456', { open: async url => (opened.push(url), true), status: async () => states.shift()!, pause: async () => {} }))
    expect(pairLink('@my_bot', '123456')).toBe(link)
    expect(opened).toEqual([link])
    expect(r.asked).toEqual([])
    expect(r.shown).toContain(renderUnicodeCompact(link, { ecc: 'L', border: 2 }).split('\n')[5]!)
    expect(r.shown).toContain(`\n  ${link}\n`)
    // For whoever finds the bot by its name instead.
    expect(r.shown).toContain('/start 123456')
    expect(r.shown).toContain('✅ Paired with @me.')
    expect(r.value).toBe(true)
    expect(states).toEqual([])
  })

  test('nobody taps Start: it stops waiting, and says how to see the link again', async () => {
    let waits = 0
    const r = await atTerminal([], () => pairPhone('@my_bot', '123456', { open: async () => false, status: async () => waiting, pause: async () => void waits++ }))
    expect(r.value).toBe(false)
    expect(waits).toBe(300)
    expect(r.shown).toContain('scan this with your phone, or open the link')
    expect(r.shown).toContain('Run cq telegram')
  })

  test('cq telegram shows the link and its QR code again while the bot waits, and who it is paired with after', async () => {
    const home = tmp()
    writeFileSync(join(home, 'config.json'), JSON.stringify({ telegram: { enabled: true, token: '123456:AAGfQr-7YT_C5bSe_BGHz7TZsUQRmA3jVD4' } }))
    writeFileSync(join(home, 'token'), 'local')
    let status = waiting
    // The background service, as far as this command sees it.
    const service = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: req => (new URL(req.url).pathname === '/api/telegram' && req.headers.get('x-cq-token') === 'local' ? Response.json(status) : new Response('', { status: 401 })),
    })
    const cq = async () => {
      const proc = Bun.spawn([process.execPath, join(import.meta.dir, '..', 'src', 'cli', 'cq.ts'), 'telegram'], {
        env: { ...process.env, CQ_HOME: home, CQ_PORT: String(service.port) },
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'inherit',
      })
      return { out: await new Response(proc.stdout).text(), code: await proc.exited }
    }
    try {
      const shown = await cq()
      expect(shown.code).toBe(0)
      expect(shown.out).toContain(renderUnicodeCompact(link, { ecc: 'L', border: 2 }))
      expect(shown.out).toContain(`\n  ${link}\n`)
      status = { ...waiting, paired: true, owner: '@me', pairCode: null }
      expect((await cq()).out).toBe('@my_bot is paired with @me.\n')
    } finally {
      service.stop(true)
    }
    // Stopped: the bot is still yours, so nobody is told to make another.
    expect((await cq()).out).toBe("Your bot isn't connected right now: Afterhours isn't running. cq doctor says what to do.\n")
  }, 30_000)
})

describe('choosing the folder in setup, by browsing', () => {
  const unix = { wsl: false, windows: false }

  test('start in the home folder, open a folder by number, go up, and Enter chooses where you are', () => {
    const home = tmp()
    for (const n of ['Documents', 'Pictures']) mkdirSync(join(home, n))
    mkdirSync(join(home, 'Documents', 'Work'))
    const t = script(['1', '1', 'u', '', ])
    // Documents → Work → up (Documents) → Enter.
    let chosen = ''
    try {
      chosen = chooseFolder(undefined, { found: [], env: { ...unix, home } })
    } finally {
      t.done()
    }
    expect(chosen).toBe(join(home, 'Documents'))
    expect(t.shown.join('\n')).toContain('You are in: ~')
    expect(t.shown.join('\n')).toContain('1) Documents')
    expect(t.shown.join('\n')).toContain('You are in: ~/Documents')
  })

  test('pages, a shortcut, and a typed folder', () => {
    const home = tmp()
    for (let i = 0; i < 12; i++) mkdirSync(join(home, `d${String(i).padStart(2, '0')}`))
    const shortcut = join(home, 'd05')
    const t1 = script(['n', 'n', 'p', 'a'])
    let chosen = ''
    try {
      chosen = chooseFolder(undefined, { found: [{ path: shortcut, why: '5 git projects' }], env: { ...unix, home } })
    } finally {
      t1.done()
    }
    expect(chosen).toBe(shortcut)
    expect(t1.shown.join('\n')).toContain('page 1 of 2')
    expect(t1.shown.join('\n')).toContain('page 2 of 2')
    expect(t1.shown.join('\n')).toContain('a) ')
    const t2 = script(['/definitely/not/here', join(home, 'd03')])
    try {
      chosen = chooseFolder(undefined, { found: [], env: { ...unix, home } })
    } finally {
      t2.done()
    }
    expect(chosen).toBe(join(home, 'd03'))
    expect(t2.shown.join('\n')).toContain('Not a folder I can use')
  })

  test('mistakes are answered, not fatal: a number that is not there, up, then Enter', () => {
    const home = tmp()
    mkdirSync(join(home, 'only'))
    const t = script(['9', 'u', ''])
    let chosen = ''
    try {
      chosen = chooseFolder(undefined, { found: [], env: { ...unix, home } })
    } finally {
      t.done()
    }
    expect(t.shown.join('\n')).toContain("There's no 9 on this page.")
    expect(chosen).toBe(dirname(home))
  })

  test('opens next to a folder already chosen, so its neighbours show', () => {
    const home = tmp()
    mkdirSync(join(home, 'a'))
    mkdirSync(join(home, 'b'))
    const t = script([''])
    let chosen = ''
    try {
      chosen = chooseFolder(join(home, 'a'), { found: [], env: { ...unix, home } })
    } finally {
      t.done()
    }
    expect(chosen).toBe(home)
    expect(t.shown.join('\n')).toContain('2) b')
  })
})
