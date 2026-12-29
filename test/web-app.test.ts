// The page `cq web` opens, as far as it can be tested without a browser: src/cli/web/logic.js as it
// ships. What's sent for a task, what waits for you, which buttons a task gets, and Claude's Markdown
// and git's diffs as what the page draws.

import { describe, expect, test } from 'bun:test'
import type { ApprovalInfo, ChainInfo, FolderHit, JobInfo, LimitsInfo, QueueOptions, Snapshot } from '@afterhours/protocol'
import { QueueOptions as Options, Request } from '@afterhours/protocol'
import logic from '../src/cli/web/logic.js' with { type: 'text' }
import { shared } from '../src/cli/web-page'
import { applyOption } from '../src/daemon/commands'
import { DEFAULT_CONFIG } from '../src/shared/config'
import { LATER } from '../src/telegram/when'

type Node = string | [string, ...(Node | Record<string, string>)[]]
interface Draft {
  prompt: string
  files: { name: string; path: string }[]
  folder: string | null
  how: string
  perm: string
  model: string
  effort: string
  workModel: string
  workEffort: string
  chat: string
  name: string
  takeover: boolean
  isolate: boolean
  start: string
  at: string
  daily: string
  after: number
  limit: number
}
interface Logic {
  newDraft(defaults: unknown, folder?: string | null): Draft
  draftOf(job: JobInfo, now: number): Draft
  localTime(ms: number): string
  settled(d: Draft, s: Snapshot, now: number): Draft
  missing(d: Draft, now: number): string | null
  chatChoices(list: { session: string; title: string; updatedAt: number }[], last: { session: string; title: string; updatedAt: number } | null, now: number): [string, string][]
  optionsOf(d: Draft, now: number, changing?: boolean): QueueOptions
  defaultsOf(d: Draft): string
  modelChoices(models: string[], names: Record<string, string>, chosen: string | null): { model: string; label: string }[]
  needsYou(s: Snapshot): { kind: string; key: string }[]
  goAhead(j: JobInfo, defaults: unknown): { folder: string; prompt: string; options: QueueOptions }
  runningActions(j: JobInfo, asked?: boolean): { do: string; label: string; sure?: string }[]
  finishedActions(j: JobInfo): Record<string, unknown>
  limitRows(l: LimitsInfo, now: number): { rows: { label: string; pct: number; resets: number | null }[]; models: { label: string }[]; blocked: number | null; asOf: number | null }
  withoutAnswer(c: ChainInfo, now: number): string
  heldOf(l: LimitsInfo, now: number): string
  keepChoices(keep: number): [number, string][]
  setupOf(j: JobInfo, names?: Record<string, string>): string
  waitsFor(j: JobInfo, now: number, out?: boolean): string
  phaseOf(j: JobInfo): string
  titleOf(j: JobInfo): string
  chatNameOf(j: JobInfo): string | null
  folderOf(c: { folder: string | null; project?: string }): string | null
  endOf(j: JobInfo): string
  whyEnded(j: JobInfo): string
  limitText(minutes: number): string
  baseName(p: string): string
  projectOf(p: string): string
  placeOf(j: JobInfo): string
  alsoNamed(query: string, known: FolderHit[], hits: FolderHit[]): FolderHit[]
  clock(ms: number, now: number): string
  markdown(text: string): Node[]
  patchLines(patch: string): { kind: string; was?: number; is?: number; text: string }[]
}
const names = ['newDraft', 'draftOf', 'localTime', 'settled', 'missing', 'optionsOf', 'chatChoices', 'defaultsOf', 'modelChoices', 'needsYou', 'goAhead', 'runningActions', 'finishedActions', 'limitRows', 'withoutAnswer', 'heldOf', 'keepChoices', 'setupOf', 'waitsFor', 'phaseOf', 'titleOf', 'chatNameOf', 'folderOf', 'endOf', 'whyEnded', 'limitText', 'baseName', 'projectOf', 'placeOf', 'alsoNamed', 'clock', 'markdown', 'patchLines']
const page = new Function(`${shared()}\n${logic}\nreturn { ${names.join(', ')} }`)() as Logic

