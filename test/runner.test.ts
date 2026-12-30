import { describe, expect, test } from 'bun:test'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'

/** Where the runner writes a job's session settings (it joins the path, so it has \ on Windows). */
const settingsFile = (id: number) => join('/tmp/cqhome/jobs', `${id}.settings.json`)
import type { Notice } from '../src/daemon/notify'
import { canTakeOver, Runner, SIGNED_OUT, stallLines, windowName, type RunnerDeps, type ToolActivity } from '../src/daemon/runner'
import { Playbooks } from '../src/daemon/playbooks'
import { sessionSettings } from '../src/daemon/launch'
import type { LiveSession } from '../src/daemon/sessions'
import { Store } from '../src/daemon/store'
import { DEFAULT_CONFIG, type Config } from '../src/shared/config'
import type { JobSpec } from '../src/shared/types'
import type { Procs } from '../src/daemon/procs'
import type { LookAtCommands } from '../src/daemon/background'
import { FakeTmux, type FakeWindow } from './fakes'
import { ADD_DIR_SCREEN, CHROME_SCREEN, CONTINUE_SCREEN, NUMBERED_SCREEN, PLAN_SCREEN, THEME_SCREEN, TRUST_REPO_SCREEN, TRUST_REPO_SCREEN_YES, TRUST_SCREEN, TRUST_SCREEN_YES } from './fixtures'

function setup(timeouts: Partial<Config['timeouts']> = {}, opts: { gitRepo?: boolean; procs?: Procs; commands?: LookAtCommands; slowSnapshot?: Promise<void>; saved?: (sessionId: string) => boolean; resuming?: (sessionId: string) => void; signIn?: RunnerDeps['signIn'] } = {}) {
  let now = Date.UTC(2026, 9, 14, 14, 0)
  const project = mkdtempSync(join(tmpdir(), 'cq-run-'))
  const gitCalls: string[] = []
  const logs: string[] = []
  let config: Config = {
    ...DEFAULT_CONFIG,
    aliases: { proj: project },
    trustedDirs: [],
    timeouts: { ...DEFAULT_CONFIG.timeouts, ...timeouts },
  }
  const store = new Store(':memory:')
  const tmux = new FakeTmux()
  const notices: Notice[] = []
  const files = new Map<string, string>()
  let holders: LiveSession[] = []
  const killed: number[] = []
  const reopened: string[] = []
  const activity: ToolActivity[] = []
  /** Windows that ignore being asked to close. */
  let stubborn = false
  /** The folders apps may use, besides the task's own. */
  const allowed: string[] = []
  const runner = new Runner({
    store,
    tmux,
    notify: n => notices.push(n),
    config: () => config,
    saveConfig: c => {
      config = c
    },
    now: () => now,
    // Resolved as the runner resolves the paths it checks: from the task's folder (on Windows, onto its drive).
    allowedDir: dir => allowed.map(a => resolve(project, a)).some(a => dir === a || dir.startsWith(a + sep)),
    claudePath: '/bin/claude',
    selfCommand: ['/bin/cq'],
    port: 7787,
    home: '/tmp/cqhome',
    jobsDir: '/tmp/cqhome/jobs',
    scripts: { hook: '/tmp/cqhome/bin/cq-hook', status: '/tmp/cqhome/bin/cq-statusline' },
    writeFile: (p, t) => files.set(p, t),
    sessionHolders: id => holders.filter(h => h.sessionId === id),
    git: {
      head: async () => 'abc123',
      diffStat: async () => '1 file changed, 1 insertion(+)',
      worktree: async (_dir, id, _prompt, base) => {
        gitCalls.push(base ? `worktree #${id} on ${base}` : `worktree #${id}`)
        if (!opts.gitRepo) return null
        const dir = join(project, '.claude', 'worktrees', `afterhours-${id}`)
        mkdirSync(dir, { recursive: true })
        return { dir, branch: `afterhours/${id}-task`, base: 'abc123' }
      },
      commitAll: async (dir, message) => {
        gitCalls.push(`commit ${dir} ${message}`)
        return true
      },
      snapshot: async dir => {
        if (opts.slowSnapshot) await opts.slowSnapshot
        gitCalls.push(`snapshot ${dir}`)
        return opts.gitRepo ? `tree-${gitCalls.filter(c => c.startsWith('snapshot')).length}` : null
      },
    },
    killPid: pid => {
      killed.push(pid)
      if (!stubborn) holders = holders.filter(h => h.pid !== pid)
    },
    log: line => logs.push(line),
    sleep: async () => {},
    reopenInVsCode: sid => reopened.push(sid),
    activity: a => activity.push(a),
    uploadsDir: '/tmp/cqhome/uploads',
    procs: opts.procs,
    commands: opts.commands ?? (async () => null),
    ...(opts.signIn ? { signIn: opts.signIn } : {}),
    ...(opts.saved ? { conversationExists: opts.saved } : {}),
    ...(opts.resuming ? { resuming: opts.resuming } : {}),
  })
  const spec = (over: Partial<JobSpec> = {}): JobSpec => ({
    projectDir: project,
    prompt: 'Create hello.txt',
    plan: true,
    review: false,
    execMode: 'auto',
    model: 'haiku',
    effort: 'low',
    sessionPolicy: 'continue',
    source: 'cli',
    ...over,
  })
  return {
    runner,
    store,
    tmux,
    notices,
    files,
    project,
    gitCalls,
    logs,
    spec,
    config: () => config,
    setConfig: (patch: Partial<Config>) => {
      config = { ...config, ...patch }
    },
    advance: (ms: number) => {
      now += ms
    },
    now: () => now,
    setHolders: (h: LiveSession[]) => {
      holders = h
    },
    killed,
    reopened,
    activity,
    allowed,
    setStubborn: (v: boolean) => {
      stubborn = v
    },
  }
}

type Harness = ReturnType<typeof setup>

/** Queues a job, launches it, and plays the hooks Claude Code fires when it starts. */
async function startJob(h: Harness, over: Partial<JobSpec> = {}) {
  const job = h.runner.enqueue(h.spec(over))
  await h.runner.tick()
  const sid = h.store.getJob(job.id)!.sessionId!
  await h.runner.onHook('SessionStart', job.id, { session_id: sid, transcript_path: '/tmp/t.jsonl' })
  await h.runner.onHook('UserPromptSubmit', job.id, { session_id: sid, permission_mode: over.plan === false ? 'auto' : 'plan' })
  return { id: job.id, sid, window: h.tmux.windows.get(windowName(job.id))! }
}

/** Plays a normal end of turn through to the window closing. */
async function finishTurn(h: Harness, j: Awaited<ReturnType<typeof startJob>>) {
  await h.runner.onHook('Stop', j.id, { permission_mode: 'auto', last_assistant_message: 'All done.' })
  h.advance(2000)
  await h.runner.tick()
  j.window.dead = true
  await h.runner.tick()
}

function lastNotice<T extends Notice['type']>(h: Harness, type: T): Extract<Notice, { type: T }> {
  const n = [...h.notices].reverse().find(x => x.type === type)
  if (!n) throw new Error(`no ${type} notice in ${h.notices.map(x => x.type).join(', ')}`)
  return n as Extract<Notice, { type: T }>
}

describe('Claude is signed out', () => {
  /** A stand-in for what the daemon knows of the sign-in. */
  const signIn = () => ({ out: false, told: [] as number[], worked: [] as number[], refused(job: number) { this.out = true; this.told.push(job) }, works(since: number) { this.worked.push(since) } })
  const turnedDown = (h: Harness, id: number) => h.runner.onHook('StopFailure', id, { error: 'authentication_failed', last_assistant_message: 'Login expired · Please run /login' })

  test('the task waits, nothing new starts, and no message comes for each of them', async () => {
    const s = signIn()
    const h = setup({}, { signIn: s })
    const j = await startJob(h)
    const next = h.runner.enqueue(h.spec({ prompt: 'Another', sessionPolicy: 'new' }))
    await turnedDown(h, j.id)
    expect(h.store.getJob(j.id)).toMatchObject({ status: 'held', holdReason: SIGNED_OUT })
    expect(s.told).toEqual([j.id])
    expect(h.notices.map(n => n.type)).not.toContain('held')
    h.runner.kill(j.id, { by: 'test' })
    await h.runner.tick()
    await h.runner.tick()
    expect(h.store.getJob(next.id)!.status).toBe('queued')
  })

  test('after the sign-in it goes on in the same conversation, and the queue does too', async () => {
    const s = signIn()
    const h = setup({}, { signIn: s })
    const j = await startJob(h)
    await turnedDown(h, j.id)
    s.out = false
    expect(await h.runner.signedIn()).toEqual([j.id])
    expect(h.store.getJob(j.id)).toMatchObject({ status: 'running', holdReason: null })
    const argv = h.runner.launchSpec(j.id)!.argv
    expect(argv.slice(1, 3)).toEqual(['--resume', j.sid])
    expect(argv.at(-1)).toBe('continue')
  })

  test('one paused for it by an earlier version goes on too; one you stopped stays stopped', async () => {
    const h = setup({}, { signIn: signIn() })
    const j = await startJob(h)
    h.store.updateJob(j.id, { status: 'held', holdReason: 'Claude stopped with "authentication_failed": Login expired · Please run /login' })
    expect(await h.runner.signedIn()).toEqual([j.id])
    h.store.updateJob(j.id, { status: 'held', holdReason: 'stopped by you' })
    expect(await h.runner.signedIn()).toEqual([])
  })

  test('an answer from Claude says it’s signed in after all', async () => {
    const s = signIn()
    const h = setup({}, { signIn: s })
    const j = await startJob(h)
    s.out = true
    await h.runner.onHook('PostToolUse', j.id, { tool_name: 'Read' })
    expect(s.worked).toHaveLength(1)
  })
})

describe('launch', () => {
  test('a new chat gets the name you gave it; without one Claude names it, and one that goes on keeps its own', async () => {
    const h = setup()
    const j = await startJob(h, { name: 'Checkout speed' })
    const argv = h.runner.launchSpec(j.id)!.argv
    expect(argv[argv.indexOf('--name') + 1]).toBe('Checkout speed')
    // What you call it is yours: not in the log.
    expect(h.logs.join('\n')).not.toContain('Checkout speed')
    await finishTurn(h, j)
    const next = h.runner.enqueue(h.spec({ name: 'Another name' }))
    await h.runner.tick()
    expect(h.runner.launchSpec(next.id)!.argv).not.toContain('--name')
  })

  test('the log records how a job started but never its prompt', async () => {
    const h = setup()
    const job = h.runner.enqueue(h.spec({ prompt: 'Rotate the secret staging keys' }))
    await h.runner.tick()
    const line = h.logs.find(l => l.startsWith(`launched #${job.id}:`))!
    expect(line).toContain('--model haiku --effort low --permission-mode plan')
    expect(line).not.toContain('Rotate')
    expect(line).not.toContain('--name')
  })

  test('a plan job starts in plan mode with session-only settings', async () => {
    const h = setup()
    const job = h.runner.enqueue(h.spec())
    await h.runner.tick()
    const w = h.tmux.windows.get(windowName(job.id))!
    expect(w.argv).toEqual(['/bin/cq', 'launch', String(job.id)])
    expect(w.env).toEqual({ CQ_JOB_ID: String(job.id), CQ_PORT: '7787', CQ_HOME: '/tmp/cqhome', CLAUDE_CODE_OAUTH_TOKEN: '' })
    const sid = h.store.getJob(job.id)!.sessionId!
    expect(h.runner.launchSpec(job.id)!.argv).toEqual([
      '/bin/claude',
      '--session-id',
      sid,
      '--model',
      'haiku',
      '--effort',
      'low',
      '--permission-mode',
      'plan',
      '--settings',
      settingsFile(1),
      '--',
      'Create hello.txt',
    ])
    const settings = JSON.parse(h.files.get(settingsFile(1))!)
    expect(settings.autoContinueAtUsageLimit).toBe(true)
    expect(settings.hooks.PermissionRequest[0].hooks[0]).toEqual({ type: 'command', command: "'/tmp/cqhome/bin/cq-hook' PermissionRequest", timeout: 960 })
    expect(settings.hooks.PostToolUse[0].hooks[0].async).toBe(true)
    expect(h.notices.map(n => n.type)).toEqual(['started'])
  })

  test('yolo jobs get bypass available and its warning pre-accepted', async () => {
    const h = setup()
    const job = h.runner.enqueue(h.spec({ plan: false, execMode: 'bypassPermissions' }))
    await h.runner.tick()
    const argv = h.runner.launchSpec(job.id)!.argv
    expect(argv).toContain('--allow-dangerously-skip-permissions')
    expect(argv[argv.indexOf('--permission-mode') + 1]).toBe('bypassPermissions')
    expect(JSON.parse(h.files.get(settingsFile(job.id))!).skipDangerousModePermissionPrompt).toBe(true)
  })

  test('nothing starts while paused or before a limit resets', async () => {
    const h = setup()
    h.runner.enqueue(h.spec())
    h.runner.setPaused(true)
    await h.runner.tick()
    expect(h.tmux.windows.size).toBe(0)
    h.runner.setPaused(false)
    h.store.kvSet('limits', { blockedUntil: h.now() + 60_000 })
    await h.runner.tick()
    expect(h.tmux.windows.size).toBe(0)
    h.advance(61_000)
    await h.runner.tick()
    expect(h.tmux.windows.size).toBe(1)
  })
})

