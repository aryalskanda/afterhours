import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ChainInfo, ChainSettings } from '@afterhours/protocol'
import { featurePrompt, parseIdeas, scoutPrompt } from '../src/daemon/chain-ideas'
import { chainText } from '../src/daemon/chain-text'
import { Chains, type ChainGit } from '../src/daemon/chains'
import { runCommand, type CommandContext } from '../src/daemon/commands'
import { formatNotice, toldByChain, type Notice } from '../src/daemon/notify'
import { STOPPED, UNTRUSTED } from '../src/daemon/runner'
import { Store } from '../src/daemon/store'
import { DEFAULT_CONFIG, type Config } from '../src/shared/config'
import type { Job, JobSpec } from '../src/shared/types'

const root = mkdtempSync(join(tmpdir(), 'cq-chain-'))
const shop = join(root, 'shop')
mkdirSync(join(shop, 'web'), { recursive: true })
mkdirSync(join(root, 'blog'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

const MIN = 60_000
const list = (...titles: string[]) => `Here is what I found.\n\nIDEAS\n${titles.map((t, i) => `${i + 1}. ${t}\nWhy: ${t} helps\nWhat: Build ${t} in web/app.js`).join('\n')}`

/** Chains over a real store, a pretend queue and pretend git, with a clock tests move. */
function setup(over: Partial<ChainSettings> = {}, store = new Store(':memory:')) {
  let now = 1_800_000_000_000
  let paused = false
  let config: Config = { ...DEFAULT_CONFIG, defaults: { ...DEFAULT_CONFIG.defaults, model: 'opus', effort: 'high', workModel: 'sonnet' }, chain: { ...DEFAULT_CONFIG.chain, ...over } }
  const notices: Extract<Notice, { type: 'chain' }>[] = []
  const calls: string[] = []
  const gone = new Set<string>()
  /** What was typed into a running task, and whether one takes it. */
  const typed: string[] = []
  let listens = true
  /** The weekly limit's use, and how often it was asked for. */
  let weekly: number | null = null
  let asked = 0
  let isRepo = true
  let on: string | null = null
  const git: ChainGit = {
    head: async () => (isRepo ? 'abc' : null),
    branchOf: async () => on,
    snapshot: async () => 'tree',
    dropChanges: async dir => (calls.push(`drop ${dir}`), true),
    catchUp: async () => (calls.push('catch up'), false),
    branchOff: async (_dir, name) => (calls.push(`branch ${name}`), (on = name), true),
    removeEmpty: async (_dir, branch) => (calls.push(`remove ${branch}`), true),
  }
  const runner = {
    enqueue: (spec: JobSpec) => store.addJob(spec, now),
    kill: async (id: number, o: { by?: string } = {}) => {
      calls.push(`kill #${id}`)
      store.updateJob(id, { status: 'cancelled', finishedAt: now, error: `Killed by ${o.by}` })
      return ''
    },
    goingDown: () => false,
    typeIfFree: async (sessionId: string, text: string) => {
      const job = store.running().find(j => j.sessionId === sessionId)
      if (!listens || !job) return null
      typed.push(text)
      return job.id
    },
    get paused() {
      return paused
    },
  }
  const make = () =>
    new Chains({ store, runner, git, config: () => config, notify: n => void (n.type === 'chain' && notices.push(n)), now: () => now, log: () => {}, exists: p => !gone.has(p), weekly: async () => (asked++, weekly) })
  let chains = make()
  const h = {
    store,
    notices,
    calls,
    gone,
    typed,
    listen: (v: boolean) => void (listens = v),
    used: (pct: number | null) => void (weekly = pct),
    get asked() {
      return asked
    },
    get chains() {
      return chains
    },
    restart: () => void (chains = make()),
    set: (o: Partial<ChainSettings>) => void (config = { ...config, chain: { ...config.chain, ...o } }),
    noRepo: () => void (isRepo = false),
    checkout: (b: string) => void (on = b),
    pause: (v: boolean) => void (paused = v),
    /** Time passes, and the daemon's loop looks. */
    later: async (minutes: number) => {
      now += minutes * MIN
      await chains.tick()
    },
    start: async (kind: ChainInfo['kind'], o: Partial<Parameters<Chains['start']>[0]> = {}) => {
      const r = await chains.start({ folder: shop, kind, source: 'test', ...o })
      if (!r.ok) throw new Error(r.text)
      return r.chain
    },
    /** The chain as the apps see it. */
    see: () => chains.all()[0]!,
    job: () => store.getJob(h.see().job!)!,
    states: () => h.see().ideas.map(i => i.state).join(' '),
    /** Its task starts, as the runner starts it (the first one on a branch makes the worktree). */
    launch: async (): Promise<Job> => {
      const j = h.job()
      const own: Partial<Job> = j.isolate && isRepo ? { workDir: '/wt/shop', ...(j.source === 'scout' ? {} : { branch: 'afterhours/2-chain-reaction' }) } : {}
      if (own.workDir) on ??= 'afterhours/2-chain-reaction'
      const started = store.updateJob(j.id, { status: 'running', launches: 1, sessionId: `s${j.id}`, ...own })
      await chains.tick()
      return started
    },
    /** Its task runs and ends well, saying `text`. */
    done: async (text = 'Done.'): Promise<Job> => {
      const j = await h.launch()
      store.updateJob(j.id, { status: 'done', finishedAt: (now += 1000), lastMessage: text, summary: '2 files changed' })
      await chains.tick()
      return store.getJob(j.id)!
    },
    say: () => notices.map(n => chainText(n, { shop }, now).split('\n')[0]!.replace(/ at [\d:]+( [AP]M)?/, ' at TIME')),
  }
  return h
}

describe('a controlled chain reaction', () => {
  test('looks for ideas, builds the ones you pick one after another on one branch, then it is over', async () => {
    const h = setup()
    await h.start('controlled', { focus: 'ui', direction: 'calm colours' })
    const scout = h.job()
    expect(scout).toMatchObject({ source: 'scout', plan: false, execMode: 'plan', model: 'opus', effort: 'high', isolate: false, workDir: null, sessionPolicy: 'new', group: 'chain-1' })
    expect(scout.prompt).toContain('the interface')
    expect(scout.prompt).toContain('"calm colours"')

    await h.done(list('Dark mode', 'Search', 'Export'))
    expect(h.see()).toMatchObject({ stage: 'asking', round: 1, job: null, ask: { kind: 'pick' } })
    expect(h.notices.at(-1)).toMatchObject({ event: 'ideas', waited: false })
    expect(h.see().ask!.until).toBe(1_800_000_001_000 + 10 * MIN)

    const r = await h.chains.answer(1, { round: 1, answer: 'pick', ideas: [1, 3] })
    expect(r).toMatchObject({ ok: true, text: 'Building 2, one after another, starting with 1. Dark mode.' })
    expect(h.states()).toBe('building skipped picked')
    // You asked for it, so nothing is said about it again.
    expect(h.notices).toHaveLength(1)
    const first = h.job()
    expect(first).toMatchObject({ source: 'chain', plan: true, review: false, execMode: 'auto', model: 'opus', workModel: 'sonnet', isolate: true, workDir: null, afterJob: null })
    expect(first.prompt.split('\n')[0]).toBe('Dark mode')

    await h.done()
    expect(h.states()).toBe('done skipped building')
    // The next one is built in the same worktree, on top of the first.
    expect(h.job()).toMatchObject({ isolate: false, workDir: '/wt/shop', branch: 'afterhours/2-chain-reaction', stackedOn: first.id })
    await h.done()
    expect(h.see()).toMatchObject({ stage: 'ended', built: 2, skipped: 1, failed: 0, open: 2, settle: 3, branch: 'afterhours/2-chain-reaction', ending: 'Everything you wanted from the list is done.' })
    expect(h.say()).toEqual([
      '💡 shop: 3 ideas. Which ones? Without an answer they’re all built at TIME.',
      '✅ shop: 1. Dark mode is done (2 files changed). Now: 3. Export.',
      '🏁 shop: the chain reaction is over, 2 built, 1 left out. Everything you wanted from the list is done.',
    ])
    // Nothing was thrown away, and the branch stays for you to merge.
    expect(h.calls.filter(c => /drop|remove/.test(c))).toEqual([])
  })

  test('without an answer in time, all of them are built', async () => {
    const h = setup()
    await h.start('controlled')
    await h.done(list('Dark mode', 'Search'))
    await h.later(9)
    expect(h.see().stage).toBe('asking')
    await h.later(1)
    expect(h.states()).toBe('building picked')
    expect(h.say().at(-1)).toBe('▶️ shop: No answer, so it goes ahead. Now: 1. Dark mode. Then 1 more.')
    // Late, you can still say which of the ones that haven't started.
    expect(await h.chains.answer(1, { round: 1, answer: 'pick', ideas: [1] })).toMatchObject({ ok: false, text: 'Pick at least one, or ask for other ideas.' })
    expect(await h.chains.answer(1, { round: 1, answer: 'skip', n: 2 })).toMatchObject({ ok: true, text: 'Left out 2. Search.' })
    await h.done()
    expect(h.see()).toMatchObject({ stage: 'ended', built: 1, skipped: 1 })
  })

  test('other ideas: a new round that knows what was turned down', async () => {
    const h = setup()
    await h.start('controlled')
    await h.done(list('Dark mode', 'Search'))
    expect(await h.chains.answer(1, { round: 1, answer: 'more' })).toMatchObject({ ok: true, text: 'Looking for other ideas.' })
    expect(h.see()).toMatchObject({ stage: 'finding', round: 2, ideas: [] })
    expect(h.job().prompt).toContain('Turned down:\n- Dark mode\n- Search')
    // The same idea in other clothes isn't offered twice.
    await h.done(list('dark  mode!', 'Export'))
    expect(h.see().ideas.map(i => `${i.n}. ${i.title}`)).toEqual(['1. Export'])
    // And an answer to the old list doesn't count for the new one.
    expect(await h.chains.answer(1, { round: 1, answer: 'all' })).toMatchObject({ ok: false, code: 'gone' })
  })

  test('nothing worth adding: it says so and is over', async () => {
    const h = setup()
    await h.start('controlled')
    await h.done('All good here.\n\nNO IDEAS')
    expect(h.see()).toMatchObject({ stage: 'ended', ending: 'It found nothing worth adding.' })
    expect(h.say()).toEqual(['🏁 shop: the chain reaction is over, nothing built. It found nothing worth adding.'])
  })
})

describe('an uncontrolled chain reaction', () => {
  test('without an answer it builds the first, asks about the next meanwhile, and goes on until the list is done; then new ideas', async () => {
    const h = setup()
    await h.start('uncontrolled')
    await h.done(list('Dark mode', 'Search', 'Export'))
    expect(h.say().at(-1)).toBe('💡 shop: 3 ideas. Which ones? Without an answer the first is built at TIME.')
    await h.later(10)
    expect(h.states()).toBe('building idea idea')
    expect(h.see().ask).toMatchObject({ kind: 'next', n: 2 })
    expect(h.say().at(-1)).toBe('▶️ shop: No answer, so it goes ahead. Now: 1. Dark mode. Next: 2. Search, unless you say no.')

    // It takes longer than the wait: the next one starts right after it, and the one after is asked about.
    await h.later(25)
    expect(h.states()).toBe('building idea idea')
    await h.done()
    expect(h.states()).toBe('done building idea')
    expect(h.say().at(-1)).toBe('✅ shop: 1. Dark mode is done (2 files changed). Now: 2. Search. Next: 3. Export, unless you say no.')

    // Quicker than the wait: the next one keeps the time you have to say no.
    await h.done()
    expect(h.see()).toMatchObject({ stage: 'asking', job: null, ask: { kind: 'next', n: 3 } })
    expect(h.say().at(-1)).toBe('✅ shop: 2. Search is done (2 files changed). Next: 3. Export, unless you say no.')
    await h.later(9)
    expect(h.see().stage).toBe('asking')
    await h.later(1)
    expect(h.states()).toBe('done done building')

    await h.done()
    expect(h.see()).toMatchObject({ stage: 'finding', round: 2, built: 3 })
    expect(h.say().at(-1)).toBe('✅ shop: 3. Export is done (2 files changed). Looking for new ideas.')
    // It looks at what it built, in the chain's worktree, and is told what there is already.
    expect(h.job()).toMatchObject({ workDir: '/wt/shop', branch: null, isolate: false })
    expect(h.job().prompt).toContain('Already built:\n- Dark mode\n- Search\n- Export')
    expect(h.see().earlier!.map(i => i.what)).toEqual(['', '', ''])
  })

  test('go ahead, or skip it: either way the one after is asked about', async () => {
    const h = setup()
    await h.start('uncontrolled')
    await h.done(list('A', 'B', 'C', 'D'))
    await h.later(10)
    expect(await h.chains.answer(1, { round: 1, answer: 'skip', n: 2 })).toMatchObject({ ok: true, text: 'Left out 2. B. Next: 3. C.' })
    expect(h.see().ask).toMatchObject({ kind: 'next', n: 3 })
    expect(await h.chains.answer(1, { round: 1, answer: 'go', n: 3 })).toMatchObject({ ok: true, text: '3. C is next.' })
    expect(h.see().ask).toBeNull()
    // Said yes: it doesn't wait for the clock.
    await h.done()
    expect(h.states()).toBe('done skipped building idea')
    expect(h.see().ask).toMatchObject({ kind: 'next', n: 4 })
    await h.done()
    // The last one is turned down while nothing is being built: straight to new ideas.
    expect(h.see().stage).toBe('asking')
    expect(await h.chains.answer(1, { round: 1, answer: 'skip', n: 4 })).toMatchObject({ ok: true, text: 'Left out 4. D. Looking for new ideas.' })
    expect(h.see()).toMatchObject({ stage: 'finding', round: 2 })
    expect(await h.chains.answer(1, { round: 1, answer: 'skip', n: 4 })).toMatchObject({ ok: false, code: 'gone' })
  })

  test('picked from the list: those are built, then new ideas, and nothing you left out is asked about', async () => {
    const h = setup()
    await h.start('uncontrolled')
    await h.done(list('A', 'B', 'C'))
    await h.later(10)
    expect(await h.chains.answer(1, { round: 1, answer: 'pick', ideas: [3] })).toMatchObject({ ok: true, text: 'After this one: 3. C.' })
    expect(h.states()).toBe('building skipped picked')
    expect(h.see().ask).toBeNull()
    await h.done()
    await h.done()
    expect(h.see()).toMatchObject({ stage: 'finding', round: 2, built: 2, skipped: 1 })
  })

  test('two lists in a row with nothing new: it stops and says so', async () => {
    const h = setup()
    await h.start('uncontrolled')
    await h.done(list('A'))
    await h.chains.answer(1, { round: 1, answer: 'all' })
    await h.done()
    await h.done('NO IDEAS')
    expect(h.see()).toMatchObject({ stage: 'finding', round: 3 })
    await h.done(list('A'))
    expect(h.see()).toMatchObject({ stage: 'ended', ending: 'It found nothing more worth adding.' })
  })
})

describe('stopping', () => {
  test('after this feature: the rest of the list is left out', async () => {
    const h = setup()
    await h.start('uncontrolled')
    await h.done(list('A', 'B'))
    await h.later(10)
    expect(await h.chains.stop(1, { now: false })).toMatchObject({ ok: true, text: 'It stops once 1. A is done.', chain: { stopping: true, stage: 'building', ask: null } })
    expect(await h.chains.answer(1, { round: 1, answer: 'go', n: 2 })).toMatchObject({ ok: false, code: 'gone' })
    await h.done()
    expect(h.see()).toMatchObject({ stage: 'ended', ending: 'You stopped it.', built: 1, skipped: 1, stopping: false })
    expect(h.chains.busy).toBe(false)
  })

  test('now: its task ends, its unfinished changes go, and what was finished stays', async () => {
    const h = setup()
    await h.start('controlled')
    await h.done(list('A', 'B'))
    await h.chains.answer(1, { round: 1, answer: 'all' })
    await h.done()
    const b = await h.launch()
    h.calls.length = 0
    expect(await h.chains.stop(1, { now: true })).toMatchObject({ ok: true, text: 'Stopped. 1 feature on afterhours/2-chain-reaction.' })
    expect(h.calls).toEqual([`kill #${b.id}`, 'drop /wt/shop'])
    expect(h.see()).toMatchObject({ stage: 'ended', built: 1, skipped: 1 })
    expect(h.see().ideas[1]!.note).toBe('Stopped before it was done')
    expect(await h.chains.stop(1, { now: true })).toMatchObject({ ok: false, code: 'gone' })
  })

  test('while it looks or asks, it stops at once; a branch with nothing on it goes too', async () => {
    const h = setup({ scout: 'auto' })
    await h.start('uncontrolled')
    // Running the app may leave files behind, so even the first search gets a worktree, not your checkout.
    expect(h.job()).toMatchObject({ execMode: 'auto', isolate: true })
    await h.done(list('A'))
    expect(h.calls).toContain('drop /wt/shop')
    expect(await h.chains.stop(1, { now: false })).toMatchObject({ ok: true, text: 'Stopped.' })
    expect(h.calls.at(-1)).toBe('remove afterhours/2-chain-reaction')
    expect(h.see()).toMatchObject({ stage: 'ended', branch: null, settle: null })
  })

  test('the daemon stops in the middle of a stop: it finishes the job after', async () => {
    const h = setup()
    await h.start('controlled')
    await h.done(list('A'))
    await h.chains.answer(1, { round: 1, answer: 'all' })
    await h.launch()
    h.store.kvSet('chain.1', { ...h.store.kvGet<object>('chain.1'), stopping: 'now' })
    h.restart()
    await h.chains.tick()
    expect(h.see()).toMatchObject({ stage: 'ended', ending: 'You stopped it.' })
  })
})

describe('when something goes wrong', () => {
  test('a paused task is given up after a while, unless you paused it; three failures in a row end it', async () => {
    const h = setup({ wait: 0 })
    await h.start('controlled')
    await h.done(list('A', 'B', 'C', 'D'))
    // No wait: it doesn't ask, only says what it found.
    expect(h.say()).toEqual(['💡 shop: 4 ideas. It builds them one after another.'])
    const a = await h.launch()
    h.store.updateJob(a.id, { status: 'held', holdReason: STOPPED })
    await h.later(60)
    await h.later(60)
    expect(h.states()).toBe('building picked picked picked')
    h.store.updateJob(a.id, { status: 'held', holdReason: 'Claude is waiting at a prompt' })
    await h.later(0)
    await h.later(4)
    // It went on by itself meanwhile, then stopped again: the time starts over.
    h.store.updateJob(a.id, { status: 'running', holdReason: null })
    await h.later(0)
    h.store.updateJob(a.id, { status: 'held', holdReason: 'Claude is waiting at a prompt' })
    await h.later(0)
    await h.later(4)
    expect(h.states()).toBe('building picked picked picked')
    await h.later(1)
    await h.later(0)
    expect(h.states()).toBe('failed building picked picked')
    expect(h.see().ideas[0]!.note).toBe('Claude is waiting at a prompt')
    expect(h.calls).toContain('drop /wt/shop')
    expect(h.say().at(-1)).toBe('❌ shop: 1. A didn’t work out: Claude is waiting at a prompt. Now: 2. B. Then 2 more.')
    for (const _ of [2, 3]) {
      h.store.updateJob(h.job().id, { status: 'failed', error: 'folder not found', finishedAt: 1 })
      await h.later(0)
    }
    expect(h.see()).toMatchObject({ stage: 'ended', failed: 3, skipped: 1, ending: '3 features in a row didn’t work out.' })
  })

  test('in a folder you haven’t trusted yet it waits for you, however long: the next task would only ask the same', async () => {
    const h = setup({ wait: 5 })
    await h.start('uncontrolled')
    const scout = h.job()
    h.store.updateJob(scout.id, { status: 'held', holdReason: UNTRUSTED })
    await h.later(0)
    await h.later(12 * 60)
    await h.later(0)
    expect(h.see()).toMatchObject({ stage: 'finding', job: scout.id })
    expect(h.store.getJob(scout.id)!.status).toBe('held')
    // Trusted in the morning: it goes on where it was.
    h.store.updateJob(scout.id, { status: 'running', holdReason: null })
    await h.done(list('A', 'B'))
    expect(h.see()).toMatchObject({ stage: 'asking', round: 1 })
  })

  test('a task you kill counts as turned down, not as a failure, once it is really gone', async () => {
    const h = setup()
    await h.start('controlled')
    await h.done(list('A', 'B'))
    await h.chains.answer(1, { round: 1, answer: 'all' })
    const a = await h.launch()
    h.store.updateJob(a.id, { status: 'cancelled', error: 'Killed by an app', finishedAt: 1 })
    await h.later(0)
    expect(h.states()).toBe('skipped building')
    expect(h.say().at(-1)).toBe('⏭ shop: 1. A was left out: You stopped it. Now: 2. B.')
  })

  test('a list it can’t read is asked for once more in the same conversation; then it gives up', async () => {
    const h = setup()
    await h.start('controlled')
    const first = await h.done('I think dark mode would be nice.')
    expect(h.see()).toMatchObject({ stage: 'finding', round: 1 })
    expect(h.job()).toMatchObject({ sessionPolicy: 'session', sessionId: first.sessionId, source: 'scout' })
    expect(h.job().prompt).toContain('IDEAS\n1.')
    await h.done('Really, dark mode.')
    expect(h.see()).toMatchObject({ stage: 'ended', ending: `It couldn't read a list of ideas in #2's answer.` })
  })

  test('searches that fail are tried again, three times at most; one you remove ends it', async () => {
    const h = setup()
    await h.start('controlled')
    for (const _ of [1, 2, 3]) {
      h.store.updateJob(h.job().id, { status: 'failed', error: "couldn't start tmux" })
      await h.later(0)
    }
    expect(h.see()).toMatchObject({ stage: 'ended', ending: "It couldn't look for ideas: couldn't start tmux." })
    await h.start('controlled')
    const id = h.job().id
    h.store.updateJob(id, { status: 'cancelled' })
    await h.later(0)
    expect(h.see()).toMatchObject({ id: 2, stage: 'ended', ending: `You stopped #${id}, which was looking for ideas.` })
  })

  test('paused queue: the time to answer stands still, and so does giving up on a task', async () => {
    const h = setup()
    await h.start('controlled')
    await h.done(list('A', 'B'))
    await h.later(4)
    h.pause(true)
    expect(h.chains.busy).toBe(false)
    await h.later(0)
    expect(h.see().ask).toEqual({ kind: 'pick', n: null, until: null, left: 6 * MIN })
    await h.later(500)
    expect(h.see().stage).toBe('asking')
    h.pause(false)
    await h.later(0)
    await h.later(5)
    expect(h.see().stage).toBe('asking')
    await h.later(1)
    expect(h.see().stage).toBe('building')
  })

  test('a restart in the middle changes nothing', async () => {
    const h = setup()
    await h.start('uncontrolled')
    await h.done(list('A', 'B'))
    h.restart()
    await h.later(10)
    expect(h.states()).toBe('building idea')
    h.restart()
    await h.later(10)
    await h.done()
    expect(h.states()).toBe('done building')
    expect(h.store.queued()).toHaveLength(1)
  })
})

describe('where it works', () => {
  test('one at a time in a project; another project is fine; the folder has to be there and allowed', async () => {
    const h = setup()
    await h.start('controlled')
    expect(await h.chains.start({ folder: join(shop, 'web'), kind: 'controlled', source: 'test' })).toMatchObject({ ok: false, code: 'invalid' })
    expect(await h.chains.start({ folder: join(root, 'blog'), kind: 'controlled', source: 'test' })).toMatchObject({ ok: true })
    expect(await h.chains.start({ folder: join(root, 'nope'), kind: 'controlled', source: 'test' })).toMatchObject({ ok: false, code: 'not-found' })
    const other = setup()
    expect(await other.chains.start({ folder: shop, kind: 'controlled', source: 'test', allowed: s => (s.source === 'chain' ? 'not allowed here' : null) })).toMatchObject({ ok: false, code: 'policy', text: 'not allowed here' })
    expect(other.store.queued()).toEqual([])
  })

  test('not a git repo: it builds in the folder itself, and says nothing of a copy', async () => {
    const h = setup()
    h.noRepo()
    await h.start('controlled')
    await h.done(list('A', 'B'))
    await h.chains.answer(1, { round: 1, answer: 'all' })
    expect(h.job()).toMatchObject({ isolate: false, workDir: null, branch: null })
    expect(h.job().prompt).not.toContain('copy of the project')
    await h.done()
    await h.done()
    expect(h.see()).toMatchObject({ stage: 'ended', built: 2, branch: null, open: 0, settle: null })
    expect(h.calls).toEqual([])
  })

  test('its worktree is gone: the next feature gets a new one', async () => {
    const h = setup()
    await h.start('controlled')
    await h.done(list('A', 'B'))
    await h.chains.answer(1, { round: 1, answer: 'all' })
    h.gone.add('/wt/shop')
    await h.done()
    expect(h.job()).toMatchObject({ isolate: true, workDir: null })
  })

  test('Claude switched branches there: the chain follows, so nothing it built is lost', async () => {
    const h = setup()
    await h.start('controlled')
    await h.done(list('A', 'B'))
    await h.chains.answer(1, { round: 1, answer: 'all' })
    await h.launch()
    h.checkout('feature/a')
    const a = await h.done()
    expect(a.branch).toBe('feature/a')
    expect(h.job()).toMatchObject({ branch: 'feature/a', stackedOn: a.id })
  })

  test('a pull request while it runs: what comes after goes on a new branch, the feature being built included', async () => {
    const h = setup()
    await h.start('controlled')
    await h.done(list('A', 'B', 'C'))
    await h.chains.answer(1, { round: 1, answer: 'all' })
    const a = await h.done()
    const b = await h.launch()
    expect(h.chains.builds(a)).toBe(true)
    h.store.updateJob(a.id, { branchNote: 'https://github.com/x/y/pull/1' })
    await h.chains.proposed(a)
    expect(h.store.getJob(b.id)!.branch).toBe('afterhours/2-chain-reaction-part-2')
    expect(h.chains.builds(a)).toBe(false)
    await h.done()
    expect(h.job()).toMatchObject({ branch: 'afterhours/2-chain-reaction-part-2', stackedOn: b.id })
    expect(h.see()).toMatchObject({ open: 1, settle: b.id })
    await h.chains.proposed(h.store.getJob(b.id)!)
    expect(h.see().branch).toBe('afterhours/2-chain-reaction-part-3')
  })

  test('another focus counts from the next list on, or at once for a search that hasn’t started', async () => {
    const h = setup()
    await h.start('uncontrolled')
    expect(await h.chains.direct(1, { focus: 'speed' })).toMatchObject({ ok: true, text: 'Changed, for the ideas it looks for now.' })
    expect(h.job().prompt).toContain('speed: slow screens')
    await h.done(list('A'))
    expect(await h.chains.direct(1, { focus: 'bugs', direction: 'the checkout' })).toMatchObject({ ok: true, text: 'Changed, from the next list of ideas on.' })
    await h.chains.answer(1, { round: 1, answer: 'all' })
    await h.done()
    expect(h.job().prompt).toContain('"the checkout"')
    expect(h.job().prompt).toContain('bugs and tests')
  })

  test('the settings count for the next task: how features work, with which model, how many ideas', async () => {
    const h = setup({ build: 'auto', count: 2, ideas: { model: 'haiku', effort: 'low' }, features: { model: 'fable', effort: null } })
    await h.start('controlled')
    expect(h.job()).toMatchObject({ model: 'haiku', effort: 'low' })
    expect(h.job().prompt).toContain('At most 2.')
    await h.done(list('A', 'B', 'C'))
    expect(h.see().ideas).toHaveLength(2)
    await h.chains.answer(1, { round: 1, answer: 'all' })
    expect(h.job()).toMatchObject({ plan: false, execMode: 'auto', model: 'fable', effort: 'high', workModel: null })
    h.set({ build: 'plan' })
    await h.done()
    expect(h.job()).toMatchObject({ plan: true })
  })

  test('long chains keep their counts, and old ones make room', async () => {
    const h = setup({ wait: 0 })
    await h.start('uncontrolled')
    for (let round = 1; round <= 11; round++) {
      const twelve = Array.from({ length: 12 }, (_, i) => `Idea ${round}-${i}`)
      await h.done(list(...twelve))
      await h.chains.answer(1, { round, answer: 'pick', ideas: [2] })
      await h.done()
      await h.done()
    }
    expect(h.see()).toMatchObject({ stage: 'finding', round: 12, built: 22, skipped: 110 })
    expect(h.see().earlier).toHaveLength(120)
    await h.chains.stop(1, { now: true })
    const more = async (n: number) => {
      for (let i = 0; i < n; i++) {
        await h.start('controlled')
        await h.chains.stop(h.see().id, { now: true })
      }
    }
    await more(22)
    // What it built isn't merged yet, so it stays, however old; the others keep to their number.
    expect(h.chains.get(1)).toMatchObject({ open: 22 })
    expect(h.chains.all()).toHaveLength(22)
    expect(h.chains.get(2)).toBeNull()
    for (const j of h.store.onBranch({ branch: h.chains.get(1)!.branch!, projectDir: h.chains.get(1)!.folder })) h.store.updateJob(j.id, { branchNote: 'Merged' })
    await more(1)
    expect(h.chains.get(1)).toBeNull()
    expect(h.store.kvGet('chain.1')).toBeUndefined()
  })
})

describe('steering one that runs', () => {
  test('what you say waits for the next list, then every search and feature knows it; a controlled one looks once more for it', async () => {
    const h = setup()
    await h.start('controlled', { direction: 'calm colours' })
    await h.done(list('Dark mode', 'Search'))
    expect(await h.chains.direct(1, { note: 'Good so far.\n\nNow more for the phone app.' })).toMatchObject({ ok: true, text: 'Noted, for the next list of ideas. 2 are left on this one.' })
    expect(h.see()).toMatchObject({ stage: 'asking', focus: 'any', direction: 'calm colours', notes: [{ text: 'Good so far.\n\nNow more for the phone app.', used: false }] })
    await h.chains.answer(1, { round: 1, answer: 'pick', ideas: [1] })
    // The feature that starts now is told too, for as far as it's about it.
    expect(h.job().prompt).toContain("Go by it where it's about this feature; the rest is for the ones after it:\n- \"Good so far.\n\nNow more for the phone app.\"")
    await h.done()
    expect(h.see()).toMatchObject({ stage: 'finding', round: 2, notes: [{ used: true }] })
    const scout = h.job()
    expect(scout.source).toBe('scout')
    expect(scout.prompt).toContain('"calm colours"')
    expect(scout.prompt).toContain('Let the list go that way, by the newest most of all, and keep room for the best of the rest:\n- "Good so far.')
    // Nothing new was said since, so after this list it is over.
    await h.done(list('Swipe to delete'))
    await h.chains.answer(1, { round: 2, answer: 'all' })
    await h.done()
    expect(h.see()).toMatchObject({ stage: 'ended', ending: 'Everything you wanted from the list is done.' })
  })

  test('said while it looks: a search still in the queue starts with it, one at work is told, and so is one that was busy', async () => {
    const h = setup()
    await h.start('controlled')
    expect(await h.chains.direct(1, { note: 'the checkout' })).toMatchObject({ ok: true, text: 'Noted, for the ideas it looks for now.' })
    expect(h.job().prompt).toContain('- "the checkout"')
    await h.launch()
    expect(await h.chains.direct(1, { note: 'and speed' })).toMatchObject({ ok: true, text: 'Noted, for the ideas it looks for now.' })
    expect(h.typed).toEqual([expect.stringMatching(/^The person who gets this list has just added something\..+\n\nand speed$/)])
    // A menu is up, say: it's told once that's gone.
    h.listen(false)
    expect(await h.chains.direct(1, { note: 'and tests' })).toMatchObject({ ok: true, text: 'Noted, for the ideas it looks for now.' })
    expect(h.see().notes!.map(n => n.used)).toEqual([true, true, false])
    await h.later(1)
    expect(h.typed).toHaveLength(1)
    h.listen(true)
    await h.later(1)
    expect(h.typed.at(-1)).toEndWith('\n\nand tests')
    expect(h.see().notes!.map(n => n.used)).toEqual([true, true, true])
    await h.later(1)
    expect(h.typed).toHaveLength(2)
    await h.done(list('A'))
    await h.chains.answer(1, { round: 1, answer: 'all' })
    await h.done()
    expect(h.see().stage).toBe('ended')
  })

  test('taken back, its files go with it; nothing to say is said, and one that stops can’t be steered', async () => {
    const h = setup()
    await h.start('controlled', { attachments: ['/up/2026-12-01/0a1b2c3d-plan.pdf'] })
    await h.done(list('A', 'B'))
    await h.chains.direct(1, { note: 'like this', attachments: ['/up/2026-12-02/11223344-look.png'] })
    await h.chains.direct(1, { attachments: ['/up/2026-12-02/55667788-more.png'] })
    expect(h.see().attachments).toEqual(['plan.pdf', 'look.png', 'more.png'])
    expect(h.see().notes!.map(n => n.text)).toEqual(['like this', 'Look at the files I attached.'])
    expect(await h.chains.direct(1, { unnote: h.see().notes![0]!.at })).toMatchObject({ ok: true, text: 'Taken back.' })
    expect(h.see().attachments).toEqual(['plan.pdf', 'more.png'])
    expect(await h.chains.direct(1, { note: '  ' })).toMatchObject({ ok: false, code: 'invalid' })
    await h.chains.answer(1, { round: 1, answer: 'all' })
    await h.chains.stop(1, { now: false })
    expect(await h.chains.direct(1, { note: 'x' })).toMatchObject({ ok: false, code: 'gone', text: 'It stops after the feature it builds now, so there’s nothing left to steer.' })
  })

  test('its files go to every one of its tasks, but not one that has been cleared away since; the ones in use are kept', async () => {
    const h = setup()
    const [a, b] = ['/up/2026-12-01/0a1b2c3d-a.png', '/up/2026-12-01/4e5f6a7b-b.png']
    await h.start('uncontrolled', { attachments: [a!, b!] })
    expect(h.job().attachments).toEqual([a!, b!])
    expect(h.chains.filesInUse).toEqual([a!, b!])
    await h.done(list('A'))
    h.gone.add(b!)
    await h.chains.answer(1, { round: 1, answer: 'all' })
    expect(h.job().attachments).toEqual([a!])
    await h.chains.stop(1, { now: true })
    expect(h.chains.filesInUse).toEqual([])
  })

  test('long words stay whole, with their lines', async () => {
    const h = setup()
    const long = `First this.\n\n${'Then a lot more of it. '.repeat(400)}\nAnd the end.`
    await h.start('uncontrolled', { direction: `  ${long}\n\n\n\n` })
    expect(h.see().direction).toBe(long)
    expect(h.job().prompt).toContain('And the end."')
  })

  test('one from before there were notes takes one', async () => {
    const h = setup()
    await h.start('controlled')
    await h.done(list('A'))
    const { notes: _n, attachments: _a, ...old } = h.store.kvGet<Record<string, unknown>>('chain.1')!
    h.store.kvSet('chain.1', old)
    h.restart()
    expect(h.see()).toMatchObject({ notes: [], attachments: [] })
    expect((await h.chains.direct(1, { note: 'x' })).ok).toBe(true)
  })
})

describe('leaving some of the weekly limit', () => {
  test('an uncontrolled one ends with the feature it builds, once no more than that is left', async () => {
    const h = setup({ keepWeekly: 20, wait: 0 })
    h.used(60)
    await h.start('uncontrolled')
    await h.done(list('A', 'B', 'C'))
    h.used(79.4)
    await h.done()
    expect(h.states()).toBe('done building idea')
    h.used(80)
    await h.done()
    expect(h.see()).toMatchObject({ stage: 'ended', built: 2, skipped: 1, ending: '20% of the weekly limit is left, and it stops at 20%.' })
    expect(h.say().at(-1)).toStartWith('🏁 shop: the chain reaction is over, 2 built, 1 left out. 20% of the weekly limit is left')
  })

  test('reached while it looks: it is over with that, instead of asking which to build', async () => {
    const h = setup({ keepWeekly: 10 })
    await h.start('uncontrolled')
    h.used(93)
    await h.done(list('A', 'B'))
    expect(h.see()).toMatchObject({ stage: 'ended', skipped: 2, ending: '7% of the weekly limit is left, and it stops at 10%.' })
    expect(h.notices.map(n => n.event)).toEqual(['ended'])
  })

  test('what you ask for yourself is still built; then it ends', async () => {
    const h = setup({ keepWeekly: 10 })
    await h.start('uncontrolled')
    await h.done(list('A', 'B', 'C'))
    h.used(95)
    expect(await h.chains.answer(1, { round: 1, answer: 'pick', ideas: [2, 3] })).toMatchObject({ ok: true })
    expect(h.states()).toBe('skipped building picked')
    await h.done()
    expect(h.see()).toMatchObject({ stage: 'ended', built: 1 })
  })

  test('none is started then, and it says which number did that', async () => {
    const h = setup({ keepWeekly: 30 })
    h.used(75)
    expect(await h.chains.start({ folder: shop, kind: 'uncontrolled', source: 'test' })).toMatchObject({ ok: false, code: 'invalid', text: 'It wouldn’t get far: 25% of the weekly limit is left, and it stops at 30%. Settings, Chain reactions, has that number.' })
    expect(h.chains.running()).toEqual([])
    expect(h.store.queued()).toEqual([])
  })

  test('a controlled one, one with nothing set, and one that can’t tell go on', async () => {
    const h = setup({ keepWeekly: 30, wait: 0 })
    h.used(99)
    await h.start('controlled')
    await h.done(list('A', 'B'))
    await h.done()
    expect(h.states()).toBe('done building')
    expect(h.asked).toBe(0)

    const free = setup({ keepWeekly: 0, wait: 0 })
    free.used(99)
    await free.start('uncontrolled')
    await free.done(list('A'))
    expect(free.see().stage).toBe('building')
    expect(free.asked).toBe(0)

    const unknown = setup({ keepWeekly: 30, wait: 0 })
    await unknown.start('uncontrolled')
    await unknown.done(list('A'))
    expect(unknown.see().stage).toBe('building')
    expect(unknown.asked).toBeGreaterThan(0)
  })
})

describe('the list of ideas', () => {
  test('the form it’s asked for, with whatever stands around it', () => {
    expect(parseIdeas(list('Dark mode', 'Search'))).toEqual([
      { title: 'Dark mode', why: 'Dark mode helps', what: 'Build Dark mode in web/app.js' },
      { title: 'Search', why: 'Search helps', what: 'Build Search in web/app.js' },
    ])
  })

  test('markdown, steps inside an idea and more than one paragraph', () => {
    const text = `## What I looked at
1. The README
2. The tests

**IDEAS**

1. **Dark mode.**
   - **Why:** Easier on the eyes at night.
   - **What:** A switch in Settings:
     1. Read the system's setting
     2. Remember the choice

2) \`Search\` box
**Why it matters:** Finding an order takes ages.
What to build: A field above the list.

It filters while you type.`
    expect(parseIdeas(text)).toEqual([
      { title: 'Dark mode', why: 'Easier on the eyes at night.', what: "A switch in Settings:\n     1. Read the system's setting\n     2. Remember the choice" },
      { title: 'Search box', why: 'Finding an order takes ages.', what: 'A field above the list.\n\nIt filters while you type.' },
    ])
  })

  test('without the labels, only a list under its heading counts', () => {
    expect(parseIdeas('IDEAS\n1. Dark mode: a switch in Settings\n2. Search — a field above the list\n3. Export')).toEqual([
      { title: 'Dark mode', why: '', what: 'a switch in Settings' },
      { title: 'Search', why: '', what: 'a field above the list' },
      { title: 'Export', why: '', what: '' },
    ])
    expect(parseIdeas('I read:\n1. the README\n2. the tests')).toBeNull()
    expect(parseIdeas(null)).toBeNull()
    expect(parseIdeas('Nothing.\n\n**NO IDEAS**')).toEqual([])
  })

  test('twelve at most, none of them twice', () => {
    expect(parseIdeas(list('A', 'a.', 'B'))!.map(i => i.title)).toEqual(['A', 'B'])
    expect(parseIdeas(list(...Array.from({ length: 20 }, (_, i) => `Idea ${i}`)))).toHaveLength(12)
  })

  test('what Claude is told: only to look; and to build one thing in a copy, without committing', () => {
    const scout = scoutPrompt({ focus: 'any', direction: '', round: 1, count: 0, reads: false, earlier: [] })
    expect(scout).toContain('change nothing in the project')
    expect(scout).toContain('run it and use it')
    expect(scout).toContain('12 at most')
    expect(scoutPrompt({ focus: 'any', direction: '', round: 1, count: 0, reads: true, earlier: [] })).toContain('You can only read here')
    const feature = featurePrompt({ idea: { title: 'Dark mode', why: 'Nights', what: 'A switch' }, direction: '', folder: '/code/shop', own: true })
    expect(feature.split('\n')[0]).toBe('Dark mode')
    expect(feature).toContain("Don't commit")
  })
})

describe('the text command', () => {
  function terminal(h: ReturnType<typeof setup>, over: Partial<CommandContext> = {}) {
    const ctx = { store: h.store, runner: {} as CommandContext['runner'], chains: h.chains, config: () => ({ ...DEFAULT_CONFIG, aliases: { shop, blog: join(root, 'blog') } }), saveConfig: () => {}, now: () => 1_800_000_000_000, source: 'cli', ...over } as CommandContext
    return (text: string) => runCommand(text, ctx)
  }

  test('starts one, shows its list, takes an answer, stops it', async () => {
    const h = setup()
    const run = terminal(h)
    expect(await run('chain')).toStartWith('No chain reaction is under way.')
    expect(await run('chain forever shop ui: calmer colours')).toBe('Chain reaction started: #1 looks for ideas, then asks you which to build.')
    expect(h.see()).toMatchObject({ kind: 'uncontrolled', focus: 'ui', direction: 'calmer colours', folder: shop })
    expect(await run('chain')).toContain('#1 looks for ideas.')
    await h.done(list('Dark mode', 'Search', 'Export'))
    expect(await run('chain')).toMatch(/^🔁 shop · uncontrolled · round 1 · nothing built\n1\. Dark mode: Dark mode helps\n2\. Search: Search helps\n3\. Export: Export helps\nWithout an answer the first is built at .+\.\nchain pick 1 3/)
    expect(await run('chain pick 1, 3')).toBe('Building 2, one after another, starting with 1. Dark mode.')
    expect(await run('chain')).toContain('Now: 1. Dark mode. Then 1 more.')
    expect(await run('chain steer go more for the phone\nand less for the desktop')).toBe('Noted, for the next list of ideas. One is left on this one.')
    expect(await run('chain')).toContain('For the next ideas: “go more for the phone and less for the desktop”')
    expect(await run('chain steer')).toBe('Say what to keep in mind.')
    expect(await run('chain skip 3')).toBe('Left out 3. Export.')
    expect(await run('chain stop')).toBe('It stops once 1. Dark mode is done.')
    expect(await run('chain stop now')).toBe('Stopped.')
    expect(await run('chain stop')).toBe('No chain reaction is under way.')
  })

  test('a word it doesn’t know is said, nothing starts; several under way are told apart by number', async () => {
    const h = setup()
    const run = terminal(h)
    expect(await run('chain shpo: more tests')).toStartWith('I don\'t know "shpo": it isn\'t a project here.')
    expect(await run('chain')).toStartWith('No chain reaction is under way.')
    await run('chain shop bugs: the checkout')
    await run('chain blog speed')
    expect(h.see()).toMatchObject({ focus: 'speed', direction: '' })
    expect(await run('chain stop')).toBe('Several are under way: say which, e.g. chain 2 stop. (2: blog, 1: shop)')
    expect(await run('chain 1 stop')).toBe('Stopped.')
    expect(await run('chain 9 stop')).toBe('No chain reaction 9.')
    // A device's rules count here too.
    expect(await terminal(h, { guard: () => 'outside the folders' })('chain shop')).toBe('outside the folders')
  })
})

test('its tasks don’t announce themselves; what needs you still does', () => {
  const store = new Store(':memory:')
  const job = store.addJob({ projectDir: shop, prompt: 'Dark mode', plan: true, review: false, execMode: 'auto', model: 'opus', effort: 'high', sessionPolicy: 'new', source: 'chain' }, 1)
  const told = (n: Notice) => toldByChain(n)
  expect(told({ type: 'started', job })).toBe(true)
  expect(told({ type: 'done', job, diff: null, next: null })).toBe(true)
  expect(told({ type: 'failed', job: { ...job, status: 'failed' }, reason: 'x' })).toBe(true)
  expect(told({ type: 'failed', job: { ...job, status: 'held' }, reason: 'x' })).toBe(false)
  expect(told({ type: 'permission', job, code: 'a', tool: 'Bash', detail: 'x', minutes: 1 })).toBe(false)
  expect(told({ type: 'done', job: { ...job, source: 'telegram' }, diff: null, next: null })).toBe(false)
  expect(formatNotice({ type: 'empty' }, {}, 1)).toBe('🏁 Queue empty.')
})
