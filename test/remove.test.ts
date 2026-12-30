// Removing it from a computer, and starting it over: `cq uninstall --all` and `cq reset`. The home
// folders, projects and queues are real ones in a temp folder; what runs, sudo, the package managers and
// the service are pretend, so nothing on the machine it runs on is stopped or removed.

import { afterAll, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deleteOnceEnded, onceEnded, reset, throughSudo, tmuxServer, uninstallAll, type Computer } from '../src/cli/remove'
import { systemProcs } from '../src/daemon/procs'
import { Store } from '../src/daemon/store'
import { noteAdded, readAdded, startNote } from '../src/shared/added'
import type { Job } from '../src/shared/types'
import { atTerminal } from './fakes'

const posix = process.platform !== 'win32'
const root = realpathSync(mkdtempSync(join(tmpdir(), 'cq-remove-')))
afterAll(() => rmSync(root, { recursive: true, force: true }))
/** No system gives out a pid this high. */
const NOBODY = 99_999_999
const LINE = 'export PATH="$HOME/.local/bin:$PATH"'
/** What install.sh puts at the end of a shell's startup file. */
const ADDED = `\n# Afterhours (cq)\n${LINE}\n`
const TOKEN = '123456789:AAH4-not-a-real-token'
const BOT = { enabled: true, token: TOKEN, ownerId: 42, ownerName: 'Sam' }

/**
 * A computer that Afterhours runs on. `on` is what's there, `has` where programs are, `did` everything
 * done to it, `refuses` commands that fail. Tests change `c` where theirs is different.
 */
function computer(os: Computer['os'] = 'mac') {
  const home = mkdtempSync(join(root, 'home-'))
  const state = join(home, '.afterhours')
  mkdirSync(join(state, 'bin'), { recursive: true })
  writeFileSync(join(state, 'bin', 'cq'), 'cq')
  const did: string[] = []
  const on = { service: true, daemon: true, tasks: false, command: true, lingering: false }
  const has: Partial<Record<Parameters<Computer['find']>[0], string>> = {}
  const refuses = new Set<string>()
  const c: Computer = {
    os,
    home,
    state,
    chose: false,
    install: { kind: 'release' },
    inTask: false,
    throughSudo: false,
    background: {
      name: 'its service',
      state: () => (on.service ? c.state : null),
      there: () => on.service,
      stop: () => void (did.push('stop the service'), (on.daemon = false)),
      remove: () => void (did.push('remove the service'), (on.service = on.daemon = false)),
    },
    daemon: async () => (on.daemon ? { pid: NOBODY, home: c.state } : null),
    terminals: {
      name: 'a pretend tmux',
      pids: async () => (on.tasks ? [NOBODY] : null),
      close: () => void (did.push('end the tasks'), (on.tasks = false)),
      byHand: () => 'tmux kill-server',
    },
    command: { where: join(home, '.local', 'bin', 'cq'), there: () => on.command, remove: () => void (did.push('remove cq'), (on.command = false)) },
    lingering: os === 'linux' ? { on: () => on.lingering, off: () => (did.push('stop lingering'), !(on.lingering = refuses.has('loginctl'))) } : null,
    sudoRule: join(home, 'sudoers'),
    sleepAgain: () => (did.push('sleep again'), true),
    find: what => has[what] ?? null,
    removeTool: () => null,
    run: () => ({ ok: false, out: '' }),
    here: argv => {
      did.push(argv.join(' '))
      const ok = !refuses.has(argv[0]!)
      if (ok && argv[1] === 'rm') rmSync(argv.at(-1)!)
      return ok
    },
  }
  const queue = (jobs: Partial<Job>[] = []) => {
    const store = new Store(join(c.state, 'state.db'))
    for (const job of jobs) {
      const added = store.addJob(
        { projectDir: home, prompt: 'p', plan: false, review: false, execMode: 'auto', model: 'sonnet', effort: 'low', sessionPolicy: 'new', source: 'cli', ...job } as Parameters<Store['addJob']>[0],
        1,
      )
      store.updateJob(added.id, { status: 'done', ...job })
    }
    return store
  }
  const put = (name: string, text: string) => writeFileSync(join(c.state, name), text)
  return { c, home, on, has, did, refuses, queue, put }
}

/** `cq uninstall --all` there, with these answers. */
const uninstall = (m: ReturnType<typeof computer>, ...answers: (string | null)[]) => atTerminal(answers, () => uninstallAll(m.c))

/** A project with a commit, and these branches; `main` gets the ones in `merged`. */
function project(home: string, name: string, branches: string[], merged: string[] = []): string {
  const dir = join(home, name)
  let at = 1_766_000_000
  const git = (...args: string[]) => {
    const env = { ...process.env, GIT_COMMITTER_DATE: `${++at} +0000` }
    const r = Bun.spawnSync(['git', '-c', 'user.name=T', '-c', 'user.email=t@example.com', '-C', dir, ...args], { env, stdout: 'ignore', stderr: 'pipe' })
    if (r.exitCode !== 0) throw new Error(r.stderr.toString())
  }
  mkdirSync(dir)
  git('init', '-q', '-b', 'main')
  git('commit', '-q', '--allow-empty', '-m', 'start')
  for (const branch of branches) {
    git('checkout', '-q', '-b', branch, 'main')
    git('commit', '-q', '--allow-empty', '-m', branch)
  }
  git('checkout', '-q', 'main')
  for (const branch of merged) git('merge', '-q', '--no-ff', '-m', 'merge', branch)
  return dir
}