describe('plan → execute → next job', () => {
  test('approves the plan dialog, finishes, and the next job continues the conversation', async () => {
    const h = setup()
    const first = await startJob(h)
    const next = h.runner.enqueue(h.spec({ plan: false, prompt: 'Append a line' }))

    const r = await h.runner.onHook('PermissionRequest', first.id, {
      tool_name: 'ExitPlanMode',
      permission_mode: 'plan',
      tool_input: { plan: 'Create hello.txt with hi' },
    })
    expect(r).toEqual({}) // plans are approved with keystrokes, not by the hook
    first.window.screen = PLAN_SCREEN
    await h.runner.tick()
    expect(first.window.input).toEqual(['1'])

    first.window.screen = '⏺ Write(hello.txt)'
    h.advance(5000)
    await h.runner.tick()
    expect(h.store.getJob(first.id)!.planApproved).toBe(true)
    expect(lastNotice(h, 'plan_approved').choice).toBe('Yes, and use auto mode')
    expect(lastNotice(h, 'plan_approved').job.planText).toBe('Create hello.txt with hi')

    expect(await h.runner.onHook('Stop', first.id, { permission_mode: 'auto', last_assistant_message: 'Created hello.txt' })).toEqual({})
    h.advance(2000)
    await h.runner.tick()
    expect(first.window.input.slice(-2)).toEqual(['text:/exit', 'Enter'])
    first.window.dead = true
    await h.runner.tick()
    const done = h.store.getJob(first.id)!
    expect(done.status).toBe('done')
    expect(done.lastMessage).toBe('Created hello.txt')
    expect(lastNotice(h, 'done')).toMatchObject({ diff: '1 file changed, 1 insertion(+)' })
    expect(lastNotice(h, 'done').next?.id).toBe(next.id)

    await h.runner.tick()
    const argv = h.runner.launchSpec(next.id)!.argv
    expect(argv.slice(1, 3)).toEqual(['--resume', first.sid])
    expect(argv[argv.indexOf('--permission-mode') + 1]).toBe('auto')
    expect(argv).not.toContain('--name')
  })

  test('the hook seeing auto mode before the next tick still announces the approval', async () => {
    const h = setup()
    const j = await startJob(h)
    j.window.screen = PLAN_SCREEN
    await h.runner.onHook('PermissionRequest', j.id, { tool_name: 'ExitPlanMode', permission_mode: 'plan', tool_input: { plan: 'p' } })
    await h.runner.tick()
    await h.runner.onHook('PostToolUse', j.id, { permission_mode: 'auto', tool_name: 'Write', tool_input: { file_path: '/x' } })
    expect(h.store.getJob(j.id)!.planApproved).toBe(true)
    expect(lastNotice(h, 'plan_approved').choice).toBe('Yes, and use auto mode')
  })

  test('a mode the dialog lacks is switched to on the next permission prompt', async () => {
    const h = setup()
    const j = await startJob(h, { execMode: 'acceptEdits' })
    j.window.screen = PLAN_SCREEN
    await h.runner.tick()
    expect(j.window.input).toEqual(['2'])
    j.window.screen = ''
    h.advance(5000)
    await h.runner.tick()
    const r = await h.runner.onHook('PermissionRequest', j.id, { tool_name: 'Edit', permission_mode: 'default', tool_input: { file_path: '/x' } })
    expect(r).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: { behavior: 'allow', updatedPermissions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }] },
      },
    })
  })

  test('a plan job that stops without a plan is nudged twice, then held', async () => {
    const h = setup()
    const j = await startJob(h)
    expect(await h.runner.onHook('Stop', j.id, { permission_mode: 'plan' })).toMatchObject({ decision: 'block' })
    expect(await h.runner.onHook('Stop', j.id, { permission_mode: 'plan' })).toMatchObject({ decision: 'block' })
    expect(await h.runner.onHook('Stop', j.id, { permission_mode: 'plan' })).toEqual({})
    expect(h.store.getJob(j.id)!.status).toBe('held')
    expect(lastNotice(h, 'held').reason).toContain('without presenting a plan')
  })

  test('a plan job with nothing to plan says so and ends with its answer: no plan, no review', async () => {
    const h = setup()
    const j = await startJob(h, { review: true, prompt: 'Continue from where you left off.' })
    // It has nothing left to do and says so; it is asked for a plan anyway, and told the way out.
    const nudge = (await h.runner.onHook('Stop', j.id, { permission_mode: 'plan', last_assistant_message: 'Everything you asked for is finished.' })) as { reason: string }
    expect(nudge.reason).toContain('Nothing to plan:')
    expect(await h.runner.onHook('Stop', j.id, { permission_mode: 'plan', last_assistant_message: 'Nothing to plan: the work is already done.' })).toEqual({})
    expect(h.store.getJob(j.id)).toMatchObject({ status: 'running', phase: 'finishing', lastMessage: 'Everything you asked for is finished.' })
    expect(h.notices.some(n => n.type === 'plan_review' || n.type === 'held')).toBe(false)
    h.advance(2000)
    await h.runner.tick()
    j.window.dead = true
    await h.runner.tick()
    expect(h.store.getJob(j.id)!.status).toBe('done')
  })

  test('those words before any nudge are just an answer, and a plan is still asked for', async () => {
    const h = setup()
    const j = await startJob(h)
    expect(await h.runner.onHook('Stop', j.id, { permission_mode: 'plan', last_assistant_message: 'Nothing to plan: really.' })).toMatchObject({ decision: 'block' })
  })

  test('a plan nobody reviews in time is approved as if review were off, and the queue goes on', async () => {
    const h = setup()
    const first = await startJob(h, { review: true, prompt: 'Plan this' })
    const second = h.runner.enqueue(h.spec({ plan: false, prompt: 'Then this' }))
    await h.runner.onHook('PermissionRequest', first.id, { tool_name: 'ExitPlanMode', permission_mode: 'plan', tool_input: { plan: 'The plan' } })
    first.window.screen = PLAN_SCREEN
    await h.runner.tick()
    const review = lastNotice(h, 'plan_review')
    // It waits for you first.
    h.advance(14 * 60_000)
    await h.runner.tick()
    expect(first.window.input).toEqual([])
    expect(h.store.getApproval(review.code)!.status).toBe('pending')

    // Fifteen minutes and no answer: approved in the task's own mode, never paused.
    h.advance(2 * 60_000)
    await h.runner.tick()
    expect(first.window.input).toEqual(['1'])
    expect(h.store.getApproval(review.code)!.status).toBe('allowed')
    first.window.screen = ''
    await h.runner.tick()
    expect(h.store.getJob(first.id)).toMatchObject({ status: 'running', planApproved: true, phase: 'working', planText: 'The plan' })
    expect(lastNotice(h, 'plan_approved').choice).toBe('not reviewed in 15m, so approved automatically')
    expect(h.notices.some(n => n.type === 'held')).toBe(false)

    // The work is done, and the task behind it starts: nothing waited on you.
    await finishTurn(h, first)
    await h.runner.tick()
    expect(h.store.getJob(first.id)!.status).toBe('done')
    expect(h.store.getJob(second.id)!.status).toBe('running')
  })

  test('answering a review in time still decides it: changes go back to Claude, and the clock starts again', async () => {
    const h = setup()
    const j = await startJob(h, { review: true })
    await h.runner.onHook('PermissionRequest', j.id, { tool_name: 'ExitPlanMode', permission_mode: 'plan', tool_input: { plan: 'The plan' } })
    j.window.screen = PLAN_SCREEN
    await h.runner.tick()
    h.advance(10 * 60_000)
    h.runner.answer(lastNotice(h, 'plan_review').code, 'deny', 'Use the other approach')
    await h.runner.tick()
    await h.runner.tick()
    expect(j.window.input.at(-1)).toBe('Enter')
    expect(j.window.input.join(' ')).toContain('Use the other approach')
    expect(h.store.getJob(j.id)!.planApproved).toBe(false)
    // Long after the first review's time: nothing was approved behind your back.
    h.advance(20 * 60_000)
    await h.runner.tick()
    expect(h.store.getJob(j.id)!.planApproved).toBe(false)
  })

  test('an unreviewed plan that another model carries out is handed over to it', async () => {
    const h = setup()
    const j = await startJob(h, { review: true, model: 'opus', workModel: 'sonnet' })
    await h.runner.onHook('PermissionRequest', j.id, { tool_name: 'ExitPlanMode', permission_mode: 'plan', tool_input: { plan: 'The plan' } })
    j.window.screen = PLAN_SCREEN
    await h.runner.tick()
    h.advance(16 * 60_000)
    await h.runner.tick()
    const argv = h.runner.launchSpec(j.id)!.argv
    expect(h.store.getJob(j.id)).toMatchObject({ status: 'running', planApproved: true })
    expect(argv[argv.indexOf('--model') + 1]).toBe('sonnet')
    expect(lastNotice(h, 'plan_approved').choice).toContain('approved automatically')
  })

  test('background work keeps the job open until Claude ends a turn without any', async () => {
    const h = setup()
    const j = await startJob(h, { plan: false })
    await h.runner.onHook('Stop', j.id, { permission_mode: 'auto', background_tasks: [{ type: 'subagent', status: 'running' }] })
    h.advance(15 * 60_000)
    await h.runner.tick()
    expect(j.window.input).toEqual([]) // subagents usually finish: a longer wait than for commands
    await h.runner.onHook('Stop', j.id, { permission_mode: 'auto', background_tasks: [] })
    h.advance(2000)
    await h.runner.tick()
    expect(j.window.input).toEqual(['text:/exit', 'Enter'])
  })

  test('background commands a continued conversation started before the task don’t hold it open', async () => {
    const h = setup({ backgroundSec: 600 })
    const j = await startJob(h, { plan: false })
    const at = (ms: number) => new Date(h.now() + ms).toISOString()
    const transcript = join(h.project, 'transcript.jsonl')
    const lines = [
      // Before the task: a dev server, still running.
      { type: 'assistant', timestamp: at(-3_600_000), message: { id: 'm1', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'bun dev' } }] } },
      { type: 'user', timestamp: at(-3_600_000), message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'Command running in background with ID: bold1' }] } },
      // The task's own turn, which started nothing.
      { type: 'assistant', timestamp: at(1000), message: { id: 'm2', content: [{ type: 'text', text: 'Answered.' }] } },
    ]
    writeFileSync(transcript, lines.map(l => JSON.stringify(l)).join('\n') + '\n')
    await h.runner.onHook('SessionStart', j.id, { session_id: j.sid, transcript_path: transcript })
    await h.runner.onHook('Stop', j.id, { permission_mode: 'auto', background_tasks: [{ id: 'bold1', type: 'shell', status: 'running' }] })
    h.advance(2000)
    await h.runner.tick()
    expect(j.window.input).toEqual(['text:/exit', 'Enter'])
    expect(h.logs.some(l => l.includes('not waiting on 1 background command started before it'))).toBe(true)
  })

  test('background commands the task started itself are waited on', async () => {
    const h = setup({ backgroundSec: 600 })
    const j = await startJob(h, { plan: false })
    const transcript = join(h.project, 'transcript.jsonl')
    const at = new Date(h.now() + 1000).toISOString()
    const lines = [
      { type: 'assistant', timestamp: at, message: { id: 'm1', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'bun test' } }] } },
      { type: 'user', timestamp: at, message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'Command running in background with ID: bnew1' }] } },
    ]
    writeFileSync(transcript, lines.map(l => JSON.stringify(l)).join('\n') + '\n')
    await h.runner.onHook('SessionStart', j.id, { session_id: j.sid, transcript_path: transcript })
    await h.runner.onHook('Stop', j.id, { permission_mode: 'auto', background_tasks: [{ id: 'bnew1', type: 'shell', status: 'running' }] })
    h.advance(2000)
    await h.runner.tick()
    expect(j.window.input).toEqual([])
  })

  test('a background command that never ends (a dev server) is given up on after the wait', async () => {
    const h = setup({ backgroundSec: 600 })
    const j = await startJob(h, { plan: false })
    await h.runner.onHook('Stop', j.id, { permission_mode: 'auto', background_tasks: [{ type: 'shell', status: 'running' }] })
    h.advance(9 * 60_000)
    await h.runner.tick()
    expect(j.window.input).toEqual([])
    h.advance(2 * 60_000)
    await h.runner.tick() // wait over: start finishing
    h.advance(2000)
    await h.runner.tick()
    expect(j.window.input).toEqual(['text:/exit', 'Enter'])
  })
})

/** A transcript file for the task, as Claude Code writes it. */
async function transcriptOf(h: Harness, j: { id: number; sid: string }) {
  const path = join(h.project, `transcript-${j.id}.jsonl`)
  const add = (...lines: Record<string, unknown>[]) =>
    appendFileSync(path, lines.map(l => `${JSON.stringify({ timestamp: new Date(h.now()).toISOString(), ...l })}\n`).join(''))
  add({ type: 'assistant', message: { id: 'm0', content: [{ type: 'text', text: 'On it.' }] } })
  await h.runner.onHook('SessionStart', j.id, { session_id: j.sid, transcript_path: path })
  return {
    path,
    note: (usageLimitNote: 'wrap_up' | 'release') => add({ type: 'user', isMeta: true, usageLimitNote, message: { role: 'user', content: '[Usage limit…]' } }),
    command: (id: string) =>
      add(
        { type: 'assistant', message: { id: `m${id}`, content: [{ type: 'tool_use', id: `t${id}`, name: 'Bash', input: { command: 'run it' } }] } },
        { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: `t${id}`, content: `Command running in background with ID: ${id}. Output is being written to: /tmp/tasks/${id}.output. You will be notified` }] } },
      ),
  }
}

/** Lets time pass as the daemon does: a look every 15 s. */
async function pass(h: Harness, ms: number) {
  for (let t = 0; t < ms; t += 15_000) {
    h.advance(15_000)
    await h.runner.tick()
  }
}

describe('a turn cut short by a usage limit, without an error', () => {
  const full = (h: Harness, id: number, reset: number) => h.runner.onStatusline(id, { rate_limits: { five_hour: { used_percentage: 99, resets_at: reset / 1000 }, seven_day: { used_percentage: 57, resets_at: (reset + 86_400_000) / 1000 } } })
  const server = [{ id: 'bsrv1', type: 'shell', status: 'running', description: 'the preset server' }]

  test('tasks #35 and #40: the task goes on after the reset, and the next one starts only once it is done', async () => {
    const h = setup()
    const j = await startJob(h, { plan: false })
    const next = h.runner.enqueue(h.spec({ plan: false, prompt: 'The roadmap' }))
    const t = await transcriptOf(h, j)
    const reset = h.now() + 20 * 60_000
    full(h, j.id, reset)
    t.command('bsrv1')
    t.note('wrap_up')
    await h.runner.onHook('Stop', j.id, { permission_mode: 'auto', last_assistant_message: 'Your usage limit was reached, so I stopped partway.', background_tasks: server })
    expect(h.store.getJob(j.id)).toMatchObject({ status: 'running', phase: 'limited', waitingSince: null })
    expect(lastNotice(h, 'limit')).toMatchObject({ at: reset, window: 'five_hour' })

    await pass(h, 20 * 60_000)
    expect(j.window.input).toEqual([]) // not ended
    expect(h.store.getJob(next.id)!.status).toBe('queued')

    // Claude Code goes on by itself. It says the limit is over, and finishes the work.
    await h.runner.onHook('Notification', j.id, { notification_type: 'quota_auto_resume_fired' })
    await h.runner.onHook('UserPromptSubmit', j.id, { permission_mode: 'auto' })
    t.note('release')
    expect(h.store.getJob(j.id)!.phase).toBe('working')
    await h.runner.tick()
    expect(h.store.getJob(next.id)!.status).toBe('queued')
    await h.runner.onHook('Stop', j.id, { permission_mode: 'auto', last_assistant_message: 'All done.', background_tasks: [] })
    expect(h.store.getJob(j.id)!.phase).toBe('finishing')
  })

  test('typed continue when Claude Code doesn’t go on; the old note doesn’t stop it a second time', async () => {
    const h = setup()
    const j = await startJob(h, { plan: false })
    const t = await transcriptOf(h, j)
    full(h, j.id, h.now() + 20 * 60_000)
    t.note('wrap_up')
    await h.runner.onHook('Stop', j.id, { permission_mode: 'auto' })
    await pass(h, 24 * 60_000)
    expect(j.window.input).toEqual(['Escape', 'text:continue', 'Enter'])
    await h.runner.onHook('UserPromptSubmit', j.id, { permission_mode: 'auto' })
    await h.runner.onHook('Stop', j.id, { permission_mode: 'auto' })
    expect(h.store.getJob(j.id)!.phase).toBe('finishing')
  })

  test('while planning it waits too, rather than being told to finish the plan', async () => {
    const h = setup()
    const j = await startJob(h)
    const t = await transcriptOf(h, j)
    t.note('wrap_up')
    expect(await h.runner.onHook('Stop', j.id, { permission_mode: 'plan' })).toEqual({})
    expect(h.store.getJob(j.id)).toMatchObject({ phase: 'limited', nudges: 0 })
  })

  test('a note from before the task, or one that’s over, doesn’t count', async () => {
    for (const when of ['before', 'over'] as const) {
      const h = setup()
      const j = await startJob(h, { plan: false })
      const t = await transcriptOf(h, j)
      if (when === 'before') h.advance(-3_600_000)
      t.note('wrap_up')
      if (when === 'before') h.advance(3_600_000)
      else t.note('release')
      await h.runner.onHook('Stop', j.id, { permission_mode: 'auto' })
      expect(h.store.getJob(j.id)!.phase).toBe('finishing')
    }
  })
})

describe('what background commands are doing', () => {
  const task = [{ id: 'bcmd1', type: 'shell', status: 'running', description: 'the command' }]
  async function waiting(look: LookAtCommands) {
    const h = setup({ backgroundSec: 600 }, { commands: look })
    const j = await startJob(h, { plan: false })
    const t = await transcriptOf(h, j)
    t.command('bcmd1')
    await h.runner.onHook('Stop', j.id, { permission_mode: 'auto', background_tasks: task })
    return { h, j, t }
  }

  test('an idle server is waited on for 2 minutes, not 10', async () => {
    const seen: string[][] = []
    const { h, j } = await waiting(async files => (seen.push(files), [{ listening: true, printed: 40, cpu: 1 }]))
    await pass(h, 105_000)
    expect(j.window.input).toEqual([])
    await pass(h, 60_000)
    expect(j.window.input).toEqual(['text:/exit', 'Enter'])
    expect(seen[0]).toEqual(['/tmp/tasks/bcmd1.output'])
  })

  test('tests that run a server of their own aren’t taken for an idle one', async () => {
    let cpu = 0
    const { h, j } = await waiting(async () => [{ listening: true, printed: 0, cpu: (cpu += 10) }])
    await pass(h, 9 * 60_000)
    expect(j.window.input).toEqual([])
    await pass(h, 2 * 60_000)
    expect(j.window.input).toEqual(['text:/exit', 'Enter'])
  })

  test('a build still at work after 10 minutes gets up to 30', async () => {
    let printed = 0
    const { h, j } = await waiting(async () => [{ listening: false, printed: (printed += 100), cpu: 0 }])
    const since = h.now()
    await pass(h, 25 * 60_000)
    expect(j.window.input).toEqual([])
    expect(h.store.getJob(j.id)!.waitingUntil).toBe(since + 30 * 60_000)
    await pass(h, 6 * 60_000)
    expect(j.window.input).toEqual(['text:/exit', 'Enter'])
  })

  test('a quiet command that isn’t a server, or one that can’t be looked at, gets 10 minutes as before', async () => {
    for (const look of [async () => [{ listening: false, printed: 0, cpu: 0 }], async () => null]) {
      const { h, j } = await waiting(look)
      await pass(h, 9 * 60_000)
      expect(j.window.input).toEqual([])
      await pass(h, 2 * 60_000)
      expect(j.window.input).toEqual(['text:/exit', 'Enter'])
    }
  })

  test('the wait never ends a task whose Claude is at work again, and a new command gets a whole wait', async () => {
    const { h, j, t } = await waiting(async () => null)
    await pass(h, 9 * 60_000)
    await h.runner.onHook('UserPromptSubmit', j.id, { permission_mode: 'auto' })
    await pass(h, 5 * 60_000)
    expect(j.window.input).toEqual([])
    t.command('bcmd2')
    await h.runner.onHook('Stop', j.id, { permission_mode: 'auto', background_tasks: [{ id: 'bcmd2', type: 'shell', status: 'running' }] })
    expect(h.store.getJob(j.id)!.waitingUntil).toBe(h.now() + 600_000)
    await pass(h, 9 * 60_000)
    expect(j.window.input).toEqual([])
  })

  test('a restart of the engine keeps the wait', async () => {
    const { h, j } = await waiting(async () => null)
    ;(h.runner as unknown as { runtimes: Map<number, unknown> }).runtimes.clear()
    await pass(h, 9 * 60_000)
    expect(j.window.input).toEqual([])
    await pass(h, 2 * 60_000)
    expect(j.window.input).toEqual(['text:/exit', 'Enter'])
  })
})

describe('answered, but waiting on background commands', () => {
  test('the task says what it waits for and until when; Finish now ends it as done; new work clears it', async () => {
    const h = setup({ backgroundSec: 600 })
    const j = await startJob(h, { plan: false })
    // Mid-turn: nothing to finish.
    expect(h.runner.finishNow(j.id)).toEqual({ ok: false, text: `Claude is still working on #${j.id}: use Stop or Kill.` })
    await h.runner.onHook('Stop', j.id, { permission_mode: 'auto', last_assistant_message: 'The site is up.', background_tasks: [{ type: 'shell', status: 'running', description: 'python3 -m http.server 8000' }] })
    expect(h.store.getJob(j.id)).toMatchObject({ status: 'running', waitingFor: ['python3 -m http.server 8000'], waitingUntil: h.now() + 600_000 })
    // Claude takes another turn: it isn't waiting while it works.
    await h.runner.onHook('UserPromptSubmit', j.id, { permission_mode: 'auto' })
    expect(h.store.getJob(j.id)!.waitingSince).toBeNull()
    await h.runner.onHook('Stop', j.id, { permission_mode: 'auto', last_assistant_message: 'The site is up.', background_tasks: [{ type: 'shell', status: 'running', description: 'python3 -m http.server 8000' }] })
    expect(h.runner.finishNow(j.id, 'iPhone')).toEqual({ ok: true, text: `#${j.id} is done; its background commands stop with it.` })
    expect(h.store.getJob(j.id)).toMatchObject({ phase: 'finishing', waitingSince: null })
    h.advance(2000)
    await h.runner.tick()
    expect(j.window.input).toEqual(['text:/exit', 'Enter'])
    expect(h.runner.finishNow(999).ok).toBe(false)
  })

  test('subagent work that never ends is given up on too, after three times the wait', async () => {
    const h = setup({ backgroundSec: 600 })
    const j = await startJob(h, { plan: false })
    await h.runner.onHook('Stop', j.id, { permission_mode: 'auto', background_tasks: [{ type: 'subagent', status: 'running' }] })
    expect(h.store.getJob(j.id)).toMatchObject({ waitingFor: ['a subagent'], waitingUntil: h.now() + 1_800_000 })
    h.advance(29 * 60_000)
    await h.runner.tick()
    expect(j.window.input).toEqual([])
    h.advance(2 * 60_000)
    await h.runner.tick()
    h.advance(2000)
    await h.runner.tick()
    expect(j.window.input).toEqual(['text:/exit', 'Enter'])
  })
})