const NOW = new Date(2026, 4, 12, 14, 0).getTime()
const HOUR = 3_600_000

const JOB: JobInfo = {
  id: 7, status: 'queued', phase: null, holdReason: null, folder: '/code/shop', workDir: null, prompt: 'Fix the login', plan: true, review: false, mode: 'auto', model: 'opus', effort: 'high',
  session: null, branch: null, isolate: true, summary: null, error: null, source: 'remote', position: 1, createdAt: NOW - 1000, startedAt: null, finishedAt: null,
}
const SNAPSHOT = { type: 'snapshot', running: [], queued: [], approvals: [], chains: [], limits: {} } as unknown as Snapshot
const DEFAULTS = { plan: true, review: false, mode: 'auto', model: 'opus', workModel: null, effort: 'high', workEffort: null, isolate: true }

describe('a new task', () => {
  const draft = (over: Partial<Draft> = {}): Draft => ({ ...page.newDraft(DEFAULTS, '/code/shop'), prompt: 'Fix the login', ...over })

  test('starts from the machine’s defaults, in a new conversation, right away', () => {
    expect(page.optionsOf(draft(), NOW)).toEqual({ plan: true, review: false, mode: 'auto', model: 'opus', effort: 'high', workModel: 'opus', workEffort: 'high', isolate: true, policy: 'new' })
    expect(page.newDraft({ ...DEFAULTS, plan: false, mode: 'plan' }).how).toBe('ask')
    expect(page.newDraft({ ...DEFAULTS, review: true, mode: 'bypassPermissions' })).toMatchObject({ how: 'review', perm: 'yolo' })
  })

  test('sends only the choices that count', () => {
    // Without a plan there's nothing for a second model to do.
    const work = { workModel: 'sonnet', workEffort: 'low' }
    expect(page.optionsOf(draft(work), NOW)).toMatchObject({ workModel: 'sonnet', workEffort: 'low' })
    const straight = page.optionsOf(draft({ ...work, how: 'none', perm: 'edits' }), NOW)
    expect(straight).toMatchObject({ plan: false, review: false, mode: 'acceptEdits' })
    expect(Object.keys(straight)).not.toContain('workModel')
    // An answer changes nothing, so it needs no branch and no permissions.
    expect(page.optionsOf(draft({ how: 'ask', perm: 'yolo' }), NOW)).toMatchObject({ plan: false, mode: 'plan', isolate: false })
    // A conversation goes on where it is. Taking it over counts only there.
    const chat = page.optionsOf(draft({ chat: 'abc', takeover: true }), NOW)
    expect(chat).toMatchObject({ policy: 'session', session: 'abc', takeover: true })
    expect(Object.keys(chat)).not.toContain('isolate')
    expect(Object.keys(page.optionsOf(draft({ takeover: true }), NOW))).not.toContain('takeover')
  })

  test('names the conversation it starts, never one it goes on with', () => {
    expect(page.optionsOf(draft({ name: ' Checkout speed ' }), NOW)).toMatchObject({ policy: 'new', name: 'Checkout speed' })
    expect(Object.keys(page.optionsOf(draft({ name: ' ' }), NOW))).not.toContain('name')
    expect(Object.keys(page.optionsOf(draft({ name: 'Checkout speed', chat: 'abc' }), NOW))).not.toContain('name')
  })

  test('the conversations to go on with: the last one first, and called that', () => {
    const c = (session: string, title: string, ago: number) => ({ session, title, updatedAt: NOW - ago })
    const [a, b] = [c('a', 'Dark mode', 60_000), c('b', 'Checkout speed', HOUR)]
    expect(page.chatChoices([a, b], b, NOW)).toEqual([['b', 'Last: Checkout speed · 1h 00m ago'], ['a', 'Dark mode · 1m ago']])
    expect(page.chatChoices([a], null, NOW).map(x => x[0])).toEqual(['a'])
  })

  test('starts when you say', () => {
    const at = (over: Partial<Draft>) => page.optionsOf(draft(over), NOW)
    expect(at({ start: 'next' }).front).toBe(true)
    expect(at({ start: 'hour' }).notBefore).toBe(LATER.hour(NOW))
    expect(at({ start: 'tonight' }).notBefore).toBe(LATER.tonight(NOW))
    expect(at({ start: 'morning' }).notBefore).toBe(LATER.morning(NOW))
    expect(at({ start: 'reset' }).atReset).toBe(true)
    expect(at({ start: 'at', at: page.localTime(NOW + 5 * HOUR) }).notBefore).toBe(NOW + 5 * HOUR)
    expect(at({ start: 'daily', daily: '07:30' }).repeatDaily).toBe(450)
    expect(at({ start: 'after', after: 4 }).afterJob).toBe(4)
    expect(at({ limit: 120 }).maxMinutes).toBe(120)
    for (const key of ['front', 'notBefore', 'atReset', 'repeatDaily', 'afterJob', 'maxMinutes']) expect(Object.keys(at({ at: '2026-05-12T20:00', after: 4 }))).not.toContain(key)
  })

  test('is one the machine takes, whatever is chosen', () => {
    for (const how of ['plan', 'review', 'none', 'ask'])
      for (const start of ['now', 'next', 'hour', 'reset', 'at', 'daily', 'after'])
        for (const chat of ['', 'abc']) {
          const options = page.optionsOf(draft({ how, start, chat, at: '2026-05-12T20:00', after: 4, limit: 30, files: [{ name: 'a.png', path: '/up/a.png' }] }), NOW)
          expect(Options.strict().parse(options)).toEqual(options)
          expect(Request.safeParse({ type: 'queue', id: 'page-0001', folder: '/code/shop', prompt: 'x', options }).success).toBe(true)
        }
  })

  test('says what’s missing', () => {
    expect(page.missing(draft(), NOW)).toBeNull()
    expect(page.missing(draft({ prompt: ' \n' }), NOW)).toContain('what Claude should do')
    expect(page.missing(draft({ folder: null }), NOW)).toContain('folder')
    expect(page.missing(draft({ start: 'at' }), NOW)).toContain('time')
    expect(page.missing(draft({ start: 'at', at: page.localTime(NOW - HOUR) }), NOW)).toContain('time')
    expect(page.missing(draft({ start: 'daily', daily: '' }), NOW)).toContain('time')
  })

  test('forgets a start that can’t be any more', () => {
    const after = draft({ start: 'after', after: 4 })
    expect(page.settled(after, { ...SNAPSHOT, running: [{ ...JOB, id: 4 }] }, NOW).start).toBe('after')
    expect(page.settled(after, SNAPSHOT, NOW)).toMatchObject({ start: 'now', after: 0 })
    const reset = draft({ start: 'reset' })
    expect(page.settled(reset, { ...SNAPSHOT, limits: { fiveHour: { usedPct: 90, resetsAt: NOW + HOUR } } }, NOW).start).toBe('reset')
    expect(page.settled(reset, { ...SNAPSHOT, limits: { fiveHour: { usedPct: 90, resetsAt: NOW - HOUR } } }, NOW).start).toBe('now')
  })

  test('a waiting one opens with its own choices, and saving it untouched changes nothing', () => {
    const waiting: JobInfo = { ...JOB, review: true, mode: 'acceptEdits', workModel: 'sonnet', notBefore: NOW + 5 * HOUR, maxMinutes: 60, isolate: false }
    const options = page.optionsOf(page.draftOf(waiting, NOW), NOW, true)
    expect(options).toEqual({ plan: true, review: true, mode: 'acceptEdits', model: 'opus', effort: 'high', workModel: 'sonnet', workEffort: 'high', maxMinutes: 60, notBefore: NOW + 5 * HOUR, isolate: false, name: '', schedule: true })
    expect(page.optionsOf(page.draftOf({ ...JOB, name: 'Checkout speed' }, NOW), NOW, true).name).toBe('Checkout speed')
    expect(page.optionsOf(page.draftOf({ ...JOB, repeatDaily: 545, notBefore: NOW + HOUR }, NOW), NOW, true).repeatDaily).toBe(545)
    expect(page.optionsOf(page.draftOf({ ...JOB, afterJob: 3 }, NOW), NOW, true).afterJob).toBe(3)
    // Its conversation stays, and so does where it works.
    const follow = page.optionsOf(page.draftOf({ ...JOB, session: 'abc' }, NOW), NOW, true)
    for (const key of ['isolate', 'policy', 'session', 'name']) expect(Object.keys(follow)).not.toContain(key)
  })
})

