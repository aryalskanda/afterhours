import { describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { Chat, ChatSource } from '../src/daemon/chats'
import { applyOption, parseQueueText, runCommand, type CommandContext, type QueueOptions } from '../src/daemon/commands'
import { setDetectedModels } from '../src/daemon/models'
import { PowerControl } from '../src/daemon/power'
import type { Runner } from '../src/daemon/runner'
import { Store } from '../src/daemon/store'
import { DEFAULT_CONFIG, type Config } from '../src/shared/config'
import type { LimitState } from '../src/shared/types'
import { FakePower } from './fakes'

const project = mkdtempSync(join(tmpdir(), 'cq-proj-'))
const config: Config = { ...DEFAULT_CONFIG, aliases: { nacho: project } }

describe('parseQueueText', () => {
  test('options before the colon', () => {
    const { options, prompt } = parseQueueText('nacho plan opus max: add CSV export to reports', config)
    expect(prompt).toBe('add CSV export to reports')
    expect(options).toEqual({ project, plan: true, review: false, model: 'opus', effort: 'max' })
  })

  test('no colon: the whole text is the prompt', () => {
    expect(parseQueueText('fix the flaky login test', config)).toEqual({ options: {}, prompt: 'fix the flaky login test' })
  })

  test('a colon inside the prompt with non-option words stays prompt', () => {
    expect(parseQueueText('fix: the login bug', config).prompt).toBe('fix: the login bug')
    expect(parseQueueText('nacho please: do it', config).options).toEqual({})
  })

  test('only the first colon splits', () => {
    const { options, prompt } = parseQueueText('auto: rename foo: bar to baz', config)
    expect(options.execMode).toBe('auto')
    expect(options.plan).toBe(false)
    expect(prompt).toBe('rename foo: bar to baz')
  })

  test('compound modes, efforts, session flags', () => {
    const { options } = parseQueueText('review+yolo sonnet med new now: x', config)
    expect(options).toEqual({
      plan: true,
      review: true,
      execMode: 'bypassPermissions',
      model: 'sonnet',
      effort: 'medium',
      policy: 'new',
      front: true,
    })
  })
})

describe('applyOption', () => {
  const apply = (t: string) => {
    const o: QueueOptions = {}
    return { ok: applyOption(t, config, o), o }
  }

  test('modes', () => {
    expect(apply('edits').o).toEqual({ plan: false, review: false, execMode: 'acceptEdits' })
    expect(apply('plan+edits').o).toEqual({ plan: true, review: false, execMode: 'acceptEdits' })
    expect(apply('plan+nope').ok).toBe(false)
  })

  test('plan with one model, work with another: opus>sonnet', () => {
    expect(apply('opus>sonnet').o).toEqual({ model: 'opus', workModel: 'sonnet', plan: true })
    expect(apply('claude-opus-5-5>haiku').o).toMatchObject({ model: 'claude-opus-5-5', workModel: 'haiku' })
    expect(apply('opus>nonsense').ok).toBe(false)
  })

  test("a model is whatever Claude Code offers now, with nothing to update here", () => {
    setDetectedModels(['opus', 'sonnet', 'mythos', 'haiku'])
    try {
      expect(apply('mythos').o).toEqual({ model: 'mythos' })
      expect(apply('mythos[1m]').o).toEqual({ model: 'mythos[1m]' })
      expect(apply('mythos>haiku').o).toMatchObject({ model: 'mythos', workModel: 'haiku' })
      expect(apply('best').o).toEqual({ model: 'best' })
      expect(apply('gpt').ok).toBe(false)
    } finally {
      setDetectedModels(null)
    }
  })

  test('plan at one effort, work at another: max>medium', () => {
    expect(apply('max>medium').o).toEqual({ effort: 'max', workEffort: 'medium', plan: true })
    expect(apply('max>nonsense').ok).toBe(false)
  })

  test('full model ids and aliases are case-insensitive', () => {
    expect(apply('claude-opus-5-5').o.model).toBe('claude-opus-5-5')
    expect(apply('NACHO').o.project).toBe(project)
  })

  test('session ids need a few characters', () => {
    expect(apply('@abc').ok).toBe(false)
    expect(apply('@9a7a2477').o).toEqual({ policy: 'session', sessionId: '9a7a2477' })
  })

  test('ask: a read-only question, no plan', () => {
    expect(apply('ask').o).toEqual({ plan: false, review: false, execMode: 'plan' })
  })

  test('take: close the conversation where it is open and continue it here', () => {
    expect(apply('take').o).toEqual({ takeover: true })
    const { options, prompt } = parseQueueText('@9a7a2477 take: continue', config)
    expect(options).toEqual({ policy: 'session', sessionId: '9a7a2477', takeover: true })
    expect(prompt).toBe('continue')
  })

  test('absolute paths must be folders', () => {
    expect(apply(project).o.project).toBe(project)
    expect(apply('/definitely/not/here').ok).toBe(false)
  })
})

describe('chats', () => {
  const now = Date.UTC(2026, 9, 14, 12, 0)
  const chat = (over: Partial<Chat>): Chat => ({
    sessionId: '4887cfe0-2e43-4615-a7c6-5688b3f086fd',
    cwd: project,
    title: 'Claude Code prompt queue optimizer',
    lastPrompt: null,
    lastReply: null,
    updatedAt: now - 2 * 3_600_000,
    model: null,
    permissionMode: null,
    limit: null,
    where: null,
    busy: false,
    running: false,
    ...over,
  })
  const ctx = (list: Chat[]): CommandContext & { chats: ChatSource } => ({
    runner: {} as Runner,
    store: new Store(':memory:'),
    config: () => config,
    saveConfig: () => {},
    now: () => now,
    source: 'cli' as const,
    cwd: project,
    chats: { list: () => list, recent: () => ({ chats: list, more: false }), each: () => list, nameOf: job => job.name, dropOldName: () => {}, dropOldNames: () => 0, get: id => list.find(c => c.sessionId === id) ?? null, rename: (id, title) => (list.find(c => c.sessionId === id)!.title = title) !== '', next: () => ({ chat: list[0] ?? null, job: null }), settleNames: () => {} },
    findSessions: start => list.filter(c => c.sessionId.startsWith(start)).map(c => ({ sessionId: c.sessionId, cwd: c.cwd, path: '' })),
  })

  test('lists the folder\'s chats with the ids q @<id>: takes', async () => {
    const reply = await runCommand('chats', ctx([
      chat({ where: 'VS Code', limit: { text: 'resets 4:55am', at: now - 60_000 } }),
      chat({ sessionId: '6a53d062-2479-4990-809e-dea4f6a92cb0', title: 'Older', updatedAt: now - 86_400_000 }),
    ]))
    expect(reply).toBe(
      [
        'Chats in nacho, newest first:',
        '@4887cfe0 Claude Code prompt queue optimizer · open in VS Code · stopped at a usage limit · 2h 00m ago',
        '@6a53d062 Older · 24h 00m ago',
        'Without new or @<id>, a task here goes on with @4887cfe0.',
        "Continue one: q @4887cfe0: <prompt> (add take to close it where it's open first)",
      ].join('\n'),
    )
  })

  test('rename @<id> <name>: by the ids chats lists; an unknown one, or one it may not see, isn’t there', async () => {
    const c = chat({})
    const other = chat({ sessionId: '4887aaaa-2479-4990-809e-dea4f6a92cb0' })
    expect(await runCommand('rename @4887cfe0 Checkout  speed', ctx([c, other]))).toBe('Renamed to “Checkout speed”.')
    expect([c.title, other.title]).toEqual(['Checkout speed', 'Claude Code prompt queue optimizer'])
    expect(await runCommand('rename 4887 Both', ctx([c, other]))).toContain('Several chats start with @4887')
    expect(await runCommand('rename @beef1234 Nope', ctx([c]))).toContain('No chat @beef1234')
    expect(await runCommand('rename Checkout', ctx([c]))).toContain('Usage: rename @<id> <name>')
    expect(await runCommand('rename @4887cfe0 Mine', { ...ctx([c]), sees: () => false })).toContain('No chat @4887cfe0')
    expect(c.title).toBe('Checkout speed')
  })

  test('an empty folder, and an unknown one', async () => {
    expect(await runCommand('chats', ctx([]))).toBe('No Claude Code chats in nacho yet.')
    // Resolved as a path here (on Windows, on the current drive).
    expect(await runCommand('chats /definitely/not/here', ctx([]))).toBe(`Folder not found: ${resolve('/definitely/not/here')}`)
  })
})

describe('sleeping, in text', () => {
  const ctx = (sys: FakePower | null) => {
    const store = new Store(':memory:')
    const runner = { paused: false } as Runner
    const notices: string[] = []
    const mac = sys
      ? new PowerControl({ system: sys, store, runner, config: () => config, saveConfig: () => {}, notify: n => notices.push(n.type), now: Date.now, log: () => {}, later: () => {} })
      : null
    return { notices, ctx: { runner, store, config: () => config, saveConfig: () => {}, now: Date.now, source: 'cli' as const, mac } }
  }

  test('sleep, sleep done and sleep cancel; with nothing to sleep, a plain no', async () => {
    const { ctx: c, notices } = ctx(new FakePower('linux'))
    expect(await runCommand('sleep done', c)).toBe('The computer sleeps once the queue is done.')
    expect(await runCommand('sleep cancel', c)).toBe('The computer stays awake after the queue is done.')
    expect(await runCommand('sleep', c)).toContain('Going to sleep.')
    expect(notices).toEqual(['sleeping'])
    expect(await runCommand('sleep', ctx(null).ctx)).toBe('There is nothing here to sleep (a container).')
  })

  test('awake always keeps it awake whenever it’s plugged in; awake always off lets it sleep', async () => {
    let config: Config = { ...DEFAULT_CONFIG }
    const c = ctx(null).ctx
    const mac = new PowerControl({ system: new FakePower('mac'), store: c.store, runner: c.runner, config: () => config, saveConfig: n => (config = n), notify: () => {}, now: Date.now, log: () => {} })
    expect(await runCommand('awake always', { ...c, mac })).toContain('whenever it’s plugged in, tasks or not')
    expect(mac.reachable()).toBe(true)
    // Stopping "for a while" leaves it on, and says so.
    expect(await runCommand('awake stop', { ...c, mac })).toContain('Always reachable is on')
    expect(await runCommand('awake always off', { ...c, mac })).toContain('sleeps as usual again')
    expect(config.alwaysReachable).toBe(false)
  })

  test('awake 2h keeps it awake that long, tasks or not; awake stop lets it sleep', async () => {
    const { ctx: c } = ctx(new FakePower('linux'))
    expect(await runCommand('awake 2h', c)).toMatch(/^The computer stays awake until .+, tasks or not\.$/)
    expect(c.mac!.awakeHeld()).toBe(true)
    expect(await runCommand('awake stop', c)).toBe('The computer sleeps as usual again when nothing runs.')
    expect(c.mac!.awakeHeld()).toBe(false)
    expect(await runCommand('awake 30m', c)).toContain('stays awake until')
    expect(await runCommand('awake soon', c)).toBe('Usage: awake 2h · awake 30m · awake stop · awake always on|off')
    expect(await runCommand('awake 2h', ctx(null).ctx)).toBe('There is nothing here to keep awake (a container).')
  })

  test('apps and quit are not commands any more', async () => {
    const { ctx: c } = ctx(new FakePower())
    expect(await runCommand('apps', c)).toBeNull()
    expect(await runCommand('quit Mail', c)).toBeNull()
  })
})

describe('more than one task at once', () => {
  const spec = (dir: string) => ({ projectDir: dir, prompt: 'x', plan: false, review: false, execMode: 'auto' as const, model: 'haiku', effort: 'low' as const, sessionPolicy: 'new' as const, source: 'test' })
  function setup() {
    let saved: Config = { ...config }
    const store = new Store(':memory:')
    const calls: string[] = []
    const runner = {
      paused: false,
      stop: async (id?: number) => (calls.push(`stop ${id}`), 'stopped'),
      say: async (text: string, id?: number) => (calls.push(`say ${id} ${text}`), 'typed'),
      kill: async (id: number) => (calls.push(`kill ${id}`), 'killed'),
      collision: () => null,
      limits: () => ({}),
      runtimeInfo: () => null,
    } as unknown as Runner
    return { store, runner, calls, saved: () => saved, ctx: { runner, store, config: () => saved, saveConfig: (c: Config) => (saved = c), now: () => Date.now(), source: 'cli' as const, cwd: project } }
  }

  test('with several running, a command that acts on one asks which; naming it does it', async () => {
    const t = setup()
    for (const dir of [project, join(project, 'b')]) t.store.updateJob(t.store.addJob(spec(dir), 1).id, { status: 'running' })
    expect(await runCommand('stop', t.ctx)).toBe('Several are running (#1, #2): stop #<number>.')
    expect(await runCommand('kill', t.ctx)).toBe('Several are running (#1, #2): kill <number>.')
    expect(await runCommand('say hello', t.ctx)).toBe('Several are running (#1, #2): say #<number> <text>.')
    expect(t.calls).toEqual([])
    expect(await runCommand('stop #2', t.ctx)).toBe('stopped')
    expect(await runCommand('say #1 hello there', t.ctx)).toBe('typed')
    expect(await runCommand('kill 2', t.ctx)).toBe('killed')
    expect(t.calls).toEqual(['stop 2', 'say 1 hello there', 'kill 2'])
    // Status lists both.
    const status = await runCommand('st', t.ctx)
    expect(status!.split('\n').filter(l => l.startsWith('▶')).length).toBe(2)
  })
})

test('status asks what’s used first, and names a limit reset nobody has used', async () => {
  const store = new Store(':memory:')
  let limits: LimitState = {}
  const runner = { paused: false, limits: () => limits, runtimeInfo: () => null } as unknown as Runner
  const now = Date.UTC(2026, 9, 14)
  const usage = {
    fresh: async () => void (limits = { sevenDay: { usedPct: 97, resetsAt: now + 86_400_000 }, updatedAt: now, resets: [{ kind: 'weekly', left: 1, until: 'Oct 20', untilAt: null }] }),
  }
  const status = await runCommand('status', { runner, store, config: () => config, saveConfig: () => {}, now: () => now, source: 'cli', usage })
  expect(status).toContain('97%')
  expect(status).toContain('Unused: 1 weekly limit reset (use it by Oct 20) · https://claude.ai/settings/usage')
})