describe('own branch (worktree) isolation', () => {
  test('a new conversation runs in its own worktree and its work is committed there', async () => {
    const h = setup({}, { gitRepo: true })
    const j = await startJob(h, { plan: false, isolate: true, prompt: 'Add dark mode' })
    const job = h.store.getJob(j.id)!
    const worktree = join(h.project, '.claude', 'worktrees', `afterhours-${j.id}`)
    expect(job).toMatchObject({ workDir: worktree, branch: `afterhours/${j.id}-task` })
    expect(h.runner.launchSpec(j.id)!.cwd).toBe(worktree)
    expect(h.tmux.windows.get(windowName(j.id))!.cwd).toBe(worktree)
    await finishTurn(h, j)
    // The folder is snapshotted when the task starts and after its work is committed, for its diff.
    expect(h.gitCalls).toEqual([`worktree #${j.id}`, `snapshot ${worktree}`, `commit ${worktree} Add dark mode`, `snapshot ${worktree}`])
    expect(h.store.getJob(j.id)).toMatchObject({ startTree: 'tree-1', endTree: 'tree-2' })
    expect(lastNotice(h, 'done').job.branch).toBe(`afterhours/${j.id}-task`)
  })

  test('with a label, its commits and its chat have it; without one, commits are signed as Claude Code signs', async () => {
    const h = setup({}, { gitRepo: true })
    const own = await startJob(h, { plan: false, isolate: true, prompt: 'Add dark mode', sessionPolicy: 'new' })
    expect(h.runner.launchSpec(own.id)!.argv).not.toContain('--name')
    await finishTurn(h, own)
    expect(h.gitCalls).toContain(`commit ${h.store.getJob(own.id)!.workDir} Add dark mode`)
    h.setConfig({ naming: { label: 'Night', branches: null } })
    const a = await startJob(h, { plan: false, isolate: true, prompt: 'Add a footer', sessionPolicy: 'new' })
    expect(h.runner.launchSpec(a.id)!.argv.join(' ')).toContain('--name Night: Add a footer --')
    await finishTurn(h, a)
    expect(h.gitCalls).toContain(`commit ${h.store.getJob(a.id)!.workDir} Night #${a.id}: Add a footer`)
    const b = await startJob(h, { plan: false, isolate: true, prompt: 'Add a header', sessionPolicy: 'new', name: 'Header' })
    expect(h.runner.launchSpec(b.id)!.argv.join(' ')).toContain('--name Night: Header --')
  })

  test('the next task in the project builds on the last one’s branch; a merged one isn’t built on', async () => {
    const h = setup({}, { gitRepo: true })
    const a = await startJob(h, { plan: false, isolate: true, prompt: 'Make it blue', sessionPolicy: 'new' })
    await finishTurn(h, a)
    const b = await startJob(h, { plan: false, isolate: true, prompt: 'Make it bold', sessionPolicy: 'new' })
    expect(h.gitCalls).toContain(`worktree #${b.id} on afterhours/${a.id}-task`)
    expect(h.store.getJob(b.id)!.stackedOn).toBe(a.id)
    expect(h.logs).toContain(`#${b.id}: builds on #${a.id}'s branch (afterhours/${a.id}-task)`)
    await finishTurn(h, b)
    // Both settled: the next one starts from the checkout again.
    h.store.updateJob(a.id, { branchNote: 'Merged with #2' })
    h.store.updateJob(b.id, { branchNote: 'Merged into main.' })
    const c = await startJob(h, { plan: false, isolate: true, prompt: 'Fresh', sessionPolicy: 'new' })
    expect(h.gitCalls).toContain(`worktree #${c.id}`)
    expect(h.store.getJob(c.id)!.stackedOn).toBeNull()
  })

  test('two at once: a second task on its own branch in the same project waits for the first; another project goes ahead', async () => {
    const h = setup({}, { gitRepo: true })
    const a = h.runner.enqueue(h.spec({ plan: false, isolate: true, prompt: 'One', sessionPolicy: 'new' }))
    const b = h.runner.enqueue(h.spec({ plan: false, isolate: true, prompt: 'Two', sessionPolicy: 'new' }))
    const other = mkdtempSync(join(tmpdir(), 'cq-other-'))
    const c = h.runner.enqueue(h.spec({ plan: false, isolate: true, prompt: 'Elsewhere', sessionPolicy: 'new', projectDir: other }))
    await h.runner.tick()
    await h.runner.tick()
    expect([a, b, c].map(j => h.store.getJob(j.id)!.status)).toEqual(['running', 'queued', 'running'])
  })

  test('stack off: every task starts from the checkout', async () => {
    const h = setup({}, { gitRepo: true })
    h.setConfig({ stack: false })
    const a = await startJob(h, { plan: false, isolate: true, prompt: 'One', sessionPolicy: 'new' })
    await finishTurn(h, a)
    const b = await startJob(h, { plan: false, isolate: true, prompt: 'Two', sessionPolicy: 'new' })
    expect(h.store.getJob(b.id)!.stackedOn).toBeNull()
  })

  test('a follow-up continues in the same worktree without making another, and commits there', async () => {
    const h = setup({}, { gitRepo: true })
    const first = await startJob(h, { plan: false, isolate: true })
    await finishTurn(h, first)
    const second = await startJob(h, { plan: false, isolate: true, prompt: 'And add tests' })
    const worktree = join(h.project, '.claude', 'worktrees', `afterhours-${first.id}`)
    const spec = h.runner.launchSpec(second.id)!
    expect(spec.argv.slice(1, 3)).toEqual(['--resume', first.sid])
    expect(spec.cwd).toBe(worktree)
    expect(h.gitCalls.filter(c => c.startsWith('worktree'))).toEqual([`worktree #${first.id}`])
    await finishTurn(h, second)
    expect(h.gitCalls.filter(c => c.startsWith('commit')).at(-1)).toBe(`commit ${worktree} And add tests`)
    expect(lastNotice(h, 'done').job.branch).toBe(`afterhours/${first.id}-task`)
  })

  test('following up a branch task by its conversation (➕ Follow up) runs on that branch', async () => {
    const h = setup({}, { gitRepo: true })
    const first = await startJob(h, { plan: false, isolate: true })
    await finishTurn(h, first)
    // Another task takes over the folder's default conversation in the meantime.
    const other = await startJob(h, { plan: false, isolate: false, sessionPolicy: 'new' })
    await finishTurn(h, other)
    const followUp = await startJob(h, { plan: false, isolate: true, sessionPolicy: 'session', sessionId: first.sid })
    const worktree = join(h.project, '.claude', 'worktrees', `afterhours-${first.id}`)
    expect(h.runner.launchSpec(followUp.id)!.cwd).toBe(worktree)
    expect(h.store.getJob(followUp.id)).toMatchObject({ workDir: worktree, branch: `afterhours/${first.id}-task` })
    await finishTurn(h, followUp)
    expect(h.gitCalls.filter(c => c.startsWith('commit')).at(-1)).toBe(`commit ${worktree} Create hello.txt`)
  })

  test('if you removed the worktree, the next task starts a fresh conversation', async () => {
    const h = setup({}, { gitRepo: true })
    const first = await startJob(h, { plan: false, isolate: true })
    await finishTurn(h, first)
    rmSync(join(h.project, '.claude', 'worktrees', `afterhours-${first.id}`), { recursive: true })
    const second = await startJob(h, { plan: false, isolate: true })
    expect(second.sid).not.toBe(first.sid)
    expect(h.runner.launchSpec(second.id)!.cwd).toBe(join(h.project, '.claude', 'worktrees', `afterhours-${second.id}`))
  })

  test('outside a git repo it runs in place', async () => {
    const h = setup()
    const j = await startJob(h, { plan: false, isolate: true })
    expect(h.store.getJob(j.id)).toMatchObject({ workDir: null, branch: null })
    expect(h.runner.launchSpec(j.id)!.cwd).toBe(h.project)
    await finishTurn(h, j)
    expect(h.gitCalls.some(c => c.startsWith('commit'))).toBe(false)
  })
})

describe('usage limits', () => {
  test('waits for the reset, then types continue if Claude Code did not', async () => {
    const h = setup()
    const j = await startJob(h, { plan: false })
    const reset = h.now() + 60 * 60_000
    h.runner.onStatusline(j.id, { rate_limits: { five_hour: { used_percentage: 100, resets_at: reset / 1000 } } })
    await h.runner.onHook('StopFailure', j.id, { error: 'rate_limit', last_assistant_message: "You've hit your session limit · resets 11am" })
    expect(h.store.getJob(j.id)!.phase).toBe('limited')
    expect(lastNotice(h, 'limit')).toMatchObject({ at: reset, window: 'five_hour' })
    expect(h.runner.limits().blockedUntil).toBe(reset)

    h.advance(61 * 60_000) // past the reset, inside the grace period
    await h.runner.tick()
    expect(j.window.input).toEqual([])
    h.advance(3 * 60_000)
    await h.runner.tick()
    expect(j.window.input).toEqual(['Escape', 'text:continue', 'Enter'])

    await h.runner.onHook('UserPromptSubmit', j.id, { permission_mode: 'auto' })
    expect(h.store.getJob(j.id)!.phase).toBe('working')
    expect(lastNotice(h, 'resumed').how).toBe('afterhours')
    expect(h.runner.limits().blockedUntil).toBeNull()
    expect(h.logs.some(l => l.includes(`#${j.id}: running again after the usage limit (restarted by Afterhours)`))).toBe(true)
  })

  test('task #3: reset only in the message, Kathmandu time; nothing until due, then continue, restart, hold', async () => {
    const h = setup()
    const j = await startJob(h, { plan: false })
    // 18:48 in Kathmandu (UTC+5:45) = 13:03 UTC; resets 7:35 PM = 13:50 UTC; continue due at 13:53.
    const stop = Date.UTC(2026, 9, 14, 13, 3)
    h.advance(stop - h.now())
    await h.runner.onHook('StopFailure', j.id, { error: 'rate_limit', last_assistant_message: "You've hit your session limit · resets 7:35pm (Asia/Katmandu)" })
    const reset = Date.UTC(2026, 9, 14, 13, 50)
    expect(lastNotice(h, 'limit').at).toBe(reset)
    expect(h.logs.some(l => l.includes('types continue at 2026-10-14T13:53:00.000Z'))).toBe(true)
    for (let t = 0; t < 49; t++) {
      h.advance(60_000)
      await h.runner.tick()
    }
    expect(j.window.input).toEqual([]) // 13:52: still waiting
    h.advance(60_000)
    await h.runner.tick()
    expect(j.window.input).toEqual(['Escape', 'text:continue', 'Enter']) // 13:53
    h.advance(61_000)
    await h.runner.tick()
    expect(h.store.getJob(j.id)!.launches).toBe(2) // typing didn't take: restarted with continue
    await h.runner.onHook('SessionStart', j.id, { session_id: j.sid })
    h.advance(121_000)
    await h.runner.tick()
    expect(h.store.getJob(j.id)).toMatchObject({ status: 'held', holdReason: "couldn't continue after the limit reset" })
  })

  test('you typing into it ends the wait: the notice says so', async () => {
    const h = setup()
    const j = await startJob(h, { plan: false })
    await h.runner.onHook('StopFailure', j.id, { error: 'rate_limit', error_details: 'resets in 1h' })
    h.advance(61 * 60_000)
    expect(await h.runner.say('continue')).toBe(`Typed into #${j.id}.`)
    await h.runner.onHook('UserPromptSubmit', j.id, { permission_mode: 'auto' })
    expect(lastNotice(h, 'resumed').how).toBe('you')
  })

  test('continue now: tries right away instead of waiting for the reset', async () => {
    const h = setup()
    expect(await h.runner.continueNow()).toBe('Nothing is waiting for a usage limit.')
    const j = await startJob(h, { plan: false })
    await h.runner.onHook('StopFailure', j.id, { error: 'rate_limit', error_details: 'resets in 3h' })
    await h.runner.tick()
    expect(j.window.input).toEqual([])
    expect(await h.runner.go()).toBe(`Trying #${j.id} again now.`)
    await h.runner.tick()
    expect(j.window.input).toEqual(['Escape', 'text:continue', 'Enter'])
  })

  test('continue now with no task waiting lets the next task start before the reset', async () => {
    const h = setup()
    h.store.kvSet('limits', { blockedUntil: h.now() + 3_600_000 })
    h.runner.enqueue(h.spec())
    await h.runner.tick()
    expect(h.tmux.windows.size).toBe(0)
    expect(await h.runner.continueNow()).toBe("The queue won't wait for the reset any more; the next task starts now.")
    await h.runner.tick()
    expect(h.tmux.windows.size).toBe(1)
  })

  test('a supervision pass that hangs is reported in the log', async () => {
    const h = setup()
    const j = await startJob(h, { plan: false })
    let release = () => {}
    h.tmux.pane = () => new Promise(resolve => (release = () => resolve({ dead: false, deadStatus: null, pid: 1 })))
    const first = h.runner.tick()
    h.advance(61_000)
    await h.runner.tick()
    expect(h.logs.some(l => l.startsWith('supervision has been stuck for'))).toBe(true)
    release()
    await first
    expect(j.id).toBeGreaterThan(0)
  })

  test("Claude Code's own auto-continue clears the limit without typing", async () => {
    const h = setup()
    const j = await startJob(h, { plan: false })
    await h.runner.onHook('StopFailure', j.id, { error: 'rate_limit', error_details: 'resets in 1h' })
    h.advance(61 * 60_000)
    await h.runner.onHook('Notification', j.id, { notification_type: 'quota_auto_resume_fired' })
    expect(lastNotice(h, 'resumed').how).toBe('claude')
    await h.runner.tick()
    expect(j.window.input).toEqual([])
  })

  test('if typing continue does not take, the session is restarted with continue', async () => {
    const h = setup()
    const j = await startJob(h, { plan: false })
    await h.runner.onHook('StopFailure', j.id, { error: 'rate_limit', error_details: 'resets in 10m' })
    h.advance(14 * 60_000)
    await h.runner.tick()
    expect(j.window.input).toEqual(['Escape', 'text:continue', 'Enter'])
    h.advance(61_000)
    await h.runner.tick()
    const argv = h.runner.launchSpec(j.id)!.argv
    expect(argv.slice(1, 3)).toEqual(['--resume', j.sid])
    expect(argv.at(-1)).toBe('continue')
    expect(h.store.getJob(j.id)!.launches).toBe(2)
  })

  test('only the first limit hit is announced', async () => {
    const h = setup()
    const j = await startJob(h, { plan: false })
    await h.runner.onHook('StopFailure', j.id, { error: 'rate_limit' })
    await h.runner.onHook('StopFailure', j.id, { error: 'rate_limit' })
    expect(h.notices.filter(n => n.type === 'limit')).toHaveLength(1)
  })
})

describe('a limit that is reset early', () => {
  const pct = (usedPct: number, resetsAt: number) => ({ usedPct, resetsAt })

  test('the task it stopped goes on by itself: Claude Code first, else continue is typed, and the queue moves again', async () => {
    const h = setup()
    expect(h.runner.limitWait()).toBeNull()
    const j = await startJob(h, { plan: false })
    const reset = h.now() + 3 * 24 * 60 * 60_000
    h.runner.readLimits({ fiveHour: pct(40, h.now() + 60 * 60_000), sevenDay: pct(100, reset), models: {} })
    await h.runner.onHook('StopFailure', j.id, { error: 'rate_limit', last_assistant_message: "You've hit your weekly limit" })
    expect(h.runner.limitWait()).toEqual({ since: h.now(), until: reset, window: 'seven_day', models: [] })
    h.advance(20 * 60_000)
    await h.runner.tick()
    expect(j.window.input).toEqual([])

    h.runner.readLimits({ fiveHour: pct(40, h.now() + 60 * 60_000), sevenDay: pct(0, reset), models: {} })
    expect(h.runner.limitFreed()).toEqual([j.id])
    expect(h.runner.limits().blockedUntil).toBeNull()
    // It's told once; until it runs it doesn't wait for anything any more.
    expect(h.runner.limitWait()).toBeNull()
    expect(h.runner.limitFreed()).toEqual([j.id])
    h.advance(20_000)
    await h.runner.tick()
    expect(j.window.input).toEqual([])
    h.advance(11_000)
    await h.runner.tick()
    expect(j.window.input).toEqual(['Escape', 'text:continue', 'Enter'])
    await h.runner.onHook('UserPromptSubmit', j.id, { permission_mode: 'auto' })
    expect(h.store.getJob(j.id)!.phase).toBe('working')
    expect(lastNotice(h, 'resumed').how).toBe('afterhours')
  })

  test('nothing runs, but the queue waits: it starts; a paused queue, or tasks on hold, wait for you', async () => {
    const h = setup()
    h.store.kvSet('limits', { blockedUntil: h.now() + 3_600_000, blockedAt: h.now() - 60_000 })
    expect(h.runner.limitWait()).toBeNull()
    const job = h.runner.enqueue(h.spec())
    expect(h.runner.limitWait()).toEqual({ since: h.now() - 60_000, until: h.now() + 3_600_000, window: undefined, models: [] })
    h.runner.setPaused(true)
    expect(h.runner.limitWait()).toBeNull()
    h.runner.setPaused(false)
    h.store.updateJob(job.id, { onHold: true })
    expect(h.runner.limitWait()).toBeNull()
    h.store.updateJob(job.id, { onHold: false })
    expect(h.runner.limitFreed()).toEqual([])
    await h.runner.tick()
    expect(h.tmux.windows.size).toBe(1)
  })

  test('a session that has been idle since then goes on saying the old numbers: they don’t come back', async () => {
    const h = setup()
    const j = await startJob(h, { plan: false })
    const [five, week] = [h.now() + 2 * 60 * 60_000, h.now() + 3 * 24 * 60 * 60_000]
    const line = (f: number, w: number) => h.runner.onStatusline(j.id, { rate_limits: { five_hour: { used_percentage: f, resets_at: five / 1000 }, seven_day: { used_percentage: w, resets_at: week / 1000 } } })
    line(30, 96)
    h.runner.readLimits({ fiveHour: pct(30, five), sevenDay: pct(0, week), models: {} })
    line(30, 96)
    expect(h.runner.limits().sevenDay!.usedPct).toBe(0)
    // One that has asked Claude something since knows better.
    line(31, 2)
    expect(h.runner.limits()).toMatchObject({ fiveHour: { usedPct: 31 }, sevenDay: { usedPct: 2 } })
  })

  test('a model’s own limit that has room again is free for its tasks', () => {
    const h = setup()
    h.store.kvSet('limits', { models: { fable: h.now() + 3_600_000, opus: h.now() + 3_600_000 } })
    h.runner.readLimits({ models: { fable: { usedPct: 12, resetsAt: null }, opus: { usedPct: 100, resetsAt: null } } })
    expect(Object.keys(h.runner.limits().models!)).toEqual(['opus'])
  })
})