test('what new tasks start with is set in words the default command knows', () => {
  for (const how of ['plan', 'review', 'none', 'ask'])
    for (const perm of ['auto', 'edits', 'yolo']) {
      const said = page.defaultsOf({ ...page.newDraft(DEFAULTS), how, perm, model: 'claude-opus-4-8[1m]', workModel: 'sonnet', effort: 'max', workEffort: 'low' })
      const [word, ...tokens] = said.split(' ')
      expect(word).toBe('default')
      const out = {} as Record<string, unknown>
      expect(tokens.filter(t => !applyOption(t, DEFAULT_CONFIG, out as never))).toEqual([])
      const plan = how === 'plan' || how === 'review'
      const mode = { auto: 'auto', edits: 'acceptEdits', yolo: 'bypassPermissions' }[perm]
      expect(out).toMatchObject({ plan, review: how === 'review', execMode: how === 'ask' ? 'plan' : mode, model: 'claude-opus-4-8[1m]', effort: 'max' })
      expect(out.workModel).toBe(plan ? 'sonnet' : undefined)
      expect(out.workEffort).toBe(plan ? 'low' : undefined)
    }
})

test('models show once each, by family, the newest first', () => {
  const labels = { opus: 'Opus 5.6', 'claude-opus-5-6': 'Opus 5.6', 'claude-opus-5-5': 'Opus 5.5', sonnet: 'Sonnet 5.6', haiku: 'Haiku 5.5' }
  const offered = ['opus', 'sonnet', 'claude-opus-5-5', 'claude-opus-5-6', 'haiku']
  expect(page.modelChoices(offered, labels, 'sonnet').map(m => m.model)).toEqual(['opus', 'claude-opus-5-5', 'sonnet', 'haiku'])
  expect(page.modelChoices(offered, labels, 'claude-opus-5-6').map(m => m.model)[0]).toBe('claude-opus-5-6')
  // One that isn't offered any more is still what's chosen.
  expect(page.modelChoices(['opus'], labels, 'claude-opus-4-8[1m]').map(m => m.label)).toEqual(['Opus 5.6', 'Opus 4.8 (1M)'])
})

