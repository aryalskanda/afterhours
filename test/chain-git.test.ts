// Chain reactions end to end on real git repos: the real queue and the real git, with a pretend
// terminal and Claude's hooks played by the test.
import { afterAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { settleBranch, type BranchGit } from '../src/daemon/branches'
import { Chains } from '../src/daemon/chains'
import type { Notice } from '../src/daemon/notify'
import { Runner, windowName } from '../src/daemon/runner'
import { Store } from '../src/daemon/store'
import { git } from '../src/daemon/system'
import { DEFAULT_CONFIG, type Config } from '../src/shared/config'
import type { Job } from '../src/shared/types'
import { FakeTmux } from './fakes'

const made: string[] = []
afterAll(() => made.forEach(d => rmSync(d, { recursive: true, force: true })))

function sh(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(['git', '-C', cwd, ...args], { stdout: 'pipe', stderr: 'pipe' })
  if (r.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.toString()}`)
  return r.stdout.toString().trim()
}

function repo(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cq-chain-git-')))
  made.push(root)
  sh(root, 'init', '-q', '-b', 'main')
  sh(root, 'config', 'user.email', 'test@example.com')
  sh(root, 'config', 'user.name', 'Test')
  sh(root, 'config', 'core.autocrlf', 'false')
  mkdirSync(join(root, 'web'))
  writeFileSync(join(root, 'web', 'app.js'), 'start\n')
  writeFileSync(join(root, '.gitignore'), 'node_modules\n')
  sh(root, 'add', '-A')
  sh(root, 'commit', '-q', '-m', 'init')
  return root
}

const list = (...titles: string[]) => `IDEAS\n${titles.map((t, i) => `${i + 1}. ${t}\nWhy: ${t} helps\nWhat: Build ${t}`).join('\n')}`

function setup(over: Partial<Config['chain']> = {}, project = repo()) {
  let now = 1_800_000_000_000
  let config: Config = { ...DEFAULT_CONFIG, trustedDirs: [project], parallel: 2, chain: { ...DEFAULT_CONFIG.chain, ...over } }
  const store = new Store(':memory:')
  const tmux = new FakeTmux()
  const notices: Notice[] = []
  const runner = new Runner({
    store,
    tmux,
    notify: n => notices.push(n),
    config: () => config,
    saveConfig: c => void (config = c),
    now: () => now,
    claudePath: '/bin/claude',
    selfCommand: ['/bin/cq'],
    port: 7787,
    home: '/tmp/cqhome',
    jobsDir: '/tmp/cqhome/jobs',
    scripts: { hook: '/h', status: '/s' },
    writeFile: () => {},
    git,
    sessionHolders: () => [],
    killPid: () => {},
    log: () => {},
    sleep: async () => {},
  })
  const chains = new Chains({ store, runner, git, config: () => config, notify: n => notices.push(n), now: () => now, log: () => {} })
  // Pull requests without GitHub: the branch, its title and its text.
  const prs: { branch: string; title: string; body: string }[] = []
  const branchGit: BranchGit = { ...git, pullRequest: async (_dir, branch, title, body) => (prs.push({ branch, title, body }), { ok: true, text: 'Opened', url: `https://github.com/x/y/pull/${prs.length}` }) }
  const pass = async () => {
    await runner.tick()
    await chains.tick()
  }
  const h = {
    project,
    store,
    runner,
    chains,
    notices,
    prs,
    pass,
    later: async (minutes: number) => {
      now += minutes * 60_000
      await pass()
    },
    chain: () => chains.all()[0]!,
    settle: (id: number, action: 'merge' | 'discard' | 'pr', all?: boolean) => settleBranch(store, branchGit, id, action, { chains, all }),
    /** Starts the waiting task as Claude Code does, and does its work. */
    work: async (files: Record<string, string> = {}, id?: number): Promise<Job> => {
      await pass()
      const job = id === undefined ? store.running().find(j => j.id === chains.running()[0]?.job)! : store.getJob(id)!
      await runner.onHook('SessionStart', job.id, { session_id: job.sessionId!, transcript_path: '/tmp/none.jsonl' })
      await runner.onHook('UserPromptSubmit', job.id, { session_id: job.sessionId!, permission_mode: 'auto' })
      await chains.tick()
      for (const [path, text] of Object.entries(files)) writeFileSync(join(job.workDir ?? job.projectDir, path), text)
      return store.getJob(job.id)!
    },
    /** It says it's done, and its window closes. */
    end: async (job: Job, text = 'Done.'): Promise<Job> => {
      await runner.onHook('Stop', job.id, { permission_mode: 'auto', last_assistant_message: text })
      now += 2000
      await runner.tick()
      const w = tmux.windows.get(windowName(job.id))
      if (w) w.dead = true
      await pass()
      return store.getJob(job.id)!
    },
    /** A task of the chain from start to end. */
    task: async (files: Record<string, string> = {}, text?: string): Promise<Job> => h.end(await h.work(files), text),
    begin: async (kind: 'controlled' | 'uncontrolled', ...titles: string[]) => {
      const r = await chains.start({ folder: project, kind, source: 'test' })
      if (!r.ok) throw new Error(r.text)
      await h.task({}, list(...titles))
    },
  }
  return h
}

const subjects = (dir: string, ref = 'HEAD') => sh(dir, 'log', '--format=%s', ref).split('\n')

describe('a chain reaction on a real repo', () => {
  test('every feature is a commit on one branch, each on top of the one before; merging brings them all in', async () => {
    const h = setup()
    await h.begin('controlled', 'Blue', 'Bold')
    await h.chains.answer(1, { round: 1, answer: 'all' })
    const blue = await h.task({ 'web/app.js': 'blue\n' })
    // Your checkout is as you left it.
    expect(readFileSync(join(h.project, 'web/app.js'), 'utf8')).toBe('start\n')
    const building = await h.work()
    expect(building.workDir).toBe(blue.workDir!)
    expect(readFileSync(join(building.workDir!, 'web/app.js'), 'utf8')).toBe('blue\n')
    writeFileSync(join(building.workDir!, 'web/app.js'), 'bold blue\n')
    const bold = await h.end(building)
    expect(h.chain()).toMatchObject({ stage: 'ended', built: 2, open: 2, settle: bold.id, branch: `afterhours/${blue.id}-chain-reaction` })
    expect(subjects(h.project, h.chain().branch!)).toEqual([`Afterhours #${bold.id}: Bold`, `Afterhours #${blue.id}: Blue`, 'init'])
    // Each feature's diff is its own.
    expect(bold.summary).toContain('1 file changed')
    expect(await git.changes(h.project, blue.endTree!, bold.endTree!)).toMatchObject({ files: [{ path: 'web/app.js', added: 1, removed: 1 }] })

    expect(await h.settle(blue.id, 'merge')).toMatchObject({ ok: true })
    expect(readFileSync(join(h.project, 'web/app.js'), 'utf8')).toBe('bold blue\n')
    expect(subjects(h.project)[0]).toBe(`Merge Afterhours #${blue.id}–#${bold.id}: Blue, Bold`)
    expect(existsSync(blue.workDir!)).toBe(false)
    expect(sh(h.project, 'branch', '--list', 'afterhours/*')).toBe('')
    expect(h.chain()).toMatchObject({ open: 0, settle: null })
    expect(h.chain().outcome).toContain('Merged')
  })

  test('merged while the next one is being built: only what’s finished goes in, and it carries on from your checkout', async () => {
    const h = setup()
    await h.begin('controlled', 'A', 'B', 'C')
    await h.chains.answer(1, { round: 1, answer: 'all' })
    const a = await h.task({ 'a.txt': 'a\n' })
    const b = await h.work({ 'b.txt': 'half\n' })
    expect(await h.settle(a.id, 'merge')).toMatchObject({ ok: true })
    expect(existsSync(join(h.project, 'a.txt'))).toBe(true)
    expect(existsSync(join(h.project, 'b.txt'))).toBe(false)
    expect(existsSync(b.workDir!)).toBe(true)
    // You commit something yourself meanwhile.
    writeFileSync(join(h.project, 'mine.txt'), 'mine\n')
    sh(h.project, 'add', '-A')
    sh(h.project, 'commit', '-q', '-m', 'Mine')
    writeFileSync(join(b.workDir!, 'b.txt'), 'whole\n')
    await h.end(b)
    const c = await h.work({ 'c.txt': 'c\n' })
    // B isn't merged, so its branch keeps going from where it is.
    expect(existsSync(join(c.workDir!, 'mine.txt'))).toBe(false)
    await h.end(c)
    expect(h.chain()).toMatchObject({ stage: 'ended', built: 3, open: 2 })
    expect(await h.settle(c.id, 'merge')).toMatchObject({ ok: true })
    expect(['a.txt', 'b.txt', 'c.txt', 'mine.txt'].map(f => existsSync(join(h.project, f)))).toEqual([true, true, true, true])
    expect(readFileSync(join(h.project, 'b.txt'), 'utf8')).toBe('whole\n')
  })

  test('merged between two features: the next one starts from everything in your checkout', async () => {
    const h = setup()
    await h.begin('uncontrolled', 'A', 'B')
    await h.later(10)
    const a = await h.task({ 'a.txt': 'a\n' })
    expect(h.chain()).toMatchObject({ stage: 'asking', ask: { kind: 'next', n: 2 } })
    expect(await h.settle(a.id, 'merge')).toMatchObject({ ok: true })
    writeFileSync(join(h.project, 'mine.txt'), 'mine\n')
    sh(h.project, 'add', '-A')
    sh(h.project, 'commit', '-q', '-m', 'Mine')
    await h.chains.answer(1, { round: 1, answer: 'go', n: 2 })
    const b = await h.work()
    expect(b.workDir).toBe(a.workDir!)
    expect(existsSync(join(b.workDir!, 'mine.txt'))).toBe(true)
    expect(existsSync(join(b.workDir!, 'a.txt'))).toBe(true)
  })

  test('a pull request while it runs: it lists the finished ones, and what follows goes on a branch of its own', async () => {
    const h = setup()
    await h.begin('controlled', 'A', 'B', 'C')
    await h.chains.answer(1, { round: 1, answer: 'all' })
    const a = await h.task({ 'a.txt': 'a\n' })
    const b = await h.task({ 'b.txt': 'b\n' })
    const c = await h.work({ 'c.txt': 'half\n' })
    expect(await h.settle(b.id, 'pr')).toMatchObject({ ok: true })
    expect(h.prs).toEqual([{ branch: a.branch!, title: 'A, B', body: expect.stringContaining(`one commit each:\n- #${a.id}: A. A helps\n- #${b.id}: B. B helps\n`) }])
    // What Claude was told names folders on this computer: none of that leaves it.
    expect(h.prs[0]!.body).not.toContain(h.project)
    // C had started: its half-done work stays out of the pull request, and goes on on the next branch.
    expect(h.store.getJob(c.id)!.branch).toBe(`${a.branch}-part-2`)
    expect(readFileSync(join(c.workDir!, 'c.txt'), 'utf8')).toBe('half\n')
    await h.end(c)
    expect(subjects(h.project, a.branch!)[0]).toBe(`Afterhours #${b.id}: B`)
    expect(subjects(h.project, `${a.branch}-part-2`)[0]).toBe(`Afterhours #${c.id}: C`)
    expect(h.chain()).toMatchObject({ stage: 'ended', open: 1, settle: c.id })
    expect(await h.settle(c.id, 'pr')).toMatchObject({ ok: true })
    // Alone in it, a feature says what it is and why, not what Claude was told.
    expect(h.prs[1]).toMatchObject({ branch: `${a.branch}-part-2`, title: 'C' })
    expect(h.prs[1]!.body).toStartWith('C. C helps\n\n')
    expect(h.prs[1]!.body).not.toContain('one of several features')
  })

  test('stopped now: the finished feature stays, the half-done one goes, and your own checkout is never touched', async () => {
    const h = setup()
    writeFileSync(join(h.project, 'web/app.js'), 'my own edit\n')
    writeFileSync(join(h.project, 'draft.txt'), 'untracked\n')
    await h.begin('controlled', 'A', 'B')
    await h.chains.answer(1, { round: 1, answer: 'all' })
    const a = await h.task({ 'a.txt': 'a\n' })
    const b = await h.work({ 'b.txt': 'half\n', 'web/app.js': 'half\n' })
    mkdirSync(join(b.workDir!, 'node_modules'))
    writeFileSync(join(b.workDir!, 'node_modules', 'x.js'), 'installed\n')
    expect(await h.chains.stop(1, { now: true })).toMatchObject({ ok: true, text: `Stopped. 1 feature on ${a.branch}.` })
    expect(sh(a.workDir!, 'status', '--porcelain')).toBe('')
    expect(existsSync(join(a.workDir!, 'b.txt'))).toBe(false)
    // What was installed stays: git ignores it, and the next one needs it.
    expect(existsSync(join(a.workDir!, 'node_modules', 'x.js'))).toBe(true)
    // What it had done is still there to see, with its task.
    const killed = h.store.getJob(b.id)!
    expect(await git.changes(h.project, killed.startTree!, killed.endTree!)).toMatchObject({ files: [{ path: 'b.txt' }, { path: 'web/app.js' }] })
    expect(readFileSync(join(h.project, 'web/app.js'), 'utf8')).toBe('my own edit\n')
    expect(existsSync(join(h.project, 'draft.txt'))).toBe(true)
  })

  test('a feature that fails leaves nothing behind for the next one', async () => {
    const h = setup()
    await h.begin('controlled', 'A', 'B')
    await h.chains.answer(1, { round: 1, answer: 'all' })
    const a = await h.work({ 'a.txt': 'broken\n' })
    await h.runner.kill(a.id, { by: 'an app' })
    await h.pass()
    const b = await h.work({ 'b.txt': 'b\n' })
    expect(b.workDir).toBe(a.workDir!)
    expect(existsSync(join(b.workDir!, 'a.txt'))).toBe(false)
    await h.end(b)
    expect(h.chain()).toMatchObject({ built: 1, skipped: 1, open: 1 })
    expect(sh(h.project, 'show', '--name-only', '--format=', h.chain().branch!)).toBe('b.txt')
  })

  test('nothing built: no empty branch or worktree is left', async () => {
    const h = setup({ scout: 'auto' })
    const r = await h.chains.start({ folder: h.project, kind: 'controlled', source: 'test' })
    expect(r.ok).toBe(true)
    const scout = await h.work({ 'left-behind.log': 'x\n' })
    expect(scout.workDir).toContain(join('.claude', 'worktrees'))
    expect(scout.branch).toBeNull()
    await h.end(scout, list('A'))
    expect(existsSync(join(scout.workDir!, 'left-behind.log'))).toBe(false)
    await h.chains.stop(1, { now: true })
    expect(existsSync(scout.workDir!)).toBe(false)
    expect(sh(h.project, 'branch', '--list', 'afterhours/*')).toBe('')
  })

  test('your own task in the same project builds on the chain’s branch, and merging it takes both', async () => {
    const h = setup()
    await h.begin('uncontrolled', 'A', 'B')
    await h.later(10)
    const a = await h.task({ 'a.txt': 'a\n' })
    const own = h.runner.enqueue({ projectDir: h.project, prompt: 'My own thing', plan: false, review: false, execMode: 'auto', model: 'opus', effort: 'low', sessionPolicy: 'new', isolate: true, source: 'test' })
    const mine = await h.work({ 'own.txt': 'x\n' }, own.id)
    expect(mine.stackedOn).toBe(a.id)
    expect(existsSync(join(mine.workDir!, 'a.txt'))).toBe(true)
    await h.end(mine)
    // The next feature is built beside it, on the chain's own branch.
    await h.chains.answer(1, { round: 1, answer: 'go', n: 2 })
    const b = await h.work({ 'b.txt': 'half\n' })
    expect(await h.settle(own.id, 'merge')).toMatchObject({ ok: true })
    expect(['a.txt', 'own.txt', 'b.txt'].map(f => existsSync(join(h.project, f)))).toEqual([true, true, false])
    // The chain still works in its worktree: that one stays.
    expect(existsSync(b.workDir!)).toBe(true)
    await h.end(b)
    expect(await h.settle(b.id, 'merge')).toMatchObject({ ok: true })
    expect(existsSync(join(h.project, 'b.txt'))).toBe(true)
  })

  test('throwing it away: all of its features or none, and never while it builds', async () => {
    const h = setup()
    await h.begin('controlled', 'A', 'B', 'C')
    await h.chains.answer(1, { round: 1, answer: 'all' })
    const a = await h.task({ 'a.txt': 'a\n' })
    const b = await h.task({ 'b.txt': 'b\n' })
    await h.work({ 'c.txt': 'half\n' })
    expect(await h.settle(b.id, 'discard', true)).toMatchObject({ ok: false, text: 'A chain reaction still builds on this branch: stop it first.' })
    await h.chains.stop(1, { now: true })
    expect(await h.settle(a.id, 'discard')).toMatchObject({ ok: false, code: 'invalid', text: expect.stringContaining('thrown away together') })
    expect(await h.settle(a.id, 'discard', true)).toEqual({ ok: true, text: `Threw away ${a.branch}, with the work of 2 tasks.` })
    expect([a, b].map(j => h.store.getJob(j.id)!.branchNote)).toEqual(['Discarded', 'Discarded'])
    expect(existsSync(a.workDir!)).toBe(false)
    expect(subjects(h.project)).toEqual(['init'])
  })

  test('a project inside a repo works in the same folder of the worktree; “continue” still picks up your own chat', async () => {
    const root = repo()
    const h = setup({}, join(root, 'web'))
    h.store.setThread(join(root, 'web'), 'my-own-chat', 1, null)
    await h.begin('controlled', 'A')
    await h.chains.answer(1, { round: 1, answer: 'all' })
    const a = await h.task({ 'app.js': 'a\n' })
    expect(a.workDir!.replaceAll('\\', '/')).toEndWith(`.claude/worktrees/afterhours-${a.id}/web`)
    expect(h.store.getThread(join(root, 'web'))!.sessionId).toBe('my-own-chat')
    expect(await h.settle(a.id, 'merge')).toMatchObject({ ok: true })
    expect(readFileSync(join(root, 'web', 'app.js'), 'utf8')).toBe('a\n')
  })
})

describe('only ever in a worktree made for a task', () => {
  test('changes in your checkout, or in a worktree of yours, are never dropped', async () => {
    const root = repo()
    writeFileSync(join(root, 'web/app.js'), 'mine\n')
    expect(await git.dropChanges(root)).toBe(false)
    expect(await git.dropChanges(join(root, 'web'))).toBe(false)
    expect(readFileSync(join(root, 'web/app.js'), 'utf8')).toBe('mine\n')
    const yours = `${root}-yours`
    made.push(yours)
    sh(root, 'worktree', 'add', '-q', '-b', 'yours', yours)
    writeFileSync(join(yours, 'web/app.js'), 'mine too\n')
    expect(await git.dropChanges(yours)).toBe(false)
    expect(await git.branchOff(yours, 'other')).toBe(false)
    expect(await git.removeEmpty(root, 'yours', yours)).toBe(false)
    expect(readFileSync(join(yours, 'web/app.js'), 'utf8')).toBe('mine too\n')
    // A folder of that name that isn't a worktree is only a folder.
    const odd = join(root, '.claude', 'worktrees', 'afterhours-9')
    mkdirSync(odd, { recursive: true })
    writeFileSync(join(odd, 'x.txt'), 'x\n')
    expect(await git.dropChanges(odd)).toBe(false)
    expect(existsSync(join(odd, 'x.txt'))).toBe(true)
    expect(await git.dropChanges(join(root, 'gone'))).toBe(false)
  })

  test('a branch with work of its own is never removed as empty', async () => {
    const root = repo()
    const wt = (await git.worktree(root, 1, 'chain reaction'))!
    writeFileSync(join(wt.dir, 'a.txt'), 'a\n')
    await git.commitAll(wt.dir, 'A')
    expect(await git.removeEmpty(root, wt.branch, wt.dir)).toBe(false)
    sh(root, 'merge', '-q', wt.branch)
    expect(await git.removeEmpty(root, wt.branch, wt.dir)).toBe(true)
    expect(existsSync(wt.dir)).toBe(false)
  })

  test('catching up: only when your checkout has all of its commits, and nothing is uncommitted there', async () => {
    const root = repo()
    const wt = (await git.worktree(root, 1, 'chain reaction'))!
    expect(await git.catchUp(root, wt.dir)).toBe(false)
    writeFileSync(join(root, 'new.txt'), 'x\n')
    sh(root, 'add', '-A')
    sh(root, 'commit', '-q', '-m', 'New')
    writeFileSync(join(wt.dir, 'half.txt'), 'x\n')
    expect(await git.catchUp(root, wt.dir)).toBe(false)
    rmSync(join(wt.dir, 'half.txt'))
    expect(await git.catchUp(root, wt.dir)).toBe(true)
    expect(existsSync(join(wt.dir, 'new.txt'))).toBe(true)
    writeFileSync(join(wt.dir, 'own.txt'), 'x\n')
    await git.commitAll(wt.dir, 'Own')
    writeFileSync(join(root, 'newer.txt'), 'x\n')
    sh(root, 'add', '-A')
    sh(root, 'commit', '-q', '-m', 'Newer')
    expect(await git.catchUp(root, wt.dir)).toBe(false)
  })
})