describe('limit resets the account has', () => {
  test('used on claude.ai: it’s off the list once its limit is back early, and the others stay', () => {
    const h = setup()
    const resets = [
      { kind: 'weekly', left: 2, until: 'Oct 20', untilAt: h.now() + 6 * 24 * 3_600_000 },
      { kind: 'Fable', left: 1, until: 'Oct 20', untilAt: h.now() + 6 * 24 * 3_600_000 },
    ]
    h.store.kvSet('limits', { resets })
    const read = (back?: string[]) => {
      h.runner.readLimits({ sevenDay: { usedPct: 0, resetsAt: h.now() + 3 * 24 * 3_600_000 }, models: {} }, back)
      return h.runner.limits().resets!.map(r => `${r.left} ${r.kind}`)
    }
    expect(read()).toEqual(['2 weekly', '1 Fable'])
    // The weekly one may take the 5-hour limit along: that's one reset, not two.
    expect(read(['weekly', '5-hour'])).toEqual(['1 weekly', '1 Fable'])
    expect(read(['fable'])).toEqual(['1 weekly'])
    expect(read(['5-hour'])).toEqual(['1 weekly'])
    expect(read(['weekly'])).toEqual([])
  })

  test('named on Claude Code’s screen as a task starts, or in its menu at a limit: you hear of each once', async () => {
    const h = setup()
    const j = h.runner.enqueue(h.spec({ plan: false }))
    await h.runner.tick()
    const window = h.tmux.windows.get(windowName(j.id))!
    window.screen = `${window.screen}\n  /limit-reset to use your weekly reset · 1 left · use by Oct 20`
    await h.runner.tick()
    await h.runner.tick()
    expect(h.notices.filter(n => n.type === 'reset_offer')).toEqual([{ type: 'reset_offer', resets: [expect.objectContaining({ kind: 'weekly', left: 1, until: 'Oct 20' })], last: false }])
    expect(h.runner.limits().resets).toHaveLength(1)

    await h.runner.onHook('SessionStart', j.id, { session_id: h.store.getJob(j.id)!.sessionId! })
    await h.runner.onHook('UserPromptSubmit', j.id, { permission_mode: 'auto' })
    await h.runner.onHook('StopFailure', j.id, { error: 'rate_limit', error_details: 'resets in 3h' })
    window.screen = 'What do you want to do?\n❯ 1. Stop and wait for the limit to reset\n  2. Use a weekly reset (1 left, until Oct 20)\n  3. Use a 5-hour reset (2 left, until Oct 21)'
    h.advance(5_000)
    await h.runner.tick()
    expect(lastNotice(h, 'reset_offer').resets).toMatchObject([{ kind: '5-hour', left: 2 }])
    expect(h.runner.limits().resets!.map(r => r.kind)).toEqual(['weekly', '5-hour'])

    // The weekly one is used right away: the menu that's still on its screen doesn't bring it back.
    const told = h.notices.filter(n => n.type === 'reset_offer').length
    h.runner.readLimits({ sevenDay: { usedPct: 0, resetsAt: h.now() + 3 * 24 * 3_600_000 }, models: {} }, ['weekly'])
    h.advance(5_000)
    await h.runner.tick()
    expect(h.runner.limits().resets!.map(r => r.kind)).toEqual(['5-hour'])
    expect(h.notices.filter(n => n.type === 'reset_offer')).toHaveLength(told)

    // Its menu is only read, never answered.
    expect(window.input).toEqual([])
  })
})

describe('asking you', () => {
  test('relays a permission request and returns your answer', async () => {
    const h = setup()
    const j = await startJob(h, { plan: false, execMode: 'acceptEdits' })
    const pending = h.runner.onHook('PermissionRequest', j.id, { tool_name: 'Bash', tool_input: { command: 'python3 -c "print(1)"' } })
    await Bun.sleep(0)
    const notice = lastNotice(h, 'permission')
    expect(notice).toMatchObject({ tool: 'Bash', detail: 'python3 -c "print(1)"', minutes: 15 })
    expect(h.runner.answer(notice.code, 'allow', null)).toBe(`✅ Approved #${j.id}'s request.`)
    expect(await pending).toEqual({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } })
    expect(h.runner.answer(notice.code, 'allow', null)).toBe(`${notice.code} was already allowed.`)
  })

  test('while a plan task is still planning, a change is answered at once: present the plan', async () => {
    const h = setup()
    const j = await startJob(h) // plan first, review off, still in plan mode
    const before = h.notices.length
    for (const tool of ['Edit', 'Write', 'mcp__notion__update-page']) {
      const r = (await h.runner.onHook('PermissionRequest', j.id, { tool_name: tool, permission_mode: 'plan', tool_input: { file_path: '/x' } })) as { hookSpecificOutput: { decision: { behavior: string; message: string } } }
      expect(r.hookSpecificOutput.decision.behavior).toBe('deny')
      expect(r.hookSpecificOutput.decision.message).toContain('ExitPlanMode')
      expect(r.hookSpecificOutput.decision.message).toContain('approved automatically')
    }
    // Nothing went to your phone.
    expect(h.notices.length).toBe(before)
    expect(h.store.pendingApprovals(j.id)).toEqual([])
    expect(h.logs.some(l => l.includes('Edit while planning'))).toBe(true)
  })

  test('the same, saying you review the plan when you asked to', async () => {
    const h = setup()
    const j = await startJob(h, { review: true })
    const r = (await h.runner.onHook('PermissionRequest', j.id, { tool_name: 'Edit', permission_mode: 'plan', tool_input: { file_path: '/x' } })) as { hookSpecificOutput: { decision: { message: string } } }
    expect(r.hookSpecificOutput.decision.message).toContain('The user reviews it')
  })

  const allowedAnswer = { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } }

  test('a task in auto mode reads files in the folders apps may use without asking, planning or working', async () => {
    const h = setup()
    h.allowed.push('/other/app')
    const j = await startJob(h)
    const before = h.notices.length
    // Planning, a file in the task's own folder, then one in another allowed folder.
    expect(await h.runner.onHook('PermissionRequest', j.id, { tool_name: 'Read', permission_mode: 'plan', tool_input: { file_path: join(h.project, 'src', 'a.ts') } })).toEqual(allowedAnswer)
    expect(await h.runner.onHook('PermissionRequest', j.id, { tool_name: 'Read', permission_mode: 'auto', tool_input: { file_path: '/other/app/e2e/out/shot.png' } })).toEqual(allowedAnswer)
    // Glob and Grep with no path search the task's own folder; with one, that folder.
    for (const tool of ['Glob', 'Grep']) {
      expect(await h.runner.onHook('PermissionRequest', j.id, { tool_name: tool, permission_mode: 'auto', tool_input: { pattern: 'x' } })).toEqual(allowedAnswer)
      expect(await h.runner.onHook('PermissionRequest', j.id, { tool_name: tool, permission_mode: 'auto', tool_input: { pattern: 'x', path: '/other/app/src' } })).toEqual(allowedAnswer)
    }
    // Nothing went to the phone, and each is in the log.
    expect(h.notices.length).toBe(before)
    expect(h.store.pendingApprovals(j.id)).toEqual([])
    expect(h.logs.some(l => l.includes(`allowed Read of ${resolve(h.project, '/other/app/e2e/out/shot.png')}`))).toBe(true)
  })

  test('the web is read without asking in a mode that doesn’t ask', async () => {
    const h = setup()
    const j = await startJob(h)
    for (const tool of ['WebFetch', 'WebSearch']) {
      expect(await h.runner.onHook('PermissionRequest', j.id, { tool_name: tool, permission_mode: 'auto', tool_input: { url: 'https://example.com' } })).toEqual(allowedAnswer)
    }
  })

  test('a file outside the folders apps may use, a relative path out of the folder, and other tools still ask', async () => {
    const h = setup()
    const j = await startJob(h)
    for (const input of [{ file_path: '/Users/me/.ssh/id_ed25519' }, { file_path: '../../etc/passwd' }]) {
      const asked = h.runner.onHook('PermissionRequest', j.id, { tool_name: 'Read', permission_mode: 'auto', tool_input: input })
      await Bun.sleep(0)
      expect(lastNotice(h, 'permission')).toMatchObject({ tool: 'Read' })
      h.runner.answer(lastNotice(h, 'permission').code, 'deny', null)
      await asked
    }
    const bash = h.runner.onHook('PermissionRequest', j.id, { tool_name: 'Bash', permission_mode: 'auto', tool_input: { command: 'rm -rf build' } })
    await Bun.sleep(0)
    expect(lastNotice(h, 'permission')).toMatchObject({ tool: 'Bash' })
    h.runner.answer(lastNotice(h, 'permission').code, 'deny', null)
    await bash
  })

  test('commands while planning still ask', async () => {
    const h = setup()
    const j = await startJob(h)
    const bash = h.runner.onHook('PermissionRequest', j.id, { tool_name: 'Bash', permission_mode: 'plan', tool_input: { command: 'ls' } })
    await Bun.sleep(0)
    expect(lastNotice(h, 'permission')).toMatchObject({ tool: 'Bash' })
    h.runner.answer(lastNotice(h, 'permission').code, 'allow', null)
    await bash
  })

  test('while planning, a mode that asks for edits asks for reads too, as before', async () => {
    const h = setup()
    h.allowed.push('/x')
    const careful = await startJob(h, { execMode: 'acceptEdits' })
    const asked = h.runner.onHook('PermissionRequest', careful.id, { tool_name: 'Read', permission_mode: 'plan', tool_input: { file_path: '/x/y' } })
    await Bun.sleep(0)
    expect(lastNotice(h, 'permission')).toMatchObject({ tool: 'Read' })
    h.runner.answer(lastNotice(h, 'permission').code, 'allow', null)
    await asked
  })

  test('once the plan is approved, a change that asks is forwarded as before', async () => {
    const h = setup()
    const j = await startJob(h, { plan: false, execMode: 'acceptEdits' })
    const pending = h.runner.onHook('PermissionRequest', j.id, { tool_name: 'Edit', permission_mode: 'acceptEdits', tool_input: { file_path: '/x' } })
    await Bun.sleep(0)
    expect(lastNotice(h, 'permission')).toMatchObject({ tool: 'Edit' })
    h.runner.answer(lastNotice(h, 'permission').code, 'allow', null)
    expect(await pending).toEqual({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } })
  })

  test('a declined request carries your note', async () => {
    const h = setup()
    const j = await startJob(h, { plan: false, execMode: 'acceptEdits' })
    const pending = h.runner.onHook('PermissionRequest', j.id, { tool_name: 'Bash', tool_input: { command: 'npm publish' } })
    await Bun.sleep(0)
    h.runner.answer(lastNotice(h, 'permission').code, 'deny', 'not yet')
    const r = (await pending) as { hookSpecificOutput: { decision: { behavior: string; message: string } } }
    expect(r.hookSpecificOutput.decision.behavior).toBe('deny')
    expect(r.hookSpecificOutput.decision.message).toContain('Their note: not yet')
  })

  test('an unanswered request is denied', async () => {
    const h = setup({ approvalSec: 0.05 })
    const j = await startJob(h, { plan: false, execMode: 'acceptEdits' })
    const r = (await h.runner.onHook('PermissionRequest', j.id, { tool_name: 'Bash', tool_input: { command: 'make deploy' } })) as {
      hookSpecificOutput: { decision: { behavior: string; message: string } }
    }
    expect(r.hookSpecificOutput.decision.behavior).toBe('deny')
    expect(r.hookSpecificOutput.decision.message).toContain("didn't approve this in time")
    expect(h.store.getApproval(lastNotice(h, 'permission').code)!.status).toBe('expired')
  })

  test("answers Claude's question from your reply", async () => {
    const h = setup()
    const j = await startJob(h, { plan: false })
    const pending = h.runner.onHook('PreToolUse', j.id, {
      tool_name: 'AskUserQuestion',
      tool_input: { questions: [{ question: 'Which color?', options: [{ label: 'red' }, { label: 'blue' }] }] },
    })
    await Bun.sleep(0)
    expect(h.runner.answer(lastNotice(h, 'question').code, 'answer', 'b')).toBe(`Sent your answer to #${j.id}.`)
    expect(await pending).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: 'The user is away from the keyboard and answered from their phone: "Which color?" → blue',
      },
    })
  })
})

describe('folder trust', () => {
  test.each([
    ['the folder', TRUST_SCREEN, TRUST_SCREEN_YES],
    ['its repository, in a worktree', TRUST_REPO_SCREEN, TRUST_REPO_SCREEN_YES],
  ])('accepts the prompt for a trusted folder: %s', async (_what, asked, chosen) => {
    const h = setup()
    h.config().trustedDirs.push(h.project)
    const job = h.runner.enqueue(h.spec())
    await h.runner.tick()
    const w = h.tmux.windows.get(windowName(job.id))!
    w.screen = asked
    await h.runner.tick()
    // Down, then a look at what's selected, then Enter.
    expect(w.input).toEqual(['Down'])
    w.screen = chosen
    await h.runner.tick()
    expect(w.input).toEqual(['Down', 'Enter'])
    expect(h.notices.filter(n => n.type === 'trust' || n.type === 'question')).toEqual([])
  })

  test('asks you first for an unknown folder and remembers the answer', async () => {
    const h = setup()
    const job = h.runner.enqueue(h.spec())
    await h.runner.tick()
    const w = h.tmux.windows.get(windowName(job.id))!
    w.screen = TRUST_SCREEN
    await h.runner.tick()
    expect(w.input).toEqual([])
    h.runner.answer(lastNotice(h, 'trust').code, 'allow', null)
    await h.runner.tick()
    expect(h.config().trustedDirs).toContain(h.project)
    expect(w.input).toEqual(['Down'])
  })
})

describe('problems', () => {
  test('a crash holds the queue; go restarts the conversation with continue', async () => {
    const h = setup()
    const j = await startJob(h, { plan: false })
    j.window.dead = true
    j.window.deadStatus = 1
    j.window.screen = 'Error: boom'
    await h.runner.tick()
    expect(h.store.getJob(j.id)!.status).toBe('held')
    expect(lastNotice(h, 'failed')).toMatchObject({ reason: 'Claude exited (code 1)', screen: 'Error: boom' })
    expect(await h.runner.go()).toBe(`Restarted #${j.id}.`)
    const argv = h.runner.launchSpec(j.id)!.argv
    expect(argv.slice(1, 3)).toEqual(['--resume', j.sid])
    expect(argv.at(-1)).toBe('continue')
  })

  test('waits while the conversation is open elsewhere; fork continues in a copy', async () => {
    const h = setup()
    h.setConfig({ takeOverVsCode: false }) // the asking flow
    const first = await startJob(h, { plan: false })
    await finishTurn(h, first)
    h.setHolders([{ pid: 999, sessionId: first.sid, entrypoint: 'claude-vscode', status: 'idle' }])
    const second = h.runner.enqueue(h.spec({ plan: false, prompt: 'next' }))
    await h.runner.tick()
    expect(h.store.getJob(second.id)).toMatchObject({ status: 'held', holdReason: 'conflict' })
    expect(lastNotice(h, 'conflict').holder).toBe('claude-vscode pid 999')
    expect(await h.runner.fork()).toBe(`#${second.id} continues in a copy of the conversation.`)
    const argv = h.runner.launchSpec(second.id)!.argv
    expect(argv.slice(1, 6)).toEqual(['--resume', first.sid, '--fork-session', '--session-id', h.store.getJob(second.id)!.sessionId!])
  })

  test('a job waiting on a busy conversation starts by itself once it is closed', async () => {
    const h = setup()
    h.setConfig({ takeOverVsCode: false }) // the asking flow
    const first = await startJob(h, { plan: false })
    await finishTurn(h, first)
    h.setHolders([{ pid: 999, sessionId: first.sid, entrypoint: 'claude-vscode', status: 'idle' }])
    const second = h.runner.enqueue(h.spec({ plan: false, prompt: 'next' }))
    await h.runner.tick()
    await h.runner.tick()
    expect(h.store.getJob(second.id)!.holdReason).toBe('conflict')
    expect(h.notices.filter(n => n.type === 'conflict')).toHaveLength(1)
    h.setHolders([])
    await h.runner.tick()
    expect(h.store.getJob(second.id)).toMatchObject({ status: 'running', holdReason: null })
    expect(h.runner.launchSpec(second.id)!.argv.slice(1, 3)).toEqual(['--resume', first.sid])
  })

  test('no activity while idle holds the job with the screen', async () => {
    const h = setup()
    const j = await startJob(h, { plan: false })
    j.window.screen = 'some prompt nobody answered'
    h.advance(21 * 60_000)
    await h.runner.tick()
    expect(lastNotice(h, 'held')).toMatchObject({ reason: 'no activity for 21m', screen: 'some prompt nobody answered' })
  })

  test('a long tool call (session busy) is not stuck', async () => {
    const h = setup()
    const j = await startJob(h, { plan: false })
    h.setHolders([{ pid: 1, sessionId: j.sid, entrypoint: 'cli', status: 'busy' }])
    h.advance(21 * 60_000)
    await h.runner.tick()
    expect(h.store.getJob(j.id)!.status).toBe('running')
  })

  test('stop interrupts and holds; skip moves on', async () => {
    const h = setup()
    const j = await startJob(h, { plan: false })
    h.runner.enqueue(h.spec({ plan: false, prompt: 'second' }))
    expect(await h.runner.stop()).toContain(`Stopped #${j.id}`)
    expect(j.window.input).toEqual(['Escape'])
    await h.runner.onHook('Stop', j.id, { permission_mode: 'auto' })
    expect(h.store.getJob(j.id)!.status).toBe('held') // your stop sticks
    expect(await h.runner.skip()).toBe(`Killed #${j.id}. Next up: #${j.id + 1}.`)
    await h.runner.tick()
    expect(h.store.active()?.id).toBe(j.id + 1)
  })
})