test('a search for a folder finds the project folders themselves, and says none twice', () => {
  const hit = (path: string, group?: 'recent' | 'root'): FolderHit => ({ path, name: path.split('/').pop()!, isRepo: true, ...(group ? { group } : {}) })
  const known = [hit('/code/shop', 'recent'), hit('/work/shop-docs', 'root'), hit('/code', 'root')]
  // To pick, not to look inside: they come back as what was searched for.
  expect(page.alsoNamed('Shop', known, [hit('/code/shop')])).toEqual([hit('/work/shop-docs')])
  expect(page.alsoNamed('nothing', known, [])).toEqual([])
})

describe('what runs', () => {
  const at = (over: Partial<JobInfo>): JobInfo => ({ ...JOB, status: 'running', phase: 'working', startedAt: NOW - HOUR, ...over })
  const actions = (over: Partial<JobInfo>) => page.runningActions(at(over)).map(a => a.do)

  test('gets the buttons that fit how it is', () => {
    expect(actions({})).toEqual(['stop', 'kill'])
    expect(actions({ phase: 'limited' })).toEqual(['continue', 'kill'])
    expect(actions({ waiting: { since: 1, commands: ['npm run dev'], endsAt: null } })).toEqual(['finish', 'kill'])
    expect(actions({ status: 'held', holdReason: 'stopped by you' })).toEqual(['go', 'kill'])
    expect(actions({ status: 'held', holdReason: 'conflict' })).toEqual(['takeover', 'fork', 'kill'])
    expect(actions({ stalled: { since: 1, reason: 'no events' } })).toEqual(['retry', 'kill'])
    // Going on doesn't help there: only a sign-in does. Also as versions before 0.11.0 said it.
    for (const holdReason of ['Claude is signed out on this machine', 'Claude stopped with "authentication_failed": Login expired']) expect(actions({ status: 'held', holdReason })).toEqual(['signin', 'kill'])
    // Paused at a menu in its terminal: "Continue" would do nothing, only an answer does.
    expect(page.runningActions(at({ status: 'held', holdReason: 'waiting for your answer' }), true).map(a => a.do)).toEqual(['kill'])
    expect(page.runningActions(at({})).find(a => a.do === 'kill')!.sure).toBeTruthy()
  })

  test('waits for you when it asks, paused or doesn’t move; the longest-waiting comes first', () => {
    const approval = (code: string, job: number, createdAt: number, over: Partial<ApprovalInfo> = {}): ApprovalInfo => ({ code, job, kind: 'permission', payload: null, createdAt, ...over })
    const s: Snapshot = {
      ...SNAPSHOT,
      running: [at({ id: 1 }), at({ id: 2, status: 'held', holdReason: 'stopped by you', startedAt: NOW - 3 * HOUR }), at({ id: 3 }), at({ id: 4, stalled: { since: NOW - 1000, reason: 'no events' } }), at({ id: 5, status: 'held' })],
      approvals: [approval('bb', 3, NOW - 2000), approval('aa', 5, NOW - 5000, { kind: 'question', prompt: { title: 'Pick', lines: [], fallback: null } })],
      chains: [{ id: 9, round: 1, startedAt: NOW - 10, ask: { kind: 'pick' } }, { id: 10, round: 1, startedAt: NOW, ask: null }] as ChainInfo[],
    }
    // #5 is paused at the menu it asks about: that's one thing, not two.
    expect(page.needsYou(s).map(n => `${n.kind} ${n.key}`)).toEqual(['held job-2', 'prompt aa', 'permission bb', 'stalled job-4', 'chain chain-9-1'])
    expect(page.needsYou(SNAPSHOT)).toEqual([])
  })

  test('says how it runs and what it waits for, as the bot does', () => {
    expect(page.setupOf({ ...JOB, workModel: 'sonnet', workEffort: 'low' }, { opus: 'Opus 5.6' })).toBe('Plan first · Auto · Opus 5.6, High → Sonnet, Low')
    expect(page.setupOf({ ...JOB, plan: false, mode: 'plan' })).toBe('Only answers · Opus, High')
    expect(page.waitsFor(JOB, NOW)).toBe('')
    expect(page.waitsFor({ ...JOB, onHold: true, afterJob: 4 }, NOW)).toBe('on hold · after #4')
    expect(page.waitsFor({ ...JOB, waitsFor: 4 }, NOW)).toBe('after #4, in the same project')
    expect(page.waitsFor({ ...JOB, repeatDaily: 545, notBefore: NOW + HOUR }, NOW)).toBe('every day at 09:05')
    expect(page.waitsFor({ ...JOB, notBefore: NOW - HOUR }, NOW)).toBe('')
    expect(page.waitsFor(JOB, NOW, true)).toBe('starts once you sign in to Claude')
    expect(page.waitsFor({ ...JOB, waitsFor: 4 }, NOW, true)).toBe('after #4, in the same project · starts once you sign in to Claude')
    expect(page.phaseOf(at({ status: 'held', holdReason: 'stopped by you' }))).toBe('paused: stopped by you')
    expect(page.titleOf({ ...JOB, source: 'chain', prompt: 'Search\nBuild it like this' })).toBe('Search')
    expect(page.chatNameOf({ ...JOB, chatTitle: 'Checkout speed' })).toBe('Checkout speed')
    expect([page.chatNameOf(JOB), page.chatNameOf({ ...JOB, chatTitle: JOB.prompt }), page.chatNameOf({ ...JOB, chatTitle: 'x', source: 'chain' })]).toEqual([null, null, null])
    expect([page.folderOf({ folder: '/code/shop' }), page.folderOf({ folder: '/code/shop/.claude/worktrees/afterhours-7', project: '/code/shop' })]).toEqual(['/code/shop', '/code/shop'])
    expect(page.baseName('C:\\Users\\sam\\code\\')).toBe('code')
    expect(page.baseName('/')).toBe('/')
    expect([30, 60, 90, 240].map(page.limitText)).toEqual(['30 min', '1 h', '90 min', '4 h'])
  })

  test('on its own branch it still belongs to its project', () => {
    expect(page.projectOf('/code/shop/.claude/worktrees/afterhours-7')).toBe('/code/shop')
    expect(page.projectOf('C:\\code\\shop\\.claude\\worktrees\\afterhours-7\\web')).toBe('C:\\code\\shop\\web')
    expect(page.projectOf('/code/shop')).toBe('/code/shop')
    expect(page.placeOf({ ...JOB, folder: '/code/shop/.claude/worktrees/afterhours-7' })).toBe('shop')
  })

  test('once it’s over, says how that went', () => {
    const over = (o: Partial<JobInfo>): JobInfo => ({ ...JOB, status: 'done', startedAt: NOW - HOUR, finishedAt: NOW - HOUR + 240_000, ...o })
    expect(page.endOf(over({}))).toBe('Done in 4m')
    expect(page.endOf(over({ status: 'failed' }))).toBe('Failed after 4m')
    expect(page.endOf(over({ status: 'cancelled' }))).toBe('Stopped after 4m')
    expect(page.endOf(over({ status: 'cancelled', startedAt: null }))).toBe('Not started')
    expect(page.whyEnded(over({ status: 'cancelled', error: 'Killed by this computer' }))).toBe('You killed it.')
    expect(page.whyEnded(over({ status: 'cancelled', error: 'Killed by Sam’s iPhone' }))).toBe('Killed by Sam’s iPhone')
    expect(page.whyEnded(over({ status: 'cancelled', startedAt: null }))).toBe('You took it out of the queue.')
  })

  test('a finished one offers what’s left to do with it', () => {
    const done = (over: Partial<JobInfo>) => page.finishedActions({ ...JOB, status: 'done', session: 'abc', ...over })
    expect(done({ branch: 'afterhours/7' })).toEqual({ retry: false, doIt: false, followUp: true, settle: true, pullRequest: null })
    // Merged or thrown away, the place its conversation was in is gone. A pull request leaves it there.
    expect(done({ branch: 'afterhours/7', branchNote: 'Merged into main' })).toMatchObject({ settle: false, followUp: false })
    expect(done({ branch: 'afterhours/7', branchNote: 'https://github.com/sam/shop/pull/4' })).toMatchObject({ settle: false, followUp: true, pullRequest: 'https://github.com/sam/shop/pull/4' })
    expect(done({ branchNote: 'https://evil.example/github.com/sam/shop/pull/4' }).pullRequest).toBeNull()
    expect(done({ plan: false, mode: 'plan' }).doIt).toBe(true)
    expect(done({ status: 'failed', session: null })).toMatchObject({ retry: true, followUp: false })
    expect(done({ status: 'cancelled' }).retry).toBe(false)
  })

  test('one that only answered does what it proposed, the way new tasks work here', () => {
    const answered: JobInfo = { ...JOB, status: 'done', session: 'abc', plan: false, mode: 'plan', effort: 'low' }
    const go = page.goAhead(answered, { ...DEFAULTS, review: true, mode: 'acceptEdits' })
    expect(go).toMatchObject({ folder: '/code/shop', options: { policy: 'session', session: 'abc', plan: true, review: true, mode: 'acceptEdits', model: 'opus', effort: 'low', front: true } })
    expect(Request.safeParse({ type: 'queue', id: 'page-0001', ...go }).success).toBe(true)
    // Where new tasks only answer, that would get another answer.
    expect(page.goAhead(answered, { ...DEFAULTS, plan: false, mode: 'plan' }).options.mode).toBe('auto')
  })
})