describe('cq uninstall --all', () => {
  test('lists what is there, asks once, and removes it: what runs first, its folder after that', async () => {
    const m = computer()
    m.on.tasks = true
    m.queue().close()
    writeFileSync(m.c.sudoRule, 'rule')
    writeFileSync(join(m.home, '.zshrc'), `alias ll='ls -l'\n${ADDED}`)
    const r = await uninstall(m, 'y')
    const listed = [
      'Afterhours in the background (its service)',
      'the terminals its tasks run in (a pretend tmux)',
      `the rule that lets it work with the lid closed (${m.c.sudoRule})`,
      'the cq command (~/.local/bin/cq)',
      'the line for it in ~/.zshrc',
      '~/.afterhours: the queue, the history, the settings and cq itself',
    ]
    expect(r.shown.split('\n').filter(l => l.startsWith('  • ')).map(l => l.slice(4).replace(/; .*/, ''))).toEqual(listed)
    expect(r.shown.split('\n').filter(l => l.startsWith('  ✔ ')).map(l => l.slice(4))).toEqual(listed)
    expect(r.asked).toHaveLength(1)
    expect(r.asked[0]).toContain('(y/N)')
    expect(m.did).toEqual(['remove the service', 'end the tasks', `sudo rm -f ${m.c.sudoRule}`, 'remove cq'])
    expect(readdirSync(m.home)).toEqual(['.zshrc'])
    expect(readFileSync(join(m.home, '.zshrc'), 'utf8')).toBe("alias ll='ls -l'\n")
    expect(r.shown).toContain('Afterhours is gone from this Mac.')
    expect(r.code).toBe(0)
  })

  test('and no more than that: nothing it doesn’t find is named', async () => {
    const m = computer('linux')
    m.on.service = m.on.daemon = m.on.command = false
    const r = await uninstall(m, 'y')
    expect(r.shown.match(/ {2}[•✔] /g)).toHaveLength(2)
    expect(existsSync(m.c.state)).toBe(false)
    // Once more: nothing's left, so there's nothing to ask.
    const again = await uninstall(m, 'y')
    expect(again.asked).toEqual([])
    expect(again.shown).toBe("There's nothing of Afterhours left to remove on this computer.")
  })

  test('without a yes nothing is touched: no, just Enter, and nobody at the terminal', async () => {
    for (const answer of ['n', '', 'yes please', null]) {
      const m = computer()
      m.on.tasks = true
      writeFileSync(join(m.home, '.zshrc'), ADDED)
      const r = await uninstall(m, answer)
      expect(r.asked).toHaveLength(1)
      expect(r.shown).toEndWith('Nothing was removed.')
      expect(m.did).toEqual([])
      expect(existsSync(join(m.c.state, 'bin', 'cq'))).toBe(true)
      expect(readFileSync(join(m.home, '.zshrc'), 'utf8')).toBe(ADDED)
    }
  })

  test('first it says which tasks end, and which branches have work that isn’t merged', async () => {
    const m = computer()
    // The first is from before a cq reset: only Git knows it. The last is yours.
    const shop = project(m.home, 'shop', ['afterhours/0-before', 'afterhours/1-cart', 'afterhours/2-search', 'afterhours/3-pay', 'my-own'], ['afterhours/1-cart'])
    const odd = project(m.home, "Sam's site", ['afterhours/6-menu'])
    m.queue([
      { projectDir: shop, branch: 'afterhours/1-cart' },
      { projectDir: shop, branch: 'afterhours/3-pay', branchNote: 'sent as a pull request' },
      { projectDir: shop, branch: 'afterhours/2-search', branchNote: 'merged' },
      // Went on in the same branch after that.
      { projectDir: shop, branch: 'afterhours/2-search' },
      { projectDir: join(m.home, 'deleted'), branch: 'afterhours/5-x' },
      { projectDir: odd, branch: 'afterhours/6-menu', prompt: 'Add a\nmenu', status: 'running' },
      { projectDir: shop, prompt: 'Which colour?', status: 'held' },
      { projectDir: shop, prompt: 'Later', status: 'queued' },
    ]).close()
    const r = await uninstall(m, 'n')
    expect(r.shown).toContain("  ! 2 tasks are at work or waiting for you, and won't finish: #6 Add a menu, #7 Which colour?\n")
    expect(r.shown).toContain("  ! 1 task is in the queue, and won't run: #8 Later\n")
    expect(r.shown).toContain(
      `  ! 3 branches have work that isn't merged. It stays in your projects; to merge it:\n      git -C ~/shop merge afterhours/2-search\n      git -C ~/shop merge afterhours/0-before\n      git -C '${odd.replace("'", `'\\''`)}' merge afterhours/6-menu\n`,
    )
    expect(r.shown).toContain('Your projects stay as they are')
  })

  test('a branch named after its task is known by its mark; one of yours with a name like it isn’t', async () => {
    const m = computer()
    const shop = project(m.home, 'shop', ['add-dark-mode', 'Feature/Cart', 'done', 'my-own'], ['done'])
    const git = (...args: string[]) => Bun.spawnSync(['git', '-C', shop, ...args])
    for (const branch of ['add-dark-mode', 'Feature/Cart', 'done']) git('config', `branch.${branch}.afterhours`, 'true')
    m.queue([{ projectDir: shop, branch: 'add-dark-mode' }]).close()
    const r = await uninstall(m, 'n')
    expect(r.shown).toContain("  ! 2 branches have work that isn't merged. It stays in your projects; to merge it:\n      git -C ~/shop merge Feature/Cart\n      git -C ~/shop merge add-dark-mode\n")
  })

  test('nothing to warn about: no warnings', async () => {
    const m = computer()
    m.queue([{ status: 'done' }, { status: 'failed' }]).close()
    expect((await uninstall(m, 'n')).shown).not.toContain('!')
  })

  test('settings and a queue that can’t be read are no reason to keep them', async () => {
    const m = computer()
    m.put('config.json', `{ "telegram": { "token": "${TOKEN}", `)
    m.put('state.db', 'not a database, and longer than nothing')
    const r = await uninstall(m, 'y')
    expect(r.shown).toContain("The queue can't be read")
    expect(existsSync(m.c.state)).toBe(false)
    // Even so, it knows there's a bot.
    expect(r.shown).toContain('/deletebot to @BotFather')
    expect(r.shown).not.toContain(TOKEN)
    expect(r.code).toBe(0)
  })

  test('what can’t be removed is said, with how to do it yourself, and the rest still goes', async () => {
    const m = computer()
    writeFileSync(m.c.sudoRule, 'rule')
    m.refuses.add('sudo')
    m.c.command.remove = () => {
      throw new Error('EACCES: permission denied')
    }
    const r = await uninstall(m, 'y')
    expect(r.shown).toContain(`That didn't work. Do it yourself: sudo rm ${m.c.sudoRule}`)
    expect(r.shown).toContain("That didn't work (EACCES: permission denied). Do it yourself: rm ~/.local/bin/cq")
    expect(existsSync(m.c.state)).toBe(false)
    expect(r.shown).toContain("The rest is gone. What's marked ✖ is left for you.")
    expect(r.shown).not.toContain('is gone from this Mac')
    expect(r.code).toBe(1)
  })

  test('its folder stays for as long as something still works in it', async () => {
    const m = computer()
    m.c.background.remove = () => {}
    const r = await uninstall(m, 'y')
    expect(existsSync(join(m.c.state, 'bin', 'cq'))).toBe(true)
    expect(r.shown).toContain("That didn't work. Do it yourself: rm -rf ~/.afterhours")
    expect(r.code).toBe(1)
  })

  test('a folder you chose yourself (CQ_HOME) could hold anything: it stays, and is named', async () => {
    const m = computer()
    m.c.chose = true
    const r = await uninstall(m, 'y')
    expect(m.did).toEqual(['remove the service', 'remove cq'])
    expect(existsSync(join(m.c.state, 'bin', 'cq'))).toBe(true)
    expect(r.shown).toContain('  • ~/.afterhours, the folder you chose for its queue and settings: see what else is in there first')
  })

  test.skipIf(!posix)('a folder that is a link to another disk: both go', async () => {
    const m = computer()
    const disk = mkdtempSync(join(root, 'disk-'))
    rmSync(m.c.state, { recursive: true })
    writeFileSync(join(disk, 'config.json'), '{}')
    symlinkSync(disk, m.c.state)
    await uninstall(m, 'y')
    expect(existsSync(disk)).toBe(false)
    expect(readdirSync(m.home)).toEqual([])
  })

  test('sleep held off for tasks is on again before what that takes is gone', async () => {
    for (const [os, sleeps] of [['mac', 'SleepDisabled\t\t1'], ['mac', 'SleepDisabled 0'], ['windows', ''], ['linux', '']] as const) {
      const m = computer(os)
      if (os === 'mac') writeFileSync(m.c.sudoRule, 'rule')
      // Windows, WSL too: what closing the lid did before.
      else m.put('lid.json', '{"ac":1,"dc":1}')
      m.c.run = argv => ({ ok: true, out: argv[0] === 'pmset' ? ` ${sleeps}\n` : '' })
      const store = m.queue()
      store.kvSet('awake.lid', { since: 1 })
      store.close()
      let ready = false
      m.c.sleepAgain = () => (m.did.push('sleep again'), (ready = existsSync(m.c.state) && (os !== 'mac' || existsSync(m.c.sudoRule))))
      const r = await uninstall(m, 'y')
      const held = sleeps !== 'SleepDisabled 0'
      expect({ os, slept: m.did.filter(d => d === 'sleep again').length, ready, listed: r.shown.includes('• sleep, held off for its tasks') }).toEqual({ os, slept: held ? 1 : 0, ready: held, listed: held })
      expect(m.did.indexOf('sleep again')).toBeLessThan(held ? m.did.length : 0)
      expect(r.code).toBe(0)
    }
  })

  test('a Mac you keep awake yourself is left that way', async () => {
    const m = computer()
    writeFileSync(m.c.sudoRule, 'rule')
    m.queue().close()
    m.c.run = () => ({ ok: true, out: ' SleepDisabled 1' })
    await uninstall(m, 'y')
    expect(m.did).not.toContain('sleep again')
  })

  test('Windows: its Path, and commands PowerShell knows', async () => {
    const m = computer('windows')
    m.on.tasks = true
    m.c.command.where = 'C:\\Users\\sam\\.afterhours\\bin'
    m.has.git = 'C:\\Program Files\\Git\\bin\\bash.exe'
    noteAdded('git', '', join(m.c.state, 'added'))
    const winget = await uninstall({ ...m, c: { ...m.c, run: argv => ({ ok: argv[0] === 'winget.exe', out: '' }) } }, 'y', 'y')
    expect(winget.shown).toContain('cq on your Path (C:\\Users\\sam\\.afterhours\\bin)')
    expect(winget.asked[1]).toContain('Remove Git for Windows? It runs: winget uninstall --id Git.Git -e')
    expect(m.did.at(-1)).toBe('powershell.exe -NoProfile -Command winget uninstall --id Git.Git -e')
    expect(winget.shown).toContain('gone from this PC')
    // A PC without winget got it with Git's own installer, which left its own uninstaller.
    const without = computer('windows')
    without.has.git = m.has.git
    noteAdded('git', '', join(without.c.state, 'added'))
    expect((await uninstall(without, 'y')).asked[1]).toContain("Start-Process -Wait 'C:\\Program Files\\Git\\unins000.exe'")
  })

  test('from Homebrew: its package goes too, and Homebrew says whether anything else needs its tmux', async () => {
    for (const [leaves, asks] of [['gh\ntmux\n', 1], ['gh\n', 0]] as const) {
      const m = computer()
      m.c.install = { kind: 'homebrew', cq: '/opt/homebrew/bin/cq' }
      m.c.run = argv => ({ ok: true, out: argv.join(' ') === 'brew leaves --installed-as-dependency' ? leaves : '' })
      const r = await uninstall(m, 'y', 'y')
      expect(r.asked).toHaveLength(1 + asks)
      expect(m.did.slice(2)).toEqual(['brew uninstall afterhours', ...(asks ? ['sh -c brew uninstall tmux'] : [])])
    }
  })

  describe('what the installer added besides it', () => {
    const native = '/home/sam/.local/share/claude/versions/2.1.0'

    test('is offered one by one, each with its command, and only a yes removes it', async () => {
      const m = computer('linux')
      Object.assign(m.has, { git: '/usr/bin/git', tmux: '/usr/bin/tmux', claude: native, curl: '/usr/bin/curl' })
      // PowerShell ends its lines with \r\n, and a second install can note the same again.
      m.put('added', 'git apt-get\r\ntmux apt-get\nclaude\ntmux apt-get\nsomething-new\n')
      const sudo = process.getuid?.() === 0 ? '' : 'sudo '
      const r = await uninstall(m, 'y', '', 'y', 'n')
      expect(r.asked.slice(1).map(q => q.trim().replace(/ \(y\/N\).*/, ''))).toEqual([
        `Remove Git? It runs: ${sudo}apt remove git`,
        `Remove tmux? It runs: ${sudo}apt remove tmux`,
        'Remove Claude Code (your chats stay)? It runs: rm -f ~/.local/bin/claude; rm -rf ~/.local/share/claude',
      ])
      expect(m.did.filter(d => d.startsWith('sh '))).toEqual([`sh -c ${sudo}apt remove tmux`])
    })

    test('is not when it’s gone by now, went with its folder, or came some other way since', async () => {
      const m = computer('linux')
      Object.assign(m.has, { tmux: join(m.c.state, 'bin', 'tmux'), claude: '/usr/bin/claude' })
      m.put('added', 'git apt-get\ntmux apt-get\nclaude\n')
      const r = await uninstall(m, 'y')
      expect(r.asked).toHaveLength(1)
      expect(r.shown).not.toContain('installed for Afterhours')
    })

    test('Apple’s tools say what else needs them; one that doesn’t go is said', async () => {
      const m = computer()
      m.has['apple-tools'] = '/Library/Developer/CommandLineTools'
      m.put('added', 'apple-tools\n')
      m.refuses.add('sh')
      const r = await uninstall(m, 'y', 'y')
      expect(r.asked[1]).toMatch(/Homebrew needs them.*sudo rm -rf \/Library\/Developer\/CommandLineTools/)
      expect(r.shown).toContain("✖ That didn't work.")
    })

    test('installed before there was a note: the commands, for you to judge, and no question', async () => {
      const m = computer()
      m.has.claude = native
      m.c.removeTool = () => 'brew uninstall tmux'
      const r = await uninstall(m, 'y')
      expect(r.asked).toHaveLength(1)
      expect(r.shown).toContain('\n  tmux: brew uninstall tmux\n  Claude Code (your chats stay): rm -f ~/.local/bin/claude; rm -rf ~/.local/share/claude\n')
      // An empty note knows better: nothing was added.
      const none = computer()
      none.has.claude = native
      startNote(join(none.c.state, 'added'))
      expect((await uninstall(none, 'y')).shown).not.toContain('claude')
    })

    test('lingering goes with the rest if it was turned on for this; otherwise it may be yours, so it asks', async () => {
      const ours = computer('linux')
      ours.on.lingering = true
      ours.put('added', 'linger\n')
      const r = await uninstall(ours, 'y')
      expect(r.asked).toHaveLength(1)
      // Last: turning it off can end whatever runs for you without a login, this too.
      expect(ours.did.at(-1)).toBe('stop lingering')
      expect(r.shown).toContain('  ✔ lingering')
      for (const [answer, off] of [['', true], ['y', false]] as const) {
        const m = computer('linux')
        m.on.lingering = true
        m.put('added', '')
        const asked = await uninstall(m, 'y', answer)
        expect(asked.asked[1]).toContain('(lingering)')
        expect(m.on.lingering).toBe(off)
      }
      // Where your account may not turn it off, sudo does.
      const sudo = computer('linux')
      sudo.on.lingering = true
      sudo.put('added', 'linger\n')
      sudo.refuses.add('loginctl')
      const last = sudo.c.here
      sudo.c.here = argv => (argv[1] === 'loginctl' ? (sudo.did.push(argv.slice(0, 3).join(' ')), !(sudo.on.lingering = false)) : last(argv))
      expect((await uninstall(sudo, 'y')).code).toBe(0)
      expect(sudo.did.at(-1)).toBe('sudo loginctl disable-linger')
    })
  })

  test('Linux: the rule for when nobody is logged in goes too, and only that file', async () => {
    const file = '/etc/polkit-1/rules.d/49-afterhours.rules'
    const run = async (note: string) => {
      const m = computer('linux')
      m.c.here = argv => (m.did.push(argv.join(' ')), true)
      m.put('added', note)
      return { ...(await uninstall(m, 'y')), did: m.did }
    }
    const r = await run(`polkit-rule ${file}\n`)
    expect(r.did).toContain(`sudo rm -f ${file} /etc/polkit-1/localauthority/50-local.d/afterhours.pkla`)
    expect(r.shown).toContain('nobody logged in')
    expect((await run('polkit-rule /etc/passwd\n')).did.join()).not.toContain('sudo')
  })

  test('Linux: what closing the lid does goes back to how it was', async () => {
    const m = computer('linux')
    m.put('lid.json', '{}')
    expect((await uninstall(m, 'y')).shown).toContain('sleep, held off for its tasks')
    expect(m.did).toContain('sleep again')
  })

  describe.skipIf(!posix)('the line in the shell’s startup file', () => {
    /** The file after it, from `text`. */
    async function after(text: string | Uint8Array, name = '.bashrc'): Promise<string | null> {
      const m = computer('linux')
      writeFileSync(join(m.home, name), text)
      await uninstall(m, 'y')
      return existsSync(join(m.home, name)) ? readFileSync(join(m.home, name), 'latin1') : null
    }

    test('goes, and nothing else does', async () => {
      expect(await after(`# mine\n${ADDED}`)).toBe('# mine\n')
      expect(await after(`# mine\n${ADDED}\nalias x=y\n`)).toBe('# mine\n\nalias x=y\n')
      // Installed twice, in a file that had none of its own.
      expect(await after(ADDED + ADDED, '.profile')).toBeNull()
      // Yours, though it says the same; or ours, but you changed it.
      for (const own of [`${LINE}\n`, '# Afterhours (cq)\nexport PATH="$HOME/.local/bin:$HOME/go/bin:$PATH"\n']) expect(await after(own)).toBe(own)
      // Whatever encoding the rest is in.
      const latin = Buffer.from('# caf\xe9 \xff\n', 'latin1')
      expect(await after(Buffer.concat([latin, Buffer.from(ADDED)]))).toBe('# caf\xe9 \xff\n')
    })

    test('goes from the file itself when that’s a link, and its mode stays', async () => {
      const m = computer()
      const dotfiles = join(m.home, 'dotfiles')
      writeFileSync(dotfiles, ADDED, { mode: 0o600 })
      chmodSync(dotfiles, 0o600)
      symlinkSync(dotfiles, join(m.home, '.zshrc'))
      await uninstall(m, 'y')
      expect(lstatSync(join(m.home, '.zshrc')).isSymbolicLink()).toBe(true)
      expect(readFileSync(dotfiles, 'utf8')).toBe('')
      expect(statSync(dotfiles).mode & 0o777).toBe(0o600)
    })

    test('and what else was on the PATH through it is said, with the line to put back', async () => {
      const claude = (m: ReturnType<typeof computer>) => (mkdirSync(join(m.home, '.local', 'bin'), { recursive: true }), writeFileSync(join(m.home, '.local', 'bin', 'claude'), ''), m)
      const m = claude(computer())
      writeFileSync(join(m.home, '.zshrc'), ADDED)
      expect((await uninstall(m, 'y')).shown).toContain(`claude is still in ~/.local/bin, which new terminals knew through that line. If you use it, put it back:\n  echo '${LINE}' >> ~/.zshrc`)
      // With a line of your own, or Ubuntu's in .profile, it's still on the PATH. zsh doesn't read that one.
      for (const [file, other, said] of [['.zshrc', '.zshrc', false], ['.bashrc', '.profile', false], ['.zshrc', '.profile', true]] as const) {
        const own = claude(computer())
        writeFileSync(join(own.home, file), ADDED)
        writeFileSync(join(own.home, other), `PATH="$HOME/.local/bin:$PATH"\n${file === other ? ADDED : ''}`)
        expect((await uninstall(own, 'y')).shown.includes('claude is still')).toBe(said)
      }
    })
  })
})

describe('cq reset', () => {
  const now = new Date(2026, 11, 25, 9, 5)
  /** `cq reset` there, with these answers; `setups` is what the state folder had each time setup ran. */
  async function start(m: ReturnType<typeof computer>, ...answers: (string | null)[]) {
    const setups: string[][] = []
    const r = await atTerminal(answers, () => reset(m.c, { now, setup: async () => void setups.push(readdirSync(m.c.state).filter(f => !/-(wal|shm)$/.test(f)).sort()) }))
    return { ...r, setups }
  }
  const saved = (m: ReturnType<typeof computer>, name = '2026-12-25-0905') => join(m.c.state, 'backups', name)
  /** A computer it has been used on, with everything the state folder can have. */
  function used(os: Computer['os'] = 'mac') {
    const m = computer(os)
    m.on.tasks = true
    m.put('config.json', JSON.stringify({ port: 7787, parallel: 3, telegram: BOT }))
    for (const name of ['token', 'identity.json', 'env', 'added', 'mine.txt']) m.put(name, name)
    for (const dir of ['logs', 'jobs', 'uploads']) mkdirSync(join(m.c.state, dir))
    writeFileSync(join(m.c.state, 'jobs', '7.settings.json'), '{}')
    const store = m.queue(Array.from({ length: 12 }, () => ({})))
    store.kvSet('telegram.offset', 5001)
    store.kvSet('telegram.look', 7)
    store.kvSet('paused', true)
    store.close()
    return m
  }

  test('stops it, puts the queue, history and settings aside, keeps the bot, and sets it up again', async () => {
    const m = used()
    const r = await start(m, 'y', 'y')
    expect(m.did).toEqual(['stop the service', 'end the tasks'])
    expect(r.asked).toHaveLength(2)
    expect(r.asked[1]).toContain('Keep your Telegram bot, paired with Sam? (Y/n)')
    // What's kept: cq and its launcher, what you wrote yourself, and what was installed for it.
    expect(r.setups).toEqual([['added', 'backups', 'bin', 'config.json', 'env', 'mine.txt', 'state.db']])
    expect(JSON.parse(readFileSync(join(m.c.state, 'config.json'), 'utf8'))).toEqual({ telegram: BOT })
    expect(statSync(join(m.c.state, 'config.json')).mode & 0o777).toBe(posix ? 0o600 : 0o666)
    const store = new Store(join(m.c.state, 'state.db'))
    // The bot goes on where it was, instead of answering its last messages again.
    expect([store.kvGet('telegram.offset'), store.kvGet('telegram.look'), store.kvGet('paused')]).toEqual([5001, 7, undefined])
    store.close()
    // The copy has all of it.
    expect(readdirSync(saved(m)).filter(f => !/-(wal|shm)$/.test(f)).sort()).toEqual(['config.json', 'identity.json', 'jobs', 'logs', 'state.db', 'token', 'uploads'])
    if (posix) expect(statSync(saved(m)).mode & 0o777).toBe(0o700)
    const old = new Store(join(saved(m), 'state.db'))
    expect(old.getJob(12)).not.toBeNull()
    old.close()
    expect(r.shown).toContain('✔ Saved the old queue, history and settings in ~/.afterhours/backups/2026-12-25-0905')
  })

  test('the next task’s number goes on from the last one’s: branches and old messages go by it', async () => {
    const next = (m: ReturnType<typeof computer>) => {
      const store = m.queue([{}])
      const { id } = store.db.query<{ id: number }, []>('SELECT MAX(id) AS id FROM jobs').get()!
      store.close()
      return id
    }
    const m = used()
    await start(m, 'y', 'y')
    expect(next(m)).toBe(13)
    // A second time right after, and without the bot.
    await start(m, 'y', 'n')
    expect(readdirSync(join(m.c.state, 'backups')).sort()).toEqual(['2026-12-25-0905', '2026-12-25-0905-2'])
    expect(next(m)).toBe(14)
    // From the tasks' own files, when the queue can't be read any more.
    const broken = used()
    broken.put('state.db', 'broken')
    await start(broken, 'y', 'y')
    expect(next(broken)).toBe(8)
  })

  test('without the bot, nothing of it is left but in the copy', async () => {
    const m = used()
    const r = await start(m, 'y', 'n')
    expect(r.setups).toEqual([['added', 'backups', 'bin', 'env', 'mine.txt', 'state.db']])
    const store = new Store(join(m.c.state, 'state.db'))
    expect(store.kvGet('telegram.offset')).toBeUndefined()
    store.close()
    // No bot to keep: nothing to ask.
    const none = used()
    none.put('config.json', '{}')
    expect((await start(none, 'y')).asked).toHaveLength(1)
  })

  test('without a yes nothing is stopped, moved or set up', async () => {
    for (const answer of ['n', '', null]) {
      const m = used()
      const before = readdirSync(m.c.state).sort()
      const r = await start(m, answer)
      expect(r).toMatchObject({ setups: [], code: 0 })
      expect(r.shown).toEndWith('Nothing was changed.')
      expect(m.did).toEqual([])
      expect(readdirSync(m.c.state).filter(f => !/-(wal|shm)$/.test(f)).sort()).toEqual(before.filter(f => !/-(wal|shm)$/.test(f)))
    }
  })

  test('a broken setup is what it’s for: settings and a queue that can’t be read', async () => {
    const m = used()
    m.put('config.json', `{ "telegram": { "enabled": true, "token": "${TOKEN}" `)
    m.put('state.db', 'broken')
    for (const f of ['state.db-wal', 'state.db-shm']) rmSync(join(m.c.state, f), { force: true })
    const r = await start(m, 'y')
    expect(r.setups).toHaveLength(1)
    expect(r.shown).toContain('your bot has to be connected again. Its token is still in the copy, in config.json')
    expect(r.shown).not.toContain(TOKEN)
    expect(readFileSync(join(saved(m), 'state.db'), 'utf8')).toBe('broken')
  })

  test('warns as removing it does, and says that paired apps have to pair again', async () => {
    const m = used()
    const store = m.queue([{ prompt: 'Fix the login', status: 'running' }])
    store.db.exec(`CREATE TABLE IF NOT EXISTS remote_devices (id TEXT, revoked_at INTEGER); INSERT INTO remote_devices VALUES ('a', NULL), ('b', 5), ('c', NULL)`)
    store.close()
    const r = await start(m, 'n')
    expect(r.shown).toContain("1 task is at work or waiting for you, and won't finish: #13 Fix the login")
    expect(r.shown).toContain("2 apps paired with this Mac can't reach it any more, until you pair them again (cq pair)")
  })

  test('nothing is cleared while the daemon or its tasks still run', async () => {
    for (const still of ['daemon', 'tasks'] as const) {
      const m = used()
      if (still === 'daemon') m.c.background.stop = () => {}
      else m.c.terminals.close = () => {}
      const r = await start(m, 'y', 'y')
      expect(r).toMatchObject({ setups: [], code: 1 })
      expect(existsSync(join(m.c.state, 'config.json'))).toBe(true)
      expect(existsSync(join(m.c.state, 'backups'))).toBe(false)
    }
  })

  test('a computer without a queue or settings has nothing to clear: it’s just set up', async () => {
    const m = computer()
    const r = await start(m)
    expect(r).toMatchObject({ asked: [], setups: [['bin']] })
    expect(m.did).toEqual([])
  })
})

describe('neither runs', () => {
  const both = { uninstall: uninstallAll, reset: (c: Computer) => reset(c, { setup: async () => expect.unreachable() }) }
  const refused = async (change: (m: ReturnType<typeof computer>) => void, os?: Computer['os']) => {
    let said = ''
    for (const run of Object.values(both)) {
      const m = computer(os)
      m.put('config.json', '{}')
      change(m)
      const r = await atTerminal(['y', 'y'], () => run(m.c))
      expect(r).toMatchObject({ asked: [], code: 1 })
      expect(m.did).toEqual([])
      expect(existsSync(join(m.home, '.afterhours', 'config.json'))).toBe(true)
      said = r.shown
    }
    return said
  }

  test('inside one of its own tasks, which would end with it', async () => {
    expect(await refused(m => void (m.c.inTask = true))).toContain('Run it in a terminal of your own')
  })

  test('with sudo: root doesn’t see your service or your tasks, and would leave them running', async () => {
    expect(await refused(m => void (m.c.throughSudo = true))).toContain('Run this without sudo')
  })

  test.skipIf(!posix)('unless Afterhours is root’s own', () => {
    const sudo = { SUDO_USER: 'sam' }
    // macOS keeps your home folder, and Linux has root's, with nothing of it there.
    expect(throughSudo(root, sudo, 0)).toBe(process.getuid!() !== 0)
    expect(throughSudo(join(root, 'nothing-here'), sudo, 0)).toBe(true)
    // `sudo -i` on a server where root set it up, root itself, and `sudo -u` for another account.
    expect(throughSudo('/', sudo, 0)).toBe(false)
    expect(throughSudo(root, {}, 0)).toBe(false)
    expect(throughSudo(root, sudo, 501)).toBe(false)
  })

  test('in the Docker container that it’s all of', async () => {
    expect(await refused(m => void (m.c.daemon = async () => ({ pid: 1, home: m.c.state })), 'linux')).toContain('docker rm -f afterhours && docker volume rm afterhours')
  })

  test('from a copy with a CQ_HOME of its own, while another is the one that’s installed', async () => {
    const said = await refused(m => {
      m.c.background.state = () => join(m.home, '.afterhours')
      m.c.state = join(m.home, 'dev')
      m.c.chose = true
    })
    expect(said).toContain('is another Afterhours: its queue and settings are in ~/.afterhours')
    expect(said).toContain('Set CQ_HOME')
  })
})

describe.skipIf(!posix)('what still runs is ended for real', () => {
  const alive = (pid: number) => systemProcs.alive(pid)

  test('a daemon in a terminal, and what the tasks started, but not another one’s daemon', async () => {
    const [daemon, task, other] = [
      Bun.spawn(['sleep', '60'], { stdout: 'ignore' }),
      // A task with a dev server it left running.
      Bun.spawn(['sh', '-c', 'sleep 60 & echo $!; wait'], { stdout: 'pipe' }),
      Bun.spawn(['sleep', '60'], { stdout: 'ignore' }),
    ]
    const server = Number(new TextDecoder().decode((await task.stdout.getReader().read()).value))
    try {
      const m = computer('linux')
      m.on.service = false
      m.c.daemon = async () => (alive(daemon.pid) && daemon.exitCode === null && daemon.signalCode === null ? { pid: daemon.pid, home: m.c.state } : null)
      m.on.tasks = true
      m.c.terminals.pids = async () => (m.on.tasks ? [task.pid] : null)
      const r = await uninstall(m, 'y')
      expect(r.shown).toContain('✔ Afterhours, running in a terminal')
      await Promise.all([daemon.exited, task.exited])
      expect(alive(server)).toBe(false)
      expect(existsSync(m.c.state)).toBe(false)

      const elsewhere = computer('linux')
      elsewhere.on.service = false
      elsewhere.c.daemon = async () => ({ pid: other.pid, home: '/somewhere/else' })
      expect((await uninstall(elsewhere, 'y')).shown).not.toContain('running in a terminal')
      expect(alive(other.pid)).toBe(true)
    } finally {
      for (const p of [daemon, task, other]) p.kill('SIGKILL')
    }
  }, 20_000)

  test.skipIf(!Bun.which('tmux'))('a window whose task has ended isn’t one of them: its pid may be something else’s by now', async () => {
    const socket = `cq-remove-${process.pid}`
    const tmux = (...args: string[]) => Bun.spawnSync(['tmux', '-L', socket, '-f', '/dev/null', ...args]).stdout.toString().trim()
    try {
      expect(await tmuxServer(socket).pids()).toBeNull()
      tmux('new-session', '-d', '-s', 'afterhours', 'sleep 60')
      tmux('set-option', '-g', 'remain-on-exit', 'on')
      tmux('new-window', '-d', 'true')
      for (let i = 0; i < 50 && !tmux('list-panes', '-a', '-F', '#{pane_dead}').includes('1'); i++) await Bun.sleep(100)
      expect(tmux('list-panes', '-a', '-F', '#{pane_dead}').split('\n').sort()).toEqual(['0', '1'])
      expect(await tmuxServer(socket).pids()).toEqual([Number(tmux('list-panes', '-t', '0', '-F', '#{pane_pid}'))])
      const at = tmux('display-message', '-p', '#{socket_path}')
      expect(at).toEndWith(`/${socket}`)
      tmuxServer(socket).close()
      expect(await tmuxServer(socket).pids()).toBeNull()
      // tmux itself would leave that.
      expect(existsSync(at)).toBe(false)
    } finally {
      tmux('kill-server')
    }
  }, 20_000)
})

// Windows deletes no program that runs, so cq.exe leaves that to PowerShell: Windows' own, or the one here.
const pwsh = Bun.which('pwsh')
test.skipIf(posix && !pwsh)('a program is deleted once it has ended, and not before', async () => {
  const file = join(root, "it's an (old) cq.exe")
  writeFileSync(file, 'cq')
  const running = Bun.spawn([process.execPath, '-e', 'await Bun.sleep(4000)'])
  if (posix) Bun.spawn([pwsh!, '-NoProfile', '-NonInteractive', '-Command', onceEnded(file, running.pid)], { stdout: 'ignore', stderr: 'ignore' })
  else deleteOnceEnded(file, running.pid)
  await Bun.sleep(3000)
  expect(existsSync(file)).toBe(true)
  await running.exited
  for (let i = 0; i < 150 && existsSync(file); i++) await Bun.sleep(100)
  expect(existsSync(file)).toBe(false)
}, 40_000)

test('the note of what was installed: one thing a line, with who has it, and only yours to read', () => {
  const file = join(root, 'new', 'added')
  expect(readAdded(file)).toBeNull()
  startNote(file)
  expect(readAdded(file)).toEqual(new Map())
  noteAdded('tmux', 'apt-get', file)
  noteAdded('claude', undefined, file)
  // A second time leaves what's there.
  startNote(file)
  expect(readFileSync(file, 'utf8')).toBe('tmux apt-get\nclaude\n')
  expect(readAdded(file)).toEqual(new Map([['tmux', 'apt-get'], ['claude', '']]))
  if (posix) expect([statSync(file).mode & 0o777, statSync(join(root, 'new')).mode & 0o777]).toEqual([0o600, 0o700])
})