describe('plan with one model, work with another', () => {
  test("once the plan is approved, the same conversation resumes on the work model, in the task's mode", async () => {
    const h = setup()
    const j = await startJob(h, { model: 'opus', workModel: 'sonnet' })
    expect(h.store.getJob(j.id)!.workModel).toBe('sonnet')
    let argv = h.runner.launchSpec(j.id)!.argv
    expect([argv[argv.indexOf('--model') + 1], argv[argv.indexOf('--permission-mode') + 1]]).toEqual(['opus', 'plan'])
    await h.runner.onHook('PermissionRequest', j.id, { tool_name: 'ExitPlanMode', permission_mode: 'plan', tool_input: { plan: 'Create hello.txt with hi' } })
    j.window.screen = PLAN_SCREEN
    await h.runner.tick()
    // The dialog isn't answered: the planner's window closes and the work model takes over.
    expect(j.window.input).toEqual([])
    expect(h.store.getJob(j.id)).toMatchObject({ planApproved: true, status: 'running', launches: 2, planText: 'Create hello.txt with hi' })
    argv = h.runner.launchSpec(j.id)!.argv
    expect(argv.slice(1, 3)).toEqual(['--resume', j.sid])
    expect([argv[argv.indexOf('--model') + 1], argv[argv.indexOf('--permission-mode') + 1]]).toEqual(['sonnet', 'auto'])
    expect(argv.at(-1)).toBe('Your plan is approved. Carry it out now, step by step, and finish the task.')
    expect(lastNotice(h, 'plan_approved').choice).toBe('Yes, and use auto mode; sonnet carries it out')

    // Started again later (its window gone), it's still the work model's.
    await h.runner.onHook('SessionStart', j.id, { session_id: j.sid, transcript_path: '/tmp/t.jsonl' })
    h.tmux.windows.delete(windowName(j.id))
    await h.runner.tick()
    argv = h.runner.launchSpec(j.id)!.argv
    expect(argv[argv.indexOf('--model') + 1]).toBe('sonnet')
  })

  test('plan as opus at max, work as sonnet at medium: both change at the hand-over, and stay', async () => {
    const h = setup()
    const j = await startJob(h, { model: 'opus', effort: 'max', workModel: 'sonnet', workEffort: 'medium' })
    const flag = (name: string) => {
      const argv = h.runner.launchSpec(j.id)!.argv
      return argv[argv.indexOf(name) + 1]
    }
    expect([flag('--model'), flag('--effort')]).toEqual(['opus', 'max'])
    await h.runner.onHook('PermissionRequest', j.id, { tool_name: 'ExitPlanMode', permission_mode: 'plan', tool_input: { plan: 'p' } })
    j.window.screen = PLAN_SCREEN
    await h.runner.tick()
    expect([flag('--model'), flag('--effort')]).toEqual(['sonnet', 'medium'])
    expect(lastNotice(h, 'plan_approved').choice).toBe('Yes, and use auto mode; sonnet at medium carries it out')
    // Started again later, it's still the work's.
    await h.runner.onHook('SessionStart', j.id, { session_id: j.sid, transcript_path: '/tmp/t.jsonl' })
    h.tmux.windows.delete(windowName(j.id))
    await h.runner.tick()
    expect([flag('--model'), flag('--effort')]).toEqual(['sonnet', 'medium'])
  })

  test('only the effort differs: the same model resumes at the work effort', async () => {
    const h = setup()
    const j = await startJob(h, { model: 'opus', effort: 'max', workEffort: 'medium' })
    expect(h.store.getJob(j.id)).toMatchObject({ workModel: null, workEffort: 'medium' })
    await h.runner.onHook('PermissionRequest', j.id, { tool_name: 'ExitPlanMode', permission_mode: 'plan', tool_input: { plan: 'p' } })
    j.window.screen = PLAN_SCREEN
    await h.runner.tick()
    expect(j.window.input).toEqual([]) // handed over, not answered
    const argv = h.runner.launchSpec(j.id)!.argv
    expect([argv[argv.indexOf('--model') + 1], argv[argv.indexOf('--effort') + 1]]).toEqual(['opus', 'medium'])
    expect(lastNotice(h, 'plan_approved').choice).toBe('Yes, and use auto mode; opus at medium carries it out')
  })

  test('the same effort, or no plan: nothing is kept', () => {
    const h = setup()
    expect(h.runner.enqueue(h.spec({ effort: 'high', workEffort: 'high' })).workEffort).toBeNull()
    expect(h.runner.enqueue(h.spec({ plan: false, effort: 'high', workEffort: 'low' })).workEffort).toBeNull()
  })

  test('the same model, or no plan to hand over: one model does it all', () => {
    const h = setup()
    expect(h.runner.enqueue(h.spec({ model: 'opus', workModel: 'opus' })).workModel).toBeNull()
    expect(h.runner.enqueue(h.spec({ plan: false, model: 'opus', workModel: 'sonnet' })).workModel).toBeNull()
  })
})

describe('another Claude account', () => {
  test('its limits start fresh: the old block is gone and a task waiting on the old reset continues now', async () => {
    const h = setup()
    const j = await startJob(h, { plan: false })
    await h.runner.onHook('StopFailure', j.id, { error: 'rate_limit', error_details: "You've hit your limit · resets 1:45am" })
    expect(h.store.getJob(j.id)!.phase).toBe('limited')
    expect(h.runner.limits().blockedUntil).not.toBeNull()
    expect(h.runner.accountChanged()).toEqual([j.id])
    expect(h.runner.limits().blockedUntil ?? null).toBeNull()
    await h.runner.tick()
    expect(j.window.input.join(' ')).toContain('continue')
    expect(h.logs.some(l => l.includes('signed in to another account'))).toBe(true)
  })
})

describe('a full disk', () => {
  test('every tick failing for lack of space is said at once, and logged once a minute, not every tick', async () => {
    const h = setup()
    let told = 0
    ;(h.runner as unknown as { d: { diskFull?: () => void } }).d.diskFull = () => told++
    h.store.running = () => {
      throw Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' })
    }
    await h.runner.tick()
    await h.runner.tick()
    expect(told).toBe(1)
    expect(h.logs.filter(l => l.includes('the disk is full'))).toHaveLength(1)
    h.advance(61_000)
    await h.runner.tick()
    expect(told).toBe(2)
  })
})

describe('the queue: hold, put back, clear', () => {
  test('a task being changed waits for Save or Cancel; the next one may go first; a forgotten edit runs out', async () => {
    const h = setup()
    const a = h.runner.enqueue(h.spec({ plan: false, prompt: 'first' }))
    const b = h.runner.enqueue(h.spec({ plan: false, prompt: 'second' }))
    expect(h.runner.lockForEdit(a.id, true)).toMatchObject({ id: a.id })
    await h.runner.tick()
    expect(h.store.active()?.id).toBe(b.id)
    expect(h.store.getJob(a.id)).toMatchObject({ status: 'queued', onHold: false })
    // Unlocked (saved or cancelled), it can start; it isn't put on hold by the edit.
    expect(h.runner.lockForEdit(a.id, false)).toMatchObject({ editingUntil: null })
    expect(h.runner.lockForEdit(b.id, true)).toBeNull() // already started
    const c = h.runner.enqueue(h.spec({ plan: false, prompt: 'third' }))
    h.runner.lockForEdit(c.id, true)
    h.advance(14 * 60_000)
    expect(h.store.queued().find(j => j.id === c.id)!.editingUntil).toBeGreaterThan(h.now())
    h.advance(2 * 60_000)
    expect(h.store.queued().find(j => j.id === c.id)!.editingUntil).toBeLessThan(h.now())
  })

  test('a task on hold keeps its place but the next one starts; released, it starts next', async () => {
    const h = setup()
    const a = h.runner.enqueue(h.spec({ plan: false, prompt: 'first' }))
    const b = h.runner.enqueue(h.spec({ plan: false, prompt: 'second' }))
    expect(h.runner.holdQueued(a.id, true)).toContain('on hold')
    await h.runner.tick()
    expect(h.store.active()?.id).toBe(b.id)
    expect(h.store.queued().map(j => [j.id, j.onHold])).toEqual([[a.id, true]])
    expect(h.runner.holdQueued(a.id, false)).toBe(`#${a.id} can start again.`)
    expect(h.runner.holdQueued(b.id, true)).toBe(`#${b.id} isn't waiting in the queue.`)
  })

  test('a removed task goes back in its place for ten minutes, if it never started', async () => {
    const h = setup()
    const [a, b, c] = ['one', 'two', 'three'].map(prompt => h.runner.enqueue(h.spec({ plan: false, prompt })))
    await h.runner.remove(b!.id)
    expect(h.runner.restore(b!.id)).toBe(`#${b!.id} is back in the queue.`)
    expect(h.store.queued().map(j => j.id)).toEqual([a!.id, b!.id, c!.id])
    expect(h.runner.restore(b!.id)).toBe(`#${b!.id} is already in the queue.`)
    await h.runner.remove(c!.id)
    h.advance(11 * 60_000)
    expect(h.runner.restore(c!.id)).toContain("can't go back in the queue")
    expect(h.runner.restore(999)).toBe('No task #999.')
  })

  test('clear takes every waiting task off, and they can go back', async () => {
    const h = setup()
    const running = await startJob(h, { plan: false })
    const ids = ['two', 'three'].map(prompt => h.runner.enqueue(h.spec({ plan: false, prompt })).id)
    expect(h.runner.clear()).toEqual(ids)
    expect(h.store.queued()).toEqual([])
    expect(h.store.getJob(running.id)!.status).toBe('running')
    for (const id of ids) h.runner.restore(id)
    expect(h.store.queued().map(j => j.id)).toEqual(ids)
  })
})

describe('killing a task', () => {
  /** Fake processes: the window's process 500 with Claude (501) and a dev server (502) below it. */
  function fakeProcs(o: { stubborn?: number[] } = {}) {
    const alive = new Set([500, 501, 502])
    const signals: string[] = []
    const procs: Procs = {
      tree: async root => (root === 500 ? [500, 501, 502] : [root]),
      signal: (pid, sig) => {
        if (!alive.has(pid)) return false
        signals.push(`${sig} ${pid}`)
        if (sig === 'SIGKILL' || !o.stubborn?.includes(pid)) alive.delete(pid)
        return true
      },
      alive: pid => alive.has(pid),
    }
    return { procs, signals, alive }
  }

  test('a running task ends with everything it started; what waited on you is settled; the queue moves on', async () => {
    const p = fakeProcs({ stubborn: [502] })
    const h = setup({}, { procs: p.procs })
    const j = await startJob(h, { plan: false })
    j.window.pid = 500
    h.runner.enqueue(h.spec({ plan: false, prompt: 'second' }))
    const asking = h.runner.onHook('PermissionRequest', j.id, { tool_name: 'Bash', tool_input: { command: 'npm run dev' } })
    await Bun.sleep(0)
    expect(await h.runner.kill(j.id, { by: 'iPhone' })).toBe(`Killed #${j.id}. Next up: #${j.id + 1}.`)
    expect(p.signals).toEqual(['SIGTERM 500', 'SIGTERM 501', 'SIGTERM 502', 'SIGKILL 502'])
    expect(p.alive.size).toBe(0)
    expect(h.tmux.windows.has(windowName(j.id))).toBe(false)
    expect(await asking).toMatchObject({ hookSpecificOutput: { decision: { behavior: 'deny' } } })
    expect(h.store.getJob(j.id)).toMatchObject({ status: 'cancelled', error: 'Killed by iPhone', phase: null, holdReason: null })
    expect(h.notices.at(-1)).toMatchObject({ type: 'killed', by: 'iPhone' })
    await h.runner.tick()
    expect(h.store.active()?.id).toBe(j.id + 1)
  })

  test('waiting for a chat open in VS Code: it ends, and never starts by itself afterwards', async () => {
    const h = setup()
    h.setConfig({ takeOverVsCode: false }) // the asking flow
    const sid = 'bbbbbbbb-1111-2222-3333-444444444444'
    h.setHolders([{ pid: 77, sessionId: sid, entrypoint: 'claude-vscode', status: 'idle' }])
    const job = h.runner.enqueue(h.spec({ plan: false, sessionPolicy: 'session', sessionId: sid }))
    await h.runner.tick()
    expect(h.store.getJob(job.id)).toMatchObject({ status: 'held', holdReason: 'conflict' })
    expect(await h.runner.kill(job.id, { pause: true })).toBe(`Killed #${job.id}. The queue is paused.`)
    h.setHolders([])
    await h.runner.tick()
    expect(h.store.getJob(job.id)!.status).toBe('cancelled')
    expect(h.tmux.windows.size).toBe(0)
    expect(h.runner.paused).toBe(true)
  })

  test('killed while it was starting: it never starts', async () => {
    let release!: () => void
    const h = setup({}, { slowSnapshot: new Promise<void>(resolve => (release = resolve)) })
    const job = h.runner.enqueue(h.spec({ plan: false }))
    const ticking = h.runner.tick()
    await Bun.sleep(0)
    // The launch is waiting for git (the task isn't running yet); now it's killed.
    expect(await h.runner.kill(job.id)).toBe(`Removed #${job.id} from the queue.`)
    release()
    await ticking
    expect(h.store.getJob(job.id)!.status).toBe('cancelled')
    expect(h.tmux.windows.size).toBe(0)
  })

  test('a queued task just comes off the queue; an ended one stays as it was', async () => {
    const h = setup()
    const a = await startJob(h, { plan: false })
    const b = h.runner.enqueue(h.spec({ plan: false, prompt: 'later' }))
    expect(await h.runner.kill(b.id, { by: 'iPhone' })).toBe(`Removed #${b.id} from the queue.`)
    expect(h.store.getJob(b.id)).toMatchObject({ status: 'cancelled', error: 'Removed by iPhone' })
    expect(h.store.getJob(a.id)!.status).toBe('running')
    await h.runner.kill(a.id)
    expect(await h.runner.kill(a.id)).toBe(`#${a.id} has already ended.`)
    expect(await h.runner.kill(999)).toBe('No task #999.')
  })

  test('a task taken over from VS Code gives the chat back to VS Code', async () => {
    const h = setup()
    const sid = 'cccccccc-1111-2222-3333-444444444444'
    const j = await startJob(h, { plan: false, sessionPolicy: 'session', sessionId: sid })
    h.store.updateJob(j.id, { tookFrom: 'claude-vscode' })
    await h.runner.kill(j.id)
    expect(h.reopened).toEqual([sid])
  })
})

describe('taking a chat over from VS Code', () => {
  const SID = 'aaaaaaaa-1111-2222-3333-444444444444'
  const vscode = (h: Harness, over: Partial<LiveSession> = {}): LiveSession => ({
    pid: 999,
    sessionId: SID,
    entrypoint: 'claude-vscode',
    kind: 'interactive',
    status: 'idle',
    startedAt: h.now() - 60_000,
    ...over,
  })
  const handOff = (h: Harness, takeover = true) =>
    h.runner.enqueue(h.spec({ plan: false, prompt: 'Continue from where you left off.', sessionPolicy: 'session', sessionId: SID, takeover }))

  test('closes an idle chat there, then resumes the same conversation', async () => {
    const h = setup()
    h.setHolders([vscode(h)])
    const job = handOff(h)
    await h.runner.tick()
    expect(h.killed).toEqual([999])
    expect(h.store.getJob(job.id)).toMatchObject({ status: 'running', sessionId: SID })
    const argv = h.runner.launchSpec(job.id)!.argv
    expect(argv.slice(1, 3)).toEqual(['--resume', SID])
    expect(argv).not.toContain('--fork-session')
    expect(argv.at(-1)).toBe('Continue from where you left off.')
    expect(lastNotice(h, 'took_over').where).toBe('VS Code')
  })

  test('a busy chat is taken over once its turn ends', async () => {
    const h = setup()
    h.setConfig({ takeOverVsCode: false }) // the asking flow
    h.setHolders([vscode(h, { status: 'busy' })])
    const job = handOff(h)
    await h.runner.tick()
    expect(h.store.getJob(job.id)).toMatchObject({ status: 'held', holdReason: 'conflict' })
    expect(lastNotice(h, 'conflict')).toMatchObject({ state: 'waiting', where: 'VS Code', busy: true })
    await h.runner.tick()
    expect(h.killed).toEqual([])
    h.setHolders([vscode(h)])
    await h.runner.tick()
    expect(h.killed).toEqual([999])
    expect(h.store.getJob(job.id)!.status).toBe('running')
  })

  test('a chat you opened again after asking is not closed: you are asked again', async () => {
    const h = setup()
    h.setConfig({ takeOverVsCode: false }) // the asking flow
    const job = handOff(h)
    h.advance(60_000)
    h.setHolders([vscode(h, { startedAt: h.now() })])
    await h.runner.tick()
    await h.runner.tick()
    expect(h.killed).toEqual([])
    expect(lastNotice(h, 'conflict').state).toBe('open')
    expect(await h.runner.takeover()).toBe(`#${job.id} took the conversation over from VS Code.`)
    expect(h.killed).toEqual([999])
    expect(h.store.getJob(job.id)!.status).toBe('running')
  })

  test("a chat that won't close is asked once, then left to you", async () => {
    const h = setup()
    h.setStubborn(true)
    h.setHolders([vscode(h)])
    const job = handOff(h)
    await h.runner.tick()
    expect(h.store.getJob(job.id)).toMatchObject({ status: 'held', holdReason: 'conflict', takeoverAt: null })
    expect(lastNotice(h, 'conflict').state).toBe('stuck')
    await h.runner.tick()
    await h.runner.tick()
    expect(h.killed).toEqual([999])
    expect(h.tmux.windows.size).toBe(0)
  })

  test('without take it waits; take closes it there and continues', async () => {
    const h = setup()
    h.setConfig({ takeOverVsCode: false }) // the asking flow
    expect(await h.runner.takeover()).toBe('Nothing is waiting on a conversation that is open somewhere else.')
    h.setHolders([vscode(h, { status: 'busy' })])
    const job = handOff(h, false)
    await h.runner.tick()
    await h.runner.tick()
    expect(h.killed).toEqual([])
    expect(lastNotice(h, 'conflict')).toMatchObject({ state: 'open', holder: 'claude-vscode pid 999', busy: true })
    expect(await h.runner.takeover()).toBe(`#${job.id} takes the conversation over as soon as VS Code finishes its turn.`)
    expect(h.killed).toEqual([])
    h.setHolders([vscode(h)])
    await h.runner.tick()
    expect(h.killed).toEqual([999])
    expect(h.runner.launchSpec(job.id)!.argv.slice(1, 3)).toEqual(['--resume', SID])
  })

  test('only idle interactive windows opened before you asked can be closed', () => {
    const base: LiveSession = { pid: 1, sessionId: SID, kind: 'interactive', status: 'idle', startedAt: 100 }
    expect(canTakeOver({ takeoverAt: null }, [base])).toBe(false)
    expect(canTakeOver({ takeoverAt: 100 }, [base])).toBe(true)
    expect(canTakeOver({ takeoverAt: 100 }, [])).toBe(false)
    expect(canTakeOver({ takeoverAt: 100 }, [{ ...base, status: 'busy' }])).toBe(false)
    expect(canTakeOver({ takeoverAt: 100 }, [{ ...base, kind: 'background' }])).toBe(false)
    expect(canTakeOver({ takeoverAt: 99 }, [base])).toBe(false)
  })
})