test('usage limits: what’s used, until when, and that an old reading is one', () => {
  const l = page.limitRows({ fiveHour: { usedPct: 104.4, resetsAt: NOW + HOUR }, sevenDay: { usedPct: null, resetsAt: null }, models: { fable: NOW + HOUR, opus: NOW - 1 }, blockedUntil: NOW + 5, updatedAt: NOW - HOUR }, NOW)
  expect(l).toEqual({ rows: [{ label: '5 hours', pct: 100, resets: NOW + HOUR }], models: [{ label: 'Fable', until: NOW + HOUR }] as never, blocked: NOW + 5, asOf: NOW - HOUR })
  expect(page.limitRows({}, NOW)).toEqual({ rows: [], models: [], blocked: null, asOf: null })
})

test('limit resets nobody has used are named, until they’re gone', () => {
  const weekly = { kind: 'weekly', left: 1, until: 'Jan 5', untilAt: NOW + HOUR }
  expect(page.heldOf({}, NOW)).toBe('')
  expect(page.heldOf({ resets: [weekly] }, NOW)).toBe('1 weekly limit reset, to use by Jan 5')
  expect(page.heldOf({ resets: [weekly, { kind: '', left: 2, until: null, untilAt: null }] }, NOW)).toBe('1 weekly limit reset, to use by Jan 5, and 2 limit resets')
  expect(page.heldOf({ resets: [weekly] }, NOW + HOUR)).toBe('')
})