describe('queue order', () => {
  test('several messages for one chat at the front keep the order you sent them', async () => {
    const h = setup()
    h.runner.setPaused(true)
    const other = h.runner.enqueue(h.spec({ prompt: 'other task' }))
    const sid = 'bbbbbbbb-1111-2222-3333-444444444444'
    const one = h.runner.enqueue(h.spec({ prompt: 'first', sessionPolicy: 'session', sessionId: sid, front: true }))
    const two = h.runner.enqueue(h.spec({ prompt: 'second', sessionPolicy: 'session', sessionId: sid, front: true }))
    const three = h.runner.enqueue(h.spec({ prompt: 'third', sessionPolicy: 'session', sessionId: sid, front: true }))
    const urgent = h.runner.enqueue(h.spec({ prompt: 'urgent', front: true }))
    expect(h.store.queued().map(j => j.id)).toEqual([urgent.id, one.id, two.id, three.id, other.id])
  })
})

describe('keeping in sync', () => {
  test("the Mac restarted mid-task: the conversation starts again by itself, once per 10 minutes", async () => {
    const h = setup()
    const j = await startJob(h, { plan: false })
    h.tmux.windows.delete(windowName(j.id)) // tmux and Claude went away with the reboot
    await h.runner.tick()
    const argv = h.runner.launchSpec(j.id)!.argv
    expect(argv.slice(1, 3)).toEqual(['--resume', j.sid])
    expect(argv.at(-1)).toBe('continue')
    expect(lastNotice(h, 'recovered').job.id).toBe(j.id)
    await h.runner.onHook('SessionStart', j.id, { session_id: j.sid })
    h.tmux.windows.delete(windowName(j.id))
    await h.runner.tick()
    expect(h.store.getJob(j.id)).toMatchObject({ status: 'held', error: 'its tmux window is gone' })
  })

  test('a chat taken from VS Code opens there again when the task ends', async () => {
    const h = setup()
    const sid = 'cccccccc-1111-2222-3333-444444444444'
    h.setHolders([{ pid: 999, sessionId: sid, entrypoint: 'claude-vscode', kind: 'interactive', status: 'idle', startedAt: h.now() - 60_000 }])
    const job = h.runner.enqueue(h.spec({ plan: false, sessionPolicy: 'session', sessionId: sid, takeover: true }))
    await h.runner.tick()
    expect(h.store.getJob(job.id)!.tookFrom).toBe('claude-vscode')
    await h.runner.onHook('SessionStart', job.id, { session_id: sid })
    await h.runner.onHook('UserPromptSubmit', job.id, { permission_mode: 'auto' })
    await finishTurn(h, { id: job.id, sid, window: h.tmux.windows.get(windowName(job.id))! })
    expect(h.store.getJob(job.id)!.status).toBe('done')
    expect(h.reopened).toEqual([sid])
  })

  test('typing into the running chat only while it is doing ordinary work', async () => {
    const h = setup()
    expect(await h.runner.typeIfFree('nope', 'hi')).toBeNull()
    const j = await startJob(h, { plan: false })
    expect(await h.runner.typeIfFree('another-chat', 'hi')).toBeNull()
    j.window.screen = 'Do you want to proceed?\n❯ 1. Yes'
    expect(await h.runner.typeIfFree(j.sid, 'hi')).toBeNull()
    j.window.screen = ''
    expect(await h.runner.typeIfFree(j.sid, 'also add tests')).toBe(j.id)
    expect(j.window.input).toEqual(['text:also add tests', 'Enter'])
  })

  test('typed just as its turn ends: the task goes on with it, and ends after that', async () => {
    const h = setup()
    const j = await startJob(h, { plan: false })
    expect(await h.runner.typeIfFree(j.sid, 'also add tests')).toBe(j.id)
    await h.runner.onHook('Stop', j.id, { permission_mode: 'auto', last_assistant_message: 'Done without tests.' })
    expect(h.store.getJob(j.id)!.phase).toBe('finishing')
    // Claude Code takes what was typed as the next turn.
    await h.runner.onHook('UserPromptSubmit', j.id, { permission_mode: 'auto' })
    expect(h.store.getJob(j.id)!.phase).toBe('working')
    h.advance(30_000)
    await h.runner.tick()
    expect(j.window.input).toEqual(['text:also add tests', 'Enter'])
    await h.runner.onHook('Stop', j.id, { permission_mode: 'auto', last_assistant_message: 'Done, with tests.' })
    h.advance(2_000)
    await h.runner.tick()
    expect(j.window.input.slice(2)).toEqual(['text:/exit', 'Enter'])
    j.window.dead = true
    await h.runner.tick()
    expect(h.store.getJob(j.id)).toMatchObject({ status: 'done', lastMessage: 'Done, with tests.' })
  })

  test('a prompt nobody sent from here doesn’t keep a finished task open', async () => {
    const h = setup()
    const j = await startJob(h, { plan: false })
    await h.runner.onHook('Stop', j.id, { permission_mode: 'auto', last_assistant_message: 'Done.' })
    await h.runner.onHook('UserPromptSubmit', j.id, { permission_mode: 'auto' })
    expect(h.store.getJob(j.id)!.phase).toBe('finishing')
  })
})

describe('ask mode', () => {
  test('a question runs read-only and ends when Claude has answered: no plan, no nudges', async () => {
    const h = setup()
    const job = h.runner.enqueue(h.spec({ plan: false, execMode: 'plan', prompt: 'What does the watcher do?' }))
    await h.runner.tick()
    const argv = h.runner.launchSpec(job.id)!.argv
    expect(argv[argv.indexOf('--permission-mode') + 1]).toBe('plan')
    const sid = h.store.getJob(job.id)!.sessionId!
    await h.runner.onHook('SessionStart', job.id, { session_id: sid, transcript_path: '/tmp/t.jsonl' })
    await h.runner.onHook('UserPromptSubmit', job.id, { permission_mode: 'plan' })
    expect(h.store.getJob(job.id)!.phase).toBe('working')
    expect(await h.runner.onHook('Stop', job.id, { permission_mode: 'plan', last_assistant_message: 'It watches your other chats.' })).toEqual({})
    expect(h.store.getJob(job.id)).toMatchObject({ phase: 'finishing', nudges: 0 })
  })

  test('if Claude presents a plan anyway, it is told to just answer', async () => {
    const h = setup()
    const job = h.runner.enqueue(h.spec({ plan: false, execMode: 'plan', prompt: 'How would you add X?' }))
    await h.runner.tick()
    const sid = h.store.getJob(job.id)!.sessionId!
    await h.runner.onHook('SessionStart', job.id, { session_id: sid })
    await h.runner.onHook('PermissionRequest', job.id, { tool_name: 'ExitPlanMode', tool_input: { plan: 'Step 1…' } })
    const w = h.tmux.windows.get(windowName(job.id))!
    w.screen = PLAN_SCREEN
    await h.runner.tick()
    expect(w.input).toEqual(['3']) // "Tell Claude what to change"
    await h.runner.tick()
    expect(w.input.at(-2)).toBe("text:This task is a question: answer it directly in your reply. Don't present a plan or change anything.")
    expect(h.notices.some(n => n.type === 'plan_approved')).toBe(false)
  })
})

describe('watching a task', () => {
  test('each tool call reaches apps as it starts and ends, in a line', async () => {
    const h = setup()
    const j = await startJob(h, { plan: false })
    const cwd = h.store.getJob(j.id)!.launchSpec!.cwd
    await h.runner.onHook('ToolStart', j.id, { tool_name: 'Bash', tool_input: { command: 'npm test -- --watch=false\nmore' }, cwd })
    await h.runner.onHook('PostToolUse', j.id, { tool_name: 'Edit', tool_input: { file_path: join(cwd, 'src', 'csv.ts') }, cwd })
    await h.runner.onHook('ToolStart', j.id, { tool_name: 'mcp__github__create_issue', tool_input: { title: 'Flaky test' } })
    expect(h.activity.map(a => [a.job, a.phase, a.tool, a.detail])).toEqual([
      [j.id, 'start', 'Bash', 'npm test -- --watch=false'],
      [j.id, 'end', 'Edit', 'src/csv.ts'],
      [j.id, 'start', 'github · create_issue', 'Flaky test'],
    ])
    // A tool starting is activity: the watchdog doesn't call the task stuck while tools run.
    expect(h.store.getJob(j.id)!.lastEventAt).toBe(h.now())
  })

  test('every tool start is hooked, asynchronously, apart from the question hook', () => {
    const h = setup()
    const job = h.runner.enqueue(h.spec())
    const settings = sessionSettings(job, h.config(), { hook: '/h', status: '/s' }) as { hooks: Record<string, { matcher?: string; hooks: { command: string; async?: boolean }[] }[]> }
    expect(settings.hooks.PreToolUse).toEqual([
      { matcher: 'AskUserQuestion', hooks: [expect.objectContaining({ command: "'/h' PreToolUse" })] },
      { hooks: [expect.objectContaining({ command: "'/h' ToolStart", async: true })] },
    ])
  })

  test('the status line keeps the running task’s context and cost', async () => {
    const h = setup()
    const j = await startJob(h, { plan: false })
    h.runner.onStatusline(j.id, { context_window: { used_percentage: 42.4 }, cost: { total_cost_usd: 0.31 } })
    expect(h.store.getJob(j.id)).toMatchObject({ contextPct: 42.4, costUsd: 0.31 })
    // Rounded the same: not written again.
    h.runner.onStatusline(j.id, { context_window: { used_percentage: 42.2 } })
    expect(h.store.getJob(j.id)!.contextPct).toBe(42.4)
    h.runner.onStatusline(j.id, { context_window: { used_percentage: 57 } })
    expect(h.store.getJob(j.id)!.contextPct).toBe(57)
  })
})

describe('steering from an app', () => {
  const npmTest = { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'npm test:*' }], behavior: 'allow', destination: 'localSettings' }

  test('a permission offers Claude Code’s own rule; allowing with it hands the rule back', async () => {
    const h = setup()
    const j = await startJob(h, { plan: false })
    const asked = h.runner.onHook('PermissionRequest', j.id, {
      tool_name: 'Bash',
      tool_input: { command: 'npm test -- --watch=false' },
      permission_suggestions: [npmTest, { type: 'setMode', mode: 'bypassPermissions', destination: 'session' }],
    })
    await Bun.sleep(0)
    const notice = lastNotice(h, 'permission')
    expect(notice.suggestions).toEqual(['Always allow commands starting with npm test in this project'])
    expect(notice.allowedBefore).toBe(0)
    expect(h.runner.answer(notice.code, 'allow', null, { rule: 0 })).toContain('Approved')
    expect(await asked).toEqual({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow', updatedPermissions: [npmTest] } } })
  })

  test('the same request again says how often it was allowed', async () => {
    const h = setup()
    const j = await startJob(h, { plan: false })
    for (let i = 0; i < 3; i++) {
      const asked = h.runner.onHook('PermissionRequest', j.id, { tool_name: 'Bash', tool_input: { command: 'npm test' } })
      await Bun.sleep(0)
      const notice = lastNotice(h, 'permission')
      expect(notice.allowedBefore).toBe(i)
      h.runner.answer(notice.code, 'allow', null)
      expect(await asked).toEqual({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } })
    }
  })

  test('approving a plan with a mode works on in that mode; a revised plan keeps the one before', async () => {
    const h = setup()
    const j = await startJob(h, { review: true })
    await h.runner.onHook('PermissionRequest', j.id, { tool_name: 'ExitPlanMode', permission_mode: 'plan', tool_input: { plan: 'First plan' } })
    await h.runner.onHook('PermissionRequest', j.id, { tool_name: 'ExitPlanMode', permission_mode: 'plan', tool_input: { plan: 'Second plan' } })
    expect(h.store.getJob(j.id)).toMatchObject({ planText: 'Second plan', planVersions: [{ at: h.now(), text: 'First plan' }] })
    j.window.screen = PLAN_SCREEN
    await h.runner.tick()
    const review = lastNotice(h, 'plan_review')
    h.runner.answer(review.code, 'allow', null, { mode: 'acceptEdits' })
    expect(h.store.getJob(j.id)!.execMode).toBe('acceptEdits')
    await h.runner.tick()
    // The dialog has no "accept edits" option: approve with manual edits, then switch.
    expect(j.window.input).toEqual(['2'])
  })

  test('a task scheduled for later keeps its place while the next one runs', async () => {
    const h = setup()
    const later = h.runner.enqueue({ ...h.spec({ plan: false, prompt: 'Later' }), notBefore: h.now() + 3_600_000 })
    const now = h.runner.enqueue(h.spec({ plan: false, prompt: 'Now' }))
    await h.runner.tick()
    expect(h.store.getJob(now.id)!.status).toBe('running')
    expect(h.store.getJob(later.id)!.status).toBe('queued')
  })

  test('a task waiting on another starts after it, and is dropped if that one fails', async () => {
    const h = setup()
    const first = await startJob(h, { plan: false })
    const second = h.runner.enqueue({ ...h.spec({ plan: false, prompt: 'Then this' }), afterJob: first.id })
    await finishTurn(h, first)
    await h.runner.tick()
    expect(h.store.getJob(second.id)!.status).toBe('running')

    const h2 = setup()
    const a = await startJob(h2, { plan: false })
    const b = h2.runner.enqueue({ ...h2.spec({ plan: false }), afterJob: a.id })
    await h2.runner.skip()
    await h2.runner.tick()
    expect(h2.store.getJob(b.id)).toMatchObject({ status: 'cancelled', error: expect.stringContaining(`#${a.id} was cancelled`) })
    expect(lastNotice(h2, 'failed').job.id).toBe(b.id)
  })

  test('a daily task queues its next run when it ends', async () => {
    const h = setup()
    const j = await startJob(h, { plan: false, prompt: 'Nightly tests' })
    h.store.updateJob(j.id, { repeatDaily: 2 * 60 })
    await finishTurn(h, j)
    const next = h.store.queued().find(x => x.prompt === 'Nightly tests')!
    expect(next.repeatDaily).toBe(120)
    const at = new Date(next.notBefore!)
    expect([at.getHours(), at.getMinutes()]).toEqual([2, 0])
    expect(next.notBefore! > h.now() && next.notBefore! <= h.now() + 86_400_000).toBe(true)
  })

  test('a time limit stops the task when it’s used up; continuing lifts it', async () => {
    const h = setup()
    const j = await startJob(h, { plan: false })
    h.store.updateJob(j.id, { maxMinutes: 1 })
    for (let i = 0; i < 7; i++) {
      h.advance(10_000)
      await h.runner.onHook('PostToolUse', j.id, { tool_name: 'Bash', tool_input: { command: 'ls' } })
      await h.runner.tick()
    }
    expect(h.store.getJob(j.id)).toMatchObject({ status: 'held', holdReason: 'it worked 1 minute, its time limit' })
    expect(j.window.input).toContain('Escape')
    await h.runner.go()
    expect(h.store.getJob(j.id)!.maxMinutes).toBeNull()
  })
})

describe('attachments', () => {
  test('the first launch names them and lets the session read the uploads folder; a restart doesn’t repeat them', async () => {
    const h = setup()
    const job = h.runner.enqueue({ ...h.spec({ plan: false, prompt: 'Why does it crash?' }), attachments: ['/tmp/cqhome/uploads/2026-10-16/ab-crash.png'] })
    await h.runner.tick()
    const argv = h.runner.launchSpec(job.id)!.argv
    expect(argv.at(-1)).toBe('Why does it crash?\n\nAttached (read it):\n- /tmp/cqhome/uploads/2026-10-16/ab-crash.png')
    // Through settings, not --add-dir: that stops at a prompt with "No, exit" selected (Nov 19, #246–#253).
    expect(argv).not.toContain('--add-dir')
    expect(JSON.parse(h.files.get(settingsFile(job.id))!).permissions).toEqual({ additionalDirectories: ['/tmp/cqhome/uploads'] })
  })

  test('a task without attachments gets no extra folders', async () => {
    const h = setup()
    const job = h.runner.enqueue(h.spec({ plan: false }))
    await h.runner.tick()
    expect(JSON.parse(h.files.get(settingsFile(job.id))!).permissions).toBeUndefined()
  })
})