test('when an uncontrolled chain reaction ends by itself: a number typed elsewhere is among them', () => {
  expect(page.keepChoices(0).slice(0, 3)).toEqual([[0, 'Use all of it'], [5, 'Keep 5%'], [10, 'Keep 10%']])
  expect(page.keepChoices(15).map(([n]) => n)).toEqual([0, 5, 10, 15, 20, 30, 50])
})

test('a chain reaction says what happens without an answer', () => {
  const chain = (over: Partial<ChainInfo>) => ({ kind: 'controlled', stage: 'asking', ideas: [{}, {}], ask: { kind: 'pick', n: null, until: NOW + HOUR, left: null }, ...over }) as ChainInfo
  expect(page.withoutAnswer(chain({}), NOW)).toStartWith('Without an answer they’re all built at ')
  expect(page.withoutAnswer(chain({ kind: 'uncontrolled' }), NOW)).toContain('the first is built')
  expect(page.withoutAnswer(chain({ ask: { kind: 'pick', n: null, until: null, left: 5 } }), NOW)).toContain('The queue is paused')
  expect(page.withoutAnswer(chain({ stage: 'building', ask: { kind: 'next', n: 2, until: NOW - 1, left: null } }), NOW)).toContain('after this one')
})

describe('Claude’s Markdown', () => {
  test('becomes what it stands for', () => {
    expect(page.markdown('# Done\n\nI fixed **the login** in `auth.ts`.\nSee [the docs](https://x.dev/a_b).\n\n---\n> Quoted *words*')).toEqual([
      ['h3', 'Done'],
      ['p', 'I fixed ', ['strong', 'the login'], ' in ', ['code', 'auth.ts'], '.\nSee ', ['a', { href: 'https://x.dev/a_b' }, 'the docs'], '.'],
      ['hr'],
      ['blockquote', ['p', 'Quoted ', ['em', 'words']]],
    ])
  })

  test('lists nest, go on after a blank line, and keep their numbers and ticks', () => {
    expect(page.markdown('- one\n  - in it\n    more\n\n- two\n\n3. three\n4. four')).toEqual([
      ['ul', ['li', 'one', ['ul', ['li', 'in it\nmore']]], ['li', 'two']],
      ['ol', { start: '3' }, ['li', 'three'], ['li', 'four']],
    ])
    expect(page.markdown('- [x] done\n- [ ] not yet')).toEqual([['ul', ['li', '☑ done'], ['li', '☐ not yet']]])
    expect(page.markdown('1. Run\n   ```\n   npm test\n   ```\n2. Look')).toEqual([['ol', ['li', 'Run', ['pre', ['code', 'npm test']]], ['li', 'Look']]])
  })

  test('code stays as it was written, and tables are tables', () => {
    expect(page.markdown('```ts\nif (a) {\n  b(`**x**`)\n}\n```')).toEqual([['pre', ['code', 'if (a) {\n  b(`**x**`)\n}']]])
    expect(page.markdown('```\nnever closed')).toEqual([['pre', ['code', 'never closed']]])
    expect(page.markdown('| File | Why |\n|---|:-:|\n| `a.ts` | a \\| b |\n| b.ts |')).toEqual([
      ['table', ['thead', ['tr', ['th', 'File'], ['th', 'Why']]], ['tbody', ['tr', ['td', ['code', 'a.ts']], ['td', 'a | b']], ['tr', ['td', 'b.ts'], ['td']]]],
    ])
  })

  test('HTML in it stays text, and only web addresses are links', () => {
    const flat = JSON.stringify(page.markdown('<img src=x onerror=alert(1)> [x](javascript:alert(1)) <script>1</script>\n\n[y](data:text/html,1) https://a.dev/x?y=1. Then (http://b.dev/z)'))
    expect([...flat.matchAll(/"href":"([^"]+)"/g)].map(m => m[1])).toEqual(['https://a.dev/x?y=1', 'http://b.dev/z'])
    expect(flat).toContain('<img src=x onerror=alert(1)>')
    // Only these ever become elements.
    const tags = new Set<string>()
    const walk = (n: Node) => typeof n !== 'string' && (tags.add(n[0]), n.slice(1).forEach(c => (typeof c === 'string' || Array.isArray(c)) && walk(c as Node)))
    page.markdown(`# h\n\n<b>x</b> **b** *i* ~~s~~ \`c\` https://x.dev\n\n- a\n1. b\n\n> q\n\n|a|b|\n|-|-|\n|1|2|\n\n---\n\`\`\`\nx\n\`\`\``).forEach(walk)
    expect([...tags].sort()).toEqual(['a', 'blockquote', 'code', 'em', 'h3', 'hr', 'li', 'ol', 'p', 'pre', 's', 'strong', 'table', 'tbody', 'td', 'th', 'thead', 'tr', 'ul'])
  })

  test('names with underscores and lone stars are left alone, and odd input ends', () => {
    expect(page.markdown('snake_case_name and 2 * 3 * 4')).toEqual([['p', 'snake_case_name and 2 * 3 * 4']])
    for (const odd of ['', '\n\n', '-', '- ', '>', '|', '| a |\n|', '#', '**', '`', '[]()', '- \n\n\n  x', '1.\n2.', '> - > - x', '* * *', '\t- x\n\t\t- y'])
      expect(Array.isArray(page.markdown(odd))).toBe(true)
  })

  test('a long answer takes no time', () => {
    const long = Array.from({ length: 3000 }, (_, i) => `- item ${i} with **bold**, \`code\` and https://x.dev/${i}`).join('\n')
    const started = performance.now()
    expect(page.markdown(long)[0]).toHaveLength(3001)
    page.markdown('*'.repeat(5000))
    page.markdown(`${'['.repeat(3000)}x${']('.repeat(3000)}`)
    // One line with thousands of marks, closed or not, and quotes and lists without end inside each other.
    for (const odd of ['`a` ', '[a](https://x.dev) ', '**a ', '~~a ', '> ', '1. ']) page.markdown(odd.repeat(5000))
    expect(performance.now() - started).toBeLessThan(2000)
    expect(page.markdown('`a` '.repeat(5000))[0]).toHaveLength(10_000)
  })
})

test('a diff’s lines have their numbers, and git’s own lines aren’t among them', () => {
  const patch = ['diff --git a/x b/x', '--- a/x', '+++ b/x', '@@ -1,3 +1,3 @@', ' one', '--- two', '+++ two', ' three', '@@ -20 +20,2 @@ function b()', ' twenty', '+more', '\\ No newline at end of file', ''].join('\n')
  expect(page.patchLines(patch)).toEqual([
    { kind: 'same', was: 1, is: 1, text: 'one' },
    { kind: 'del', was: 2, text: '-- two' },
    { kind: 'add', is: 2, text: '++ two' },
    { kind: 'same', was: 3, is: 3, text: 'three' },
    { kind: 'gap', text: 'function b()' },
    { kind: 'same', was: 20, is: 20, text: 'twenty' },
    { kind: 'add', is: 21, text: 'more' },
  ])
})