describe('add-folder prompt', () => {
  const uploadsScreen = ADD_DIR_SCREEN.replace('/Users/me/.afterhours/uploads', '/tmp/cqhome/uploads')
  const yes = (screen: string) => screen.replace(' ❯ No, exit', '   No, exit').replace('   Yes, add it', ' ❯ Yes, add it')

  test('accepted for the uploads folder: Down, check focus, Enter', async () => {
    const h = setup()
    const job = h.runner.enqueue(h.spec({ plan: false }))
    await h.runner.tick()
    const w = h.tmux.windows.get(windowName(job.id))!
    w.screen = uploadsScreen
    await h.runner.tick()
    expect(w.input).toEqual(['Down'])
    w.screen = yes(uploadsScreen)
    await h.runner.tick()
    expect(w.input).toEqual(['Down', 'Enter'])
    expect(h.logs.some(l => l.includes("accepted Claude's add-folder prompt for /tmp/cqhome/uploads"))).toBe(true)
    expect(h.store.getJob(job.id)!.status).toBe('running')
  })

  test('any other folder is asked about, without pressing anything; allowing it picks "Yes, add it"', async () => {
    const h = setup()
    const job = h.runner.enqueue(h.spec({ plan: false }))
    await h.runner.tick()
    const w = h.tmux.windows.get(windowName(job.id))!
    playMenu(w, ADD_DIR_SCREEN)
    await h.runner.tick()
    await h.runner.tick()
    expect(w.input).toEqual([])
    const n = lastNotice(h, 'question')
    expect(n.prompt).toMatchObject({ title: 'Adding a new directory:', fallback: null })
    expect(n.questions[0]!.question).toContain('/Users/me/.afterhours/uploads')
    h.runner.answer(n.code, 'answer', '2')
    await h.runner.tick()
    expect(w.input).toEqual(['Down', 'Enter'])
  })
})

/** Claude's side of a menu: arrows move the highlight, Enter closes it (then the screen shows `after`). */
function playMenu(w: FakeWindow, screen: string, after = '✻ Working…'): void {
  w.screen = screen
  w.onKey = key => {
    const lines = w.screen.split('\n')
    const at = lines.findIndex(l => /^\s*❯/.test(l))
    if (key === 'Enter' || key === 'Escape') {
      w.screen = after
      w.onKey = undefined
      return
    }
    const step = key === 'Down' ? 1 : key === 'Up' ? -1 : 0
    const column = lines[at]!.indexOf('❯')
    const option = (l: string | undefined) => l !== undefined && l.slice(0, column + 2).trim() === '' && l[column + 2] !== undefined && l[column + 2] !== ' '
    let to = at + step
    while (to > 0 && to < lines.length && !option(lines[to]) && lines[to]!.trim() !== '') to += step
    if (step === 0 || !option(lines[to])) return
    lines[at] = lines[at]!.replace('❯', ' ')
    lines[to] = `${lines[to]!.slice(0, column)}❯${lines[to]!.slice(column + 1)}`
    w.screen = lines.join('\n')
  }
}

describe("a menu in Claude's terminal", () => {
  /** A task whose Claude opens at a menu, asked about. */
  async function atMenu(screen = CHROME_SCREEN) {
    const h = setup()
    const job = h.runner.enqueue(h.spec({ plan: false }))
    await h.runner.tick()
    const w = h.tmux.windows.get(windowName(job.id))!
    playMenu(w, screen)
    await h.runner.tick()
    await h.runner.tick()
    return { h, id: job.id, w, n: lastNotice(h, 'question') }
  }
  const asks = (h: Harness) => h.notices.filter(n => n.type === 'question').length

  test('repro #326: asked within two looks, once, with its options; not "didn\'t start"', async () => {
    const { h, id, w, n } = await atMenu()
    expect(n).toMatchObject({ minutes: 15, prompt: { title: 'Claude in Chrome extension detected', fallback: 'No, keep browser tools off' } })
    expect(n.questions[0]!.options!.map(o => o.label)).toEqual(['No, keep browser tools off', 'Yes, use my browser'])
    for (let i = 0; i < 10; i++) {
      h.advance(60_000)
      await h.runner.tick()
    }
    expect(asks(h)).toBe(1)
    expect(h.store.getJob(id)).toMatchObject({ status: 'running', stalledAt: null })
    expect(h.notices.some(x => x.type === 'stalled' || x.type === 'held')).toBe(false)
    expect(w.input).toEqual([])
  })

  test('your pick is pressed with the arrows, then Enter, and the launch limit starts over', async () => {
    const { h, id, w, n } = await atMenu()
    h.advance(10 * 60_000)
    // As the apps and the bot send it.
    expect(h.runner.answer(n.code, 'answer', `"${n.questions[0]!.question}" → Yes, use my browser`)).toBe(`Picking “Yes, use my browser” in #${id}.`)
    await h.runner.tick()
    expect(w.input).toEqual(['Down', 'Enter'])
    expect(h.store.getApproval(n.code)).toMatchObject({ status: 'answered', answer: 'Yes, use my browser' })
    h.advance(60_000)
    await h.runner.tick()
    expect(h.store.getJob(id)!.status).toBe('running')
    expect(asks(h)).toBe(1)
  })

  test('the highlighted option needs only Enter; so does "press Enter to continue"', async () => {
    const a = await atMenu()
    a.h.runner.answer(a.n.code, 'answer', '1')
    await a.h.runner.tick()
    expect(a.w.input).toEqual(['Enter'])
    const b = await atMenu(CONTINUE_SCREEN)
    b.h.runner.answer(b.n.code, 'answer', 'Continue')
    await b.h.runner.tick()
    expect(b.w.input).toEqual(['Enter'])
  })

  test('an answer that is none of its options is refused, and it stays open', async () => {
    const { h, w, n } = await atMenu()
    expect(h.runner.answer(n.code, 'answer', 'maybe')).toBe("That isn't one of its options. Pick one: 1. No, keep browser tools off · 2. Yes, use my browser")
    await h.runner.tick()
    expect(h.store.getApproval(n.code)!.status).toBe('pending')
    expect(w.input).toEqual([])
    // Text sent to the task is your pick too, never typed into the menu.
    expect(await h.runner.say('yes')).toContain('Picking “Yes, use my browser”')
  })

  test('nothing is pressed when the menu changed first: the new one is asked about', async () => {
    const { h, w, n } = await atMenu()
    h.runner.answer(n.code, 'answer', '2')
    playMenu(w, NUMBERED_SCREEN)
    await h.runner.tick()
    await h.runner.tick()
    await h.runner.tick()
    expect(w.input).toEqual([])
    expect(lastNotice(h, 'question').prompt!.title).toBe('New MCP server found in .mcp.json: linear')
    // It changes under an arrow: no Enter on what you didn't see.
    h.runner.answer(lastNotice(h, 'question').code, 'answer', '2')
    w.onKey = () => {
      w.screen = ADD_DIR_SCREEN
    }
    await h.runner.tick()
    expect(w.input).toEqual(['Down'])
  })

  test('answered on the machine: the request closes and the task carries on', async () => {
    const { h, id, w, n } = await atMenu()
    w.screen = '✻ Working…'
    await h.runner.tick()
    expect(h.store.getApproval(n.code)!.status).toBe('pending') // once can be a half-drawn screen
    await h.runner.tick()
    expect(h.store.getApproval(n.code)!.status).toBe('expired')
    expect(h.store.getJob(id)!.status).toBe('running')
    expect(w.input).toEqual([])
  })

  test('nobody answers in time: the highlighted option is picked, and you are told', async () => {
    const { h, id, w, n } = await atMenu()
    h.advance(16 * 60_000)
    await h.runner.tick()
    await h.runner.tick()
    expect(w.input).toEqual(['Enter'])
    expect(lastNotice(h, 'prompt_default')).toMatchObject({ title: 'Claude in Chrome extension detected', picked: 'No, keep browser tools off' })
    expect(h.store.getApproval(n.code)!.status).toBe('expired')
    expect(h.store.getJob(id)!.status).toBe('running')
  })

  test('one that gives something away is never picked for you: the task pauses, and your answer still works', async () => {
    const { h, id, w, n } = await atMenu(ADD_DIR_SCREEN)
    h.advance(16 * 60_000)
    await h.runner.tick()
    expect(h.store.getJob(id)!.status).toBe('held')
    expect(lastNotice(h, 'held').reason).toContain('waiting for your answer')
    h.advance(8 * 3600_000)
    await h.runner.tick()
    expect(w.input).toEqual([])
    expect(await h.runner.go(id)).toContain('waiting for your answer')
    h.runner.answer(n.code, 'answer', 'yes')
    await h.runner.tick()
    expect(w.input).toEqual(['Down', 'Enter'])
    expect(h.store.getJob(id)).toMatchObject({ status: 'running', holdReason: null })
    expect(asks(h)).toBe(1)
  })

  test('folder trust pauses the same way, and Trust still works hours later', async () => {
    const h = setup()
    const job = h.runner.enqueue(h.spec({ plan: false }))
    await h.runner.tick()
    const w = h.tmux.windows.get(windowName(job.id))!
    playMenu(w, TRUST_SCREEN)
    await h.runner.tick()
    h.advance(16 * 60_000)
    await h.runner.tick()
    await h.runner.tick()
    expect(h.store.getJob(job.id)!.status).toBe('held')
    expect(h.notices.filter(n => n.type === 'held')).toHaveLength(1)
    expect(asks(h)).toBe(0)
    h.runner.answer(lastNotice(h, 'trust').code, 'allow', null)
    await h.runner.tick()
    await h.runner.tick()
    expect(w.input).toEqual(['Down', 'Enter'])
    expect(h.store.getJob(job.id)!.status).toBe('running')
  })

  test('one that opens mid-task is asked about once the task goes quiet, not while something else is asked', async () => {
    const h = setup()
    const j = await startJob(h, { plan: false })
    playMenu(j.window, NUMBERED_SCREEN)
    await h.runner.tick()
    await h.runner.tick()
    expect(asks(h)).toBe(0)
    h.advance(11_000)
    await h.runner.tick()
    await h.runner.tick()
    expect(asks(h)).toBe(1)
    h.runner.answer(lastNotice(h, 'question').code, 'answer', '2')
    await h.runner.tick()
    expect(j.window.input).toEqual(['Down', 'Enter'])

    const other = setup()
    const k = await startJob(other, { plan: false })
    playMenu(k.window, NUMBERED_SCREEN)
    other.store.addApproval('perma', k.id, 'permission', { tool: 'Bash' }, other.now())
    other.advance(11_000)
    await other.runner.tick()
    await other.runner.tick()
    expect(asks(other)).toBe(0)
  })

  test("an MCP server's input form that isn't a menu pauses the task, saying so", async () => {
    const h = setup()
    const j = await startJob(h, { plan: false })
    j.window.screen = 'linear asks for your workspace name:\n> '
    await h.runner.onHook('Notification', j.id, { notification_type: 'elicitation_dialog', message: 'Workspace name' })
    h.advance(21_000)
    await h.runner.tick()
    expect(lastNotice(h, 'held').reason).toBe('an MCP server is asking for input: Workspace name')
  })

  test('the engine restarts: the same request still answers it, and other requests expire', async () => {
    const { h, id, n } = await atMenu()
    h.store.addApproval('perma', id, 'permission', { tool: 'Bash' }, h.now())
    h.store.expirePendingApprovals(h.now())
    expect(h.store.getApproval('perma')!.status).toBe('expired')
    expect(h.store.getApproval(n.code)!.status).toBe('pending')
    ;(h.runner as unknown as { runtimes: Map<number, unknown> }).runtimes.clear()
    await h.runner.tick()
    await h.runner.tick()
    expect(asks(h)).toBe(1)
    h.runner.answer(n.code, 'answer', '2')
    await h.runner.tick()
    expect(h.tmux.windows.get(windowName(id))!.input).toEqual(['Down', 'Enter'])
  })

  test('Kill and Retry close the request', async () => {
    const a = await atMenu()
    await a.h.runner.kill(a.id)
    expect(a.h.store.getApproval(a.n.code)!.status).toBe('expired')
    const b = await atMenu()
    b.w.dead = true
    await b.h.runner.tick()
    expect(b.h.store.getApproval(b.n.code)!.status).toBe('expired')
  })
})

describe('keys', () => {
  test('Enter is refused while "No, exit" is selected; other keys go through and are logged', async () => {
    const h = setup()
    const j = await startJob(h, { plan: false })
    j.window.screen = ADD_DIR_SCREEN
    const reply = await h.runner.keys(['Down', 'Enter'], j.id, 'iPhone')
    expect(j.window.input).toEqual(['Down'])
    expect(reply).toContain('Pressed Down, but not Enter')
    expect(h.logs).toContain(`#${j.id}: pressed Down (not Enter: "No, exit" is selected) (from iPhone)`)
    j.window.screen = ADD_DIR_SCREEN.replace(' ❯ No, exit', '   No, exit').replace('   Yes, add it', ' ❯ Yes, add it')
    expect(await h.runner.keys(['Enter'], j.id, 'Telegram')).toBe(`Pressed Enter in #${j.id}.`)
    expect(j.window.input).toEqual(['Down', 'Enter'])
    expect(h.logs).toContain(`#${j.id}: pressed Enter (from Telegram)`)
  })
})

describe('projects side by side, one project in order', () => {
  /** A harness with a second project folder next to the first. */
  function two(opts: { gitRepo?: boolean } = {}) {
    const h = setup({}, opts)
    const other = mkdtempSync(join(tmpdir(), 'cq-run-b-'))
    return { h, other }
  }
  /** Queues a task and ticks until it has started (one start per tick). */
  const start = async (h: Harness, over: Partial<JobSpec> = {}) => {
    const job = h.runner.enqueue(h.spec({ plan: false, ...over }))
    await h.runner.tick()
    return job
  }
  const statuses = (h: Harness, ...ids: number[]) => ids.map(id => h.store.getJob(id)!.status)

  test('every project’s first task starts, however many there are; an old `parallel` in the config changes nothing', async () => {
    const h = setup()
    Object.assign(h.config(), { parallel: 1 })
    const jobs = [await start(h)]
    for (let i = 0; i < 4; i++) jobs.push(await start(h, { projectDir: mkdtempSync(join(tmpdir(), 'cq-run-n-')) }))
    expect(statuses(h, ...jobs.map(j => j.id))).toEqual(Array(5).fill('running'))
    expect(h.runner.waits().size).toBe(0)
  })

  test('two folders run side by side, each with its own window, hooks and Stop', async () => {
    const { h, other } = two()
    const a = await start(h)
    const b = await start(h, { projectDir: other })
    expect(statuses(h, a.id, b.id)).toEqual(['running', 'running'])
    expect([...h.tmux.windows.keys()]).toEqual([windowName(a.id), windowName(b.id)])
    expect(h.store.running().map(j => j.id)).toEqual([a.id, b.id])
    // Their hooks are their own.
    for (const j of [a, b]) {
      const sid = h.store.getJob(j.id)!.sessionId!
      await h.runner.onHook('SessionStart', j.id, { session_id: sid, transcript_path: `/tmp/${j.id}.jsonl` })
      await h.runner.onHook('UserPromptSubmit', j.id, { session_id: sid, permission_mode: 'auto' })
    }
    // Stop by number holds only that one; with none given, the one that started last.
    await h.runner.stop(a.id)
    expect(statuses(h, a.id, b.id)).toEqual(['held', 'running'])
    await h.runner.go(a.id)
    expect(statuses(h, a.id, b.id)).toEqual(['running', 'running'])
    await h.runner.stop()
    expect(statuses(h, a.id, b.id)).toEqual(['running', 'held'])
    // Kill ends one and leaves the other.
    await h.runner.kill(b.id)
    expect(statuses(h, a.id, b.id)).toEqual(['running', 'cancelled'])
    expect(h.tmux.windows.has(windowName(a.id))).toBe(true)
    expect(h.tmux.windows.has(windowName(b.id))).toBe(false)
  })

  test('both finish on their own, and the queue moves on', async () => {
    const { h, other } = two()
    const a = await start(h)
    const b = await start(h, { projectDir: other })
    const c = h.runner.enqueue(h.spec({ plan: false, prompt: 'third' }))
    for (const j of [a, b]) await h.runner.onHook('Stop', j.id, { permission_mode: 'auto', last_assistant_message: `done ${j.id}` })
    h.advance(2000)
    await h.runner.tick()
    for (const j of [a, b]) h.tmux.windows.get(windowName(j.id))!.dead = true
    await h.runner.tick()
    expect(statuses(h, a.id, b.id)).toEqual(['done', 'done'])
    await h.runner.tick()
    expect(h.store.getJob(c.id)!.status).toBe('running')
  })

  test('one project runs in the order of its queue: in place or on its own branch, nothing overtakes; only answering runs beside', async () => {
    const { h, other } = two({ gitRepo: true })
    mkdirSync(join(h.project, '.git'), { recursive: true })
    const a = await start(h, { isolate: true, sessionPolicy: 'new' })
    expect(h.store.getJob(a.id)!.workDir).toContain('afterhours-')
    const branch = await start(h, { isolate: true, sessionPolicy: 'new' })
    const inPlace = await start(h, { isolate: false, sessionPolicy: 'new' })
    expect(statuses(h, a.id, branch.id, inPlace.id)).toEqual(['running', 'queued', 'queued'])
    // Each says which one it's after: the last before it in the project.
    const elsewhere = h.runner.enqueue(h.spec({ plan: false, projectDir: other }))
    expect([...h.runner.waits()]).toEqual([
      [branch.id, { job: a.id, why: 'project' }],
      [inPlace.id, { job: branch.id, why: 'project' }],
    ])
    const ask = h.runner.enqueue(h.spec({ plan: false, execMode: 'plan', sessionPolicy: 'new', prompt: 'what does it do?' }))
    await h.runner.tick()
    await h.runner.tick()
    expect(statuses(h, elsewhere.id, ask.id, branch.id, inPlace.id)).toEqual(['running', 'running', 'queued', 'queued'])
    // One leaves, the next one in line starts, and only that one.
    await h.runner.kill(a.id)
    await h.runner.tick()
    await h.runner.tick()
    expect(statuses(h, branch.id, inPlace.id)).toEqual(['running', 'queued'])
  })

  test('with stacking off, tasks on branches of their own run side by side in one project; in place still waits', async () => {
    const { h } = two({ gitRepo: true })
    h.setConfig({ stack: false })
    mkdirSync(join(h.project, '.git'), { recursive: true })
    const own = { isolate: true, sessionPolicy: 'new' as const }
    const [a, b] = [await start(h, own), await start(h, own)]
    const c = await start(h, { isolate: false, sessionPolicy: 'new' })
    const d = await start(h, { isolate: false, sessionPolicy: 'new' })
    expect(statuses(h, a.id, b.id, c.id, d.id)).toEqual(['running', 'running', 'running', 'queued'])
  })

  test('one project: a folder inside another, or two folders of one git repo; siblings are two', () => {
    const { h, other } = two()
    const running = h.runner.enqueue(h.spec({ plan: false, projectDir: join(other, 'app') }))
    const asRunning = { ...running, status: 'running' as const, launchSpec: { cwd: join(other, 'app'), argv: [] } }
    const inside = h.runner.enqueue(h.spec({ plan: false, projectDir: join(other, 'app', 'web') }))
    const sibling = h.runner.enqueue(h.spec({ plan: false, projectDir: join(other, 'desktop') }))
    expect(h.runner.collision(inside, [asRunning])).toEqual({ job: running.id, why: 'project' })
    expect(h.runner.collision(sibling, [asRunning])).toBeNull()
    mkdirSync(join(other, '.git'))
    expect(h.runner.collision(sibling, [asRunning])).toEqual({ job: running.id, why: 'project' })
  })

  test('a task on hold or for later lets the next one in its project pass; a paused running one holds only its project', async () => {
    const { h, other } = two()
    const held = h.runner.enqueue(h.spec({ plan: false }))
    h.store.updateJob(held.id, { onHold: true })
    const later = h.runner.enqueue(h.spec({ plan: false, notBefore: Date.now() + 100 * 3_600_000 }))
    const a = await start(h)
    expect(statuses(h, held.id, later.id, a.id)).toEqual(['queued', 'queued', 'running'])
    await h.runner.stop(a.id)
    const [same, elsewhere] = [await start(h), await start(h, { projectDir: other })]
    expect(statuses(h, a.id, same.id, elsewhere.id)).toEqual(['held', 'queued', 'running'])
  })

  test('told to follow a task in another project, it waits for that one, and its own project goes on', async () => {
    const { h, other } = two()
    const a = await start(h)
    const follows = await start(h, { projectDir: other, afterJob: a.id })
    expect(h.runner.waits().get(follows.id)).toEqual({ job: a.id, why: 'after' })
    const passes = await start(h, { projectDir: other })
    expect(statuses(h, a.id, follows.id, passes.id)).toEqual(['running', 'queued', 'running'])
  })

  test('never two tasks in one conversation', async () => {
    const { h, other } = two()
    const a = await start(h, { projectDir: other })
    const sid = h.store.getJob(a.id)!.sessionId!
    // A follow-up in the same conversation, even from another folder, waits.
    const follow = h.runner.enqueue(h.spec({ plan: false, sessionId: sid, sessionPolicy: 'session', projectDir: h.project }))
    expect(h.runner.collision(follow, [h.store.getJob(a.id)!])).toEqual({ job: a.id, why: 'conversation' })
    await h.runner.tick()
    expect(h.store.getJob(follow.id)!.status).toBe('queued')
  })

  test('a later task in another folder passes one that has to wait', async () => {
    const { h, other } = two()
    const a = await start(h)
    const waits = await start(h) // same folder, in place
    const passes = await start(h, { projectDir: other })
    expect(statuses(h, a.id, waits.id, passes.id)).toEqual(['running', 'queued', 'running'])
  })

  test('a usage limit stops everything from starting', async () => {
    const { h, other } = two()
    const a = await start(h)
    h.store.updateJob(a.id, { phase: 'limited' })
    const b = await start(h, { projectDir: other })
    expect(h.store.getJob(b.id)!.status).toBe('queued')
  })

  test('a typed message goes into the running task that has that conversation', async () => {
    const { h, other } = two()
    const a = await start(h)
    const b = await start(h, { projectDir: other })
    for (const j of [a, b]) {
      const sid = h.store.getJob(j.id)!.sessionId!
      await h.runner.onHook('SessionStart', j.id, { session_id: sid, transcript_path: `/tmp/${j.id}.jsonl` })
      await h.runner.onHook('UserPromptSubmit', j.id, { session_id: sid, permission_mode: 'auto' })
    }
    const sidB = h.store.getJob(b.id)!.sessionId!
    expect(await h.runner.typeIfFree(sidB, 'also cache it')).toBe(b.id)
    expect(h.tmux.windows.get(windowName(b.id))!.input).toContain('text:also cache it')
    expect(h.tmux.windows.get(windowName(a.id))!.input).not.toContain('text:also cache it')
    expect(await h.runner.say('and a test', a.id)).toBe(`Typed into #${a.id}.`)
    expect(await h.runner.say('x', 999)).toBe("#999 isn't running.")
  })
})

describe("a model's own limit", () => {
  const FABLE = "You've hit your Fable limit · resets 11am"
  const modelOf = (h: Harness, id: number) => {
    const argv = h.runner.launchSpec(id)!.argv
    return argv[argv.indexOf('--model') + 1]
  }

  test('the task carries on with another model at once; nothing else waits', async () => {
    const h = setup()
    const j = await startJob(h, { plan: false, model: 'fable' })
    await h.runner.onHook('StopFailure', j.id, { error: 'rate_limit', last_assistant_message: FABLE })
    expect(lastNotice(h, 'model_switched')).toMatchObject({ from: 'fable', to: 'sonnet' })
    expect(h.notices.some(n => n.type === 'limit')).toBe(false)
    expect(h.runner.limits().blockedUntil ?? null).toBeNull()
    expect(h.runner.limits().models?.fable).toBeGreaterThan(h.now())

    await h.runner.tick()
    expect(h.store.getJob(j.id)).toMatchObject({ model: 'sonnet', launches: 2 })
    const argv = h.runner.launchSpec(j.id)!.argv
    expect(argv.slice(1, 3)).toEqual(['--resume', j.sid])
    expect(modelOf(h, j.id)).toBe('sonnet')
  })

  test('a queued task asking for that model starts on another', async () => {
    const h = setup()
    h.store.kvSet('limits', { models: { fable: h.now() + 3600_000 } })
    const job = h.runner.enqueue(h.spec({ plan: false, model: 'fable' }))
    await h.runner.tick()
    expect(h.store.getJob(job.id)).toMatchObject({ status: 'running', model: 'sonnet' })
    expect(modelOf(h, job.id)).toBe('sonnet')
    expect(lastNotice(h, 'model_switched')).toMatchObject({ from: 'fable', to: 'sonnet' })
  })

  test('plan with one model, work with another: only the one at its limit moves', async () => {
    const h = setup()
    h.store.kvSet('limits', { models: { fable: h.now() + 3600_000 } })
    const job = h.runner.enqueue(h.spec({ plan: true, model: 'fable', workModel: 'haiku' }))
    await h.runner.tick()
    // The plan's model goes to the task's other one; the work model stays.
    expect(h.store.getJob(job.id)).toMatchObject({ model: 'haiku', workModel: null })
  })

  test('every model at its limit: it waits for the reset as before', async () => {
    const h = setup()
    h.store.kvSet('limits', { models: { sonnet: h.now() + 3600_000, opus: h.now() + 3600_000, haiku: h.now() + 3600_000 } })
    const j = await startJob(h, { plan: false, model: 'fable' })
    await h.runner.onHook('StopFailure', j.id, { error: 'rate_limit', last_assistant_message: FABLE })
    expect(h.store.getJob(j.id)).toMatchObject({ phase: 'limited', model: 'fable' })
    expect(lastNotice(h, 'limit').window).toBe('model:fable')
  })
})

describe('giving a chat back to VS Code', () => {
  test('a very long conversation is left for you to open there', async () => {
    const h = setup()
    const sid = 'dddddddd-1111-2222-3333-444444444444'
    const j = await startJob(h, { plan: false, sessionPolicy: 'session', sessionId: sid })
    const transcript = join(h.project, 'long.jsonl')
    writeFileSync(transcript, Buffer.alloc(6 * 1_048_576, 120))
    h.store.updateJob(j.id, { tookFrom: 'claude-vscode', transcriptPath: transcript })
    await h.runner.kill(j.id)
    expect(h.reopened).toEqual([])
    expect(h.logs.some(l => l.includes(`not opening chat ${sid} in VS Code again (6 MB`))).toBe(true)
  })
})

describe('a conversation that was never saved', () => {
  test('nothing to resume: it starts as a new conversation with that id (tasks #303-#305)', async () => {
    const sid = '29a8aa25-4953-4507-84c2-b76e91b9fa95'
    const h = setup({}, { saved: id => id !== sid })
    const job = h.runner.enqueue(h.spec({ plan: false, sessionPolicy: 'session', sessionId: sid }))
    await h.runner.tick()
    const argv = h.runner.launchSpec(job.id)!.argv
    expect(argv).not.toContain('--resume')
    expect(argv.slice(1, 3)).toEqual(['--session-id', sid])
    expect(h.logs.some(l => l.includes(`conversation ${sid} was never saved; starting it`))).toBe(true)
  })

  test('a saved one is resumed as before', async () => {
    const sid = 'eeeeeeee-1111-2222-3333-444444444444'
    const h = setup({}, { saved: () => true })
    const job = h.runner.enqueue(h.spec({ plan: false, sessionPolicy: 'session', sessionId: sid }))
    await h.runner.tick()
    expect(h.runner.launchSpec(job.id)!.argv.slice(1, 3)).toEqual(['--resume', sid])
  })

  test('its old name can go before Claude Code reads it; a new one has none', async () => {
    const sid = 'eeeeeeee-1111-2222-3333-444444444444'
    const resumed: string[] = []
    const h = setup({}, { resuming: id => resumed.push(id) })
    h.runner.enqueue(h.spec({ plan: false, sessionPolicy: 'session', sessionId: sid }))
    await h.runner.tick()
    expect(resumed).toEqual([sid])
    const fresh = setup({}, { resuming: id => resumed.push(id) })
    fresh.runner.enqueue(fresh.spec({ plan: false }))
    await fresh.runner.tick()
    expect(resumed).toEqual([sid])
  })

  test("Claude Code's theme picker before it starts: Enter keeps the selected theme", async () => {
    const h = setup()
    const job = h.runner.enqueue(h.spec({ plan: false }))
    await h.runner.tick()
    const w = h.tmux.windows.get(windowName(job.id))!
    w.screen = THEME_SCREEN
    await h.runner.tick()
    expect(w.input).toContain('Enter')
    expect(h.logs.some(l => l.includes('asked for a theme'))).toBe(true)
  })
})

describe('a chat open in VS Code', () => {
  for (const status of ['idle', 'busy']) {
    test(`is closed there and continued here, without asking (${status})`, async () => {
      const h = setup()
      const first = await startJob(h, { plan: false })
      await finishTurn(h, first)
      h.setHolders([{ pid: 999, sessionId: first.sid, entrypoint: 'claude-vscode', status }])
      const second = h.runner.enqueue(h.spec({ plan: false, prompt: 'next' }))
      await h.runner.tick()
      expect(h.notices.some(n => n.type === 'conflict')).toBe(false)
      expect(lastNotice(h, 'took_over').where).toBe('VS Code')
      expect(h.killed).toContain(999)
      expect(h.store.getJob(second.id)).toMatchObject({ status: 'running', tookFrom: 'claude-vscode' })
      expect(h.runner.launchSpec(second.id)!.argv.slice(1, 3)).toEqual(['--resume', first.sid])
    })
  }

  test('a chat open in a terminal still asks', async () => {
    const h = setup()
    const first = await startJob(h, { plan: false })
    await finishTurn(h, first)
    h.setHolders([{ pid: 998, sessionId: first.sid, entrypoint: 'cli', status: 'idle' }])
    const second = h.runner.enqueue(h.spec({ plan: false, prompt: 'next' }))
    await h.runner.tick()
    expect(h.store.getJob(second.id)).toMatchObject({ status: 'held', holdReason: 'conflict' })
  })
})

describe('retry', () => {
  test('a failed task that ended runs again next, in its conversation; one that worked is not retried', async () => {
    const h = setup()
    const j = await startJob(h, { plan: false, model: 'opus' })
    h.store.updateJob(j.id, { status: 'failed', finishedAt: h.now(), error: 'Claude exited (code 1)' })
    h.runner.enqueue(h.spec({ plan: false, prompt: 'later' }))
    const r = await h.runner.retry(j.id, 'Telegram')
    expect(r).toMatchObject({ ok: true })
    expect(h.store.queued()[0]).toMatchObject({ id: r.job!.id, prompt: h.store.getJob(j.id)!.prompt, model: 'opus', sessionPolicy: 'session', sessionId: j.sid })
    h.store.updateJob(j.id, { status: 'done', error: null })
    expect((await h.runner.retry(j.id)).ok).toBe(false)
    expect((await h.runner.retry(999)).text).toBe('No task #999.')
  })
})

describe('stalled', () => {
  test('repro: Claude opens (SessionStart) but never takes the prompt: stalled and held at the launch limit, not 20 minutes later', async () => {
    const h = setup()
    const job = h.runner.enqueue(h.spec({ plan: false }))
    await h.runner.tick()
    const sid = h.store.getJob(job.id)!.sessionId!
    await h.runner.onHook('SessionStart', job.id, { session_id: sid, transcript_path: '/tmp/t.jsonl' })
    const w = h.tmux.windows.get(windowName(job.id))!
    w.screen = '╭──────╮\n│ > Fix the login page │\n╰──────╯\n  Error: MCP server "linear" failed to start\n  ? for shortcuts'
    h.advance(91_000)
    await h.runner.tick()
    expect(h.store.getJob(job.id)).toMatchObject({ status: 'held', stallReason: expect.stringContaining("didn't start") })
    expect(h.store.getJob(job.id)!.stalledAt).not.toBeNull()
    const n = lastNotice(h, 'stalled')
    expect(n.lines).toContain('Error: MCP server "linear" failed to start')
    expect(n.lines.some(l => /^[╭╰─]+/.test(l))).toBe(false)
    // Said once, as a stall (not a second "paused" message).
    expect(h.notices.filter(x => x.type === 'held')).toHaveLength(0)
  })

  test('quiet while working: marked stalled once, with its last lines, and it keeps going; the next event clears it', async () => {
    const h = setup()
    const j = await startJob(h, { plan: false })
    await h.runner.onHook('ToolStart', j.id, { tool_name: 'Bash', tool_input: { command: 'npm test' } })
    j.window.screen = '⏺ Bash(npm test)\n  ⎿  Running…\nnpm ERR! code ECONNRESET'
    h.advance(9 * 60_000)
    await h.runner.tick()
    expect(h.notices.some(n => n.type === 'stalled')).toBe(false)
    h.advance(2 * 60_000)
    await h.runner.tick()
    const n = lastNotice(h, 'stalled')
    expect(n.reason).toMatch(/^no events for 11m/)
    expect(n.lines.at(-1)).toBe('npm ERR! code ECONNRESET')
    expect(h.store.getJob(j.id)).toMatchObject({ status: 'running', stallReason: n.reason })
    h.advance(60_000)
    await h.runner.tick()
    expect(h.notices.filter(x => x.type === 'stalled')).toHaveLength(1)
    await h.runner.onHook('PostToolUse', j.id, { tool_name: 'Bash' })
    expect(h.store.getJob(j.id)).toMatchObject({ stalledAt: null, stallReason: null })
  })

  test('waiting on your answer is not a stall', async () => {
    const h = setup()
    const j = await startJob(h, { plan: false })
    void h.runner.onHook('PermissionRequest', j.id, { tool_name: 'Bash', tool_input: { command: 'rm -rf build' } })
    await Bun.sleep(0)
    h.advance(15 * 60_000)
    await h.runner.tick()
    expect(h.notices.some(n => n.type === 'stalled')).toBe(false)
  })

  test('Retry on a stalled task that is still running starts it again, continuing', async () => {
    const h = setup()
    const j = await startJob(h, { plan: false })
    h.advance(11 * 60_000)
    await h.runner.tick()
    expect(h.store.getJob(j.id)!.stalledAt).not.toBeNull()
    const r = await h.runner.retry(j.id, 'Telegram')
    expect(r.text).toBe(`#${j.id} starts again and continues.`)
    expect(h.store.getJob(j.id)).toMatchObject({ launches: 2, stalledAt: null })
    expect(h.runner.launchSpec(j.id)!.argv.at(-1)).toBe('continue')
  })

  test('the last lines: no blanks or box rules, the newest kept', () => {
    expect(stallLines('╭────╮\n│ > hi │\n╰────╯\n\n  a\n  b  \n────────')).toEqual(['> hi', 'a', 'b'])
    expect(stallLines(Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n'), 3)).toEqual(['line 27', 'line 28', 'line 29'])
  })
})

describe('a playbook in the queue', () => {
  test('each step starts only after the one before has finished, even with tasks side by side', async () => {
    const h = setup()
    const other = join(h.project, 'web')
    mkdirSync(other)
    const pb = new Playbooks({ store: h.store, runner: h.runner, now: h.now, log: () => {}, isolate: () => false })
    const base = { plan: false, review: false, mode: 'auto' as const, effort: 'low' as const }
    pb.save({ name: 'Two', steps: [{ ...base, folder: h.project, prompt: 'First', model: 'sonnet' }, { ...base, folder: other, prompt: 'Second', model: 'haiku' }] })
    const r = pb.run('two', { source: 'cli' })
    if (!r.ok) throw new Error(r.error)
    const [a, b] = r.jobs
    await h.runner.tick()
    await h.runner.tick()
    expect(h.store.getJob(a!.id)!.status).toBe('running')
    // Another folder, room to run beside it: it still waits for step 1.
    expect(h.store.getJob(b!.id)!.status).toBe('queued')
    const sid = h.store.getJob(a!.id)!.sessionId!
    await h.runner.onHook('SessionStart', a!.id, { session_id: sid, transcript_path: '/tmp/t.jsonl' })
    await h.runner.onHook('UserPromptSubmit', a!.id, { session_id: sid, permission_mode: 'auto' })
    await finishTurn(h, { id: a!.id, sid, window: h.tmux.windows.get(windowName(a!.id))! })
    await h.runner.tick()
    expect(h.store.getJob(b!.id)).toMatchObject({ status: 'running', model: 'haiku', projectDir: other })
  })
})
