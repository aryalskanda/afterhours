// Chain reactions: Claude looks for features to add to a project, you pick which ones to build (or
// it goes ahead when you don't answer), and they're built one after another on one branch. A
// controlled one is over with its list; an uncontrolled one looks for new ideas again and again
// until you stop it. Each step is an ordinary task, queued only when its turn comes: your own tasks
// go first, and limits, pauses and requests work as they always do. Kept on the machine, so
// Telegram and every app see the same ones.

import { existsSync, statSync } from 'node:fs'
import type { ChainAsk, ChainFocus, ChainIdea, ChainInfo, ChainKind, ChainSettings } from '@afterhours/protocol'
import type { Config } from '../shared/config'
import { samePath, within } from '../shared/paths'
import { CHAIN, SCOUT, type Job, type JobSpec } from '../shared/types'
import type { ChainBranches } from './branches'
import { againPrompt, featurePrompt, MAX_IDEAS, parseIdeas, sameTitle, scoutPrompt } from './chain-ideas'
import { named, plural, type ChainNews } from './chain-text'
import { excerpt, oneLine } from './format'
import type { Notice } from './notify'
import { STOPPED, UNTRUSTED, type Runner } from './runner'
import type { Store } from './store'
import type { git as gitModule } from './system'

/** Time that only runs while the queue does: when it's up, or what's left of it while the queue is paused. */
interface Clock {
  until: number | null
  left: number | null
}

/** A chain as it's kept. */
interface Chain {
  id: number
  kind: ChainKind
  folder: string
  focus: ChainFocus
  direction: string
  stage: ChainInfo['stage']
  /** Asked to stop: once the feature being built is done, or right away. */
  stopping: 'after' | 'now' | null
  round: number
  /** The task at work: looking for ideas, or building one. */
  job: number | null
  scout: number | null
  ideas: ChainIdea[]
  earlier: ChainIdea[]
  /** What became of the ideas `earlier` has no room for any more. */
  before: { done: number; failed: number; skipped: number }
  ask: ChainAsk | null
  /** You picked from this list yourself, so what you left out isn't asked about again. */
  chosen: boolean
  /** Look for other ideas next, whatever this list still has. */
  again: boolean
  /** This round's list couldn't be read, so it was asked for once more. */
  reread: boolean
  /** Tasks in a row that failed, and lists in a row that had nothing new. */
  fails: number
  empty: number
  /** The task at work is paused on something: it's given up when the time is. */
  held: (Clock & { reason: string }) | null
  /** Where features are built: their worktree, its branch, and the task that branch started from. */
  workDir: string | null
  branch: string | null
  below: number | null
  /** The folder isn't a git repo with a commit, so they're built in it. */
  inPlace: boolean
  startedAt: number
  endedAt: number | null
  ending: string | null
}

export type ChainGit = Pick<typeof gitModule, 'head' | 'branchOf' | 'snapshot' | 'dropChanges' | 'catchUp' | 'branchOff' | 'removeEmpty'>

export interface ChainsDeps {
  store: Store
  runner: Pick<Runner, 'enqueue' | 'kill' | 'goingDown' | 'paused'>
  git: ChainGit
  config: () => Config
  notify: (notice: Notice) => void
  now: () => number
  log: (line: string) => void
  /** Whether a folder is there (tests have none). */
  exists?: (path: string) => boolean
}

export type ChainReply = { ok: true; chain: ChainInfo; text: string } | { ok: false; code: 'not-found' | 'invalid' | 'policy' | 'gone'; text: string }

/** Who ends a chain's task when the chain does. */
const NAME = 'the chain reaction'
/** This many failures in a row, and it stops: something is wrong that more tries won't fix. */
const MAX_FAILS = 3
/** And this many lists in a row without a new idea: there's nothing left to do. */
const MAX_EMPTY = 2
/** A paused task gets at least this long (minutes), whatever the wait: it may go on by itself. */
const MIN_HOLD = 5
/** How many ideas of earlier rounds are kept one by one, and how many chains that are over and settled. */
const MAX_EARLIER = 120
const MAX_ENDED = 20
const INDEX = 'chains'
const key = (id: number) => `chain.${id}`

/** What marks a task as a chain's: its `group`. */
export const chainGroup = (id: number) => `chain-${id}`

export class Chains implements ChainBranches {
  private readonly list: Chain[]
  private last: Promise<unknown> = Promise.resolve()
  private ticking = false
  private complainedAt = 0

  constructor(private readonly d: ChainsDeps) {
    this.list = (d.store.kvGet<number[]>(INDEX) ?? []).map(id => d.store.kvGet<Chain>(key(id))).filter((c): c is Chain => Boolean(c))
  }

  // --- what there is --------------------------------------------------------------

  private get active(): Chain[] {
    return this.list.filter(c => c.stage !== 'ended')
  }

  /** The ones under way, the newest first. */
  running(): ChainInfo[] {
    return this.active.map(c => this.info(c))
  }

  /** Every one, the newest first, with its earlier rounds. */
  all(): ChainInfo[] {
    return this.list.map(c => ({ ...this.info(c), earlier: c.earlier }))
  }

  get(id: number): ChainInfo | null {
    const c = this.list.find(x => x.id === id)
    return c ? { ...this.info(c), earlier: c.earlier } : null
  }

  /** The one a task belongs to. */
  of(job: Pick<Job, 'group'>): ChainInfo | null {
    const id = /^chain-(\d+)$/.exec(job.group ?? '')?.[1]
    return id ? this.get(Number(id)) : null
  }

  /** Whether one still has something to do: the computer stays awake for it, as it does for the queue. */
  get busy(): boolean {
    return !this.d.runner.paused && this.active.length > 0
  }

  private get settings(): ChainSettings {
    return this.d.config().chain
  }

  private info(c: Chain): ChainInfo {
    const count = (state: 'done' | 'failed' | 'skipped') => c.before[state] + [...c.earlier, ...c.ideas].filter(i => i.state === state).length
    const open = c.branch ? this.d.store.onBranch({ branch: c.branch, projectDir: c.folder }) : []
    const built = [...c.earlier, ...c.ideas].findLast(i => i.state === 'done' && i.job !== null)
    return {
      id: c.id,
      kind: c.kind,
      folder: c.folder,
      focus: c.focus,
      direction: c.direction,
      stage: c.stage,
      stopping: c.stopping !== null,
      round: c.round,
      job: c.job,
      scout: c.scout,
      ideas: c.ideas,
      ask: c.ask,
      built: count('done'),
      failed: count('failed'),
      skipped: count('skipped'),
      startedAt: c.startedAt,
      endedAt: c.endedAt,
      ending: c.ending,
      branch: c.branch,
      settle: open[0]?.id ?? null,
      open: open.filter(j => j.source === CHAIN).length,
      outcome: open.length === 0 && built ? (this.d.store.getJob(built.job!)?.branchNote ?? null) : null,
    }
  }

  // --- from you -------------------------------------------------------------------

  /** Starts one. `allowed` checks its tasks the way the device asking may queue them. */
  start(o: { folder: string; kind: ChainKind; focus?: ChainFocus; direction?: string; source: string; allowed?: (spec: JobSpec) => string | null }): Promise<ChainReply> {
    return this.turn(async () => {
      if (!isDir(o.folder)) return refuse('not-found', `There's no folder ${o.folder}.`)
      const there = this.active.find(c => within(c.folder, o.folder) || within(o.folder, c.folder))
      if (there) return refuse('invalid', `A chain reaction is already under way in ${there.folder}. One at a time: stop that one first.`)
      const c: Chain = {
        id: Math.max(0, ...this.list.map(x => x.id)) + 1,
        kind: o.kind,
        folder: o.folder,
        focus: o.focus ?? 'any',
        direction: oneLine(o.direction ?? '', 2000),
        stage: 'finding',
        stopping: null,
        round: 0,
        job: null,
        scout: null,
        ideas: [],
        earlier: [],
        before: { done: 0, failed: 0, skipped: 0 },
        ask: null,
        chosen: false,
        again: false,
        reread: false,
        fails: 0,
        empty: 0,
        held: null,
        workDir: null,
        branch: null,
        below: null,
        inPlace: (await this.d.git.head(o.folder)) === null,
        startedAt: this.d.now(),
        endedAt: null,
        ending: null,
      }
      const why = o.allowed?.(this.scoutSpec(c)) ?? o.allowed?.(this.featureSpec(c, { title: 'x', why: '', what: '' }))
      if (why) return refuse('policy', why)
      this.list.unshift(c)
      // One with features still to merge stays: they're settled together, through it.
      for (const old of this.list.filter(x => x.stage === 'ended' && this.info(x).settle === null).slice(MAX_ENDED)) {
        this.list.splice(this.list.indexOf(old), 1)
        this.d.store.kvDelete(key(old.id))
      }
      this.nextRound(c)
      this.save(c)
      this.d.store.kvSet(INDEX, this.list.map(x => x.id))
      this.d.log(`chain ${c.id}: started, ${c.kind}, from ${o.source}`)
      const then = this.settings.wait === 0 ? 'and builds what it finds' : 'then asks you which to build'
      return this.reply(c, `Chain reaction started: #${c.job} looks for ideas, ${then}.${this.d.runner.paused ? ' The queue is paused, so it starts when you resume it.' : ''}`)
    })
  }

  /**
   * Your say in what gets built of the current list. What has started stays; a list that has moved
   * on says so. `n` is the idea `go` and `skip` are about, `ideas` the ones `pick` is.
   */
  answer(id: number, o: { round: number; answer: 'pick' | 'all' | 'go' | 'skip' | 'more'; ideas?: number[]; n?: number }): Promise<ChainReply> {
    return this.turn(async () => {
      const c = this.list.find(x => x.id === id)
      if (!c) return refuse('not-found', 'No such chain reaction.')
      if (c.stage === 'ended') return refuse('gone', 'That chain reaction is over.')
      if (o.round !== c.round || c.stage === 'finding') return refuse('gone', 'That list is from an earlier round: it has moved on.')
      if (c.stopping) return refuse('gone', 'It stops after the feature it builds now.')
      // Ideas you left out can still be picked; ones that started can't be changed.
      const open = c.ideas.filter(i => i.job === null)
      const asking = c.stage === 'asking'
      switch (o.answer) {
        case 'pick':
        case 'all': {
          const wanted = o.answer === 'all' ? open.map(i => i.n) : (o.ideas ?? []).filter(n => open.some(i => i.n === n))
          if (wanted.length === 0) return refuse('invalid', open.length > 0 ? 'Pick at least one, or ask for other ideas.' : 'Everything on this list has started already.')
          for (const i of open) i.state = wanted.includes(i.n) ? 'picked' : 'skipped'
          c.chosen = true
          c.again = false
          c.ask = null
          const list = open.filter(i => i.state === 'picked')
          if (asking) await this.advance(c, { quiet: true })
          this.save(c)
          if (!asking) return this.reply(c, `After this one: ${list.map(named).join(', ')}.`)
          return this.reply(c, list.length === 1 ? `Building ${named(list[0]!)}.` : `Building ${list.length}, one after another, starting with ${named(list[0]!)}.`)
        }
        case 'go':
        case 'skip': {
          const idea = open.find(i => i.n === o.n)
          if (!idea) return refuse('gone', c.ideas.some(i => i.n === o.n) ? 'That one has started already.' : 'That one isn’t on the list.')
          idea.state = o.answer === 'go' ? 'picked' : 'skipped'
          const mine = c.ask?.kind === 'next' && c.ask.n === idea.n
          if (o.answer === 'go') {
            if (mine) c.ask = null
            // The question was about the whole list, and this is the answer to it.
            if (c.ask?.kind === 'pick') c.ask = null
            if (asking) await this.advance(c, { quiet: true })
            this.save(c)
            return this.reply(c, asking ? `Building ${named(idea)}.` : `${named(idea)} is next.`)
          }
          if (mine) this.askNext(c)
          if (asking && !c.ideas.some(i => i.state === 'idea' || i.state === 'picked')) await this.advance(c, { quiet: true })
          this.save(c)
          const after = this.info(c)
          const next = after.ask?.kind === 'next' ? after.ideas.find(i => i.n === after.ask!.n) : undefined
          return this.reply(c, `Left out ${named(idea)}.${next ? ` Next: ${named(next)}.` : after.stage === 'finding' ? ' Looking for new ideas.' : ''}`)
        }
        case 'more': {
          for (const i of open) i.state = 'skipped'
          c.again = true
          c.ask = null
          if (asking) await this.advance(c, { quiet: true })
          this.save(c)
          return this.reply(c, asking ? 'Looking for other ideas.' : 'It looks for other ideas after this one.')
        }
      }
    })
  }

  /** Another focus or direction, from the next list on. A search that hasn't started yet takes it at once. */
  direct(id: number, o: { focus?: ChainFocus; direction?: string }): Promise<ChainReply> {
    return this.turn(() => {
      const c = this.list.find(x => x.id === id)
      if (!c) return refuse('not-found', 'No such chain reaction.')
      if (c.stage === 'ended') return refuse('gone', 'That chain reaction is over.')
      if (o.focus) c.focus = o.focus
      if (o.direction !== undefined) c.direction = oneLine(o.direction, 2000)
      const scout = c.stage === 'finding' && c.job !== null ? this.d.store.getJob(c.job) : null
      const waits = scout?.status === 'queued' && !c.reread
      if (waits) this.d.store.updateJob(scout.id, { prompt: this.scoutSpec(c).prompt })
      this.save(c)
      return this.reply(c, waits ? 'Changed, for the ideas it looks for now.' : 'Changed, from the next list of ideas on.')
    })
  }

  /** Stops it once the feature being built is done, or now: then what that one hasn't finished is dropped. */
  stop(id: number, o: { now: boolean }): Promise<ChainReply> {
    return this.turn(async () => {
      const c = this.list.find(x => x.id === id)
      if (!c) return refuse('not-found', 'No such chain reaction.')
      if (c.stage === 'ended') return refuse('gone', 'That chain reaction is already over.')
      const idea = c.ideas.find(i => i.state === 'building')
      this.d.log(`chain ${c.id}: asked to stop ${o.now || !idea ? 'now' : 'after the feature it builds'}`)
      if (idea && !o.now) {
        c.stopping = 'after'
        c.ask = null
        this.save(c)
        return this.reply(c, `It stops once ${named(idea)} is done.`)
      }
      c.stopping = 'now'
      this.save(c)
      await this.halt(c, true)
      const { open, branch } = this.info(c)
      return this.reply(c, `Stopped.${open ? ` ${plural(open, 'feature')} on ${branch}.` : ''}`)
    })
  }

  // --- moving on --------------------------------------------------------------------

  /** Call after every pass of the queue: moves each chain on when its task has ended, or its time is up. */
  async tick(): Promise<void> {
    if (this.ticking) return
    this.ticking = true
    try {
      for (const c of this.active) {
        await this.turn(() => this.step(c)).catch(err => {
          // A full disk, say: the same every two seconds until it's sorted out.
          if (this.d.now() - this.complainedAt < 60_000) return
          this.complainedAt = this.d.now()
          this.d.log(`chain ${c.id}: ${err instanceof Error ? (err.stack ?? err.message) : err}`)
        })
      }
    } finally {
      this.ticking = false
    }
  }

  private async step(c: Chain): Promise<void> {
    if (c.stage === 'ended') return
    if ([this.runClock(c.ask), this.runClock(c.held)].includes(true)) this.save(c)
    // The daemon stopped halfway through a stop.
    if (c.stopping === 'now') return this.halt(c)
    if (c.stage === 'asking') {
      if (c.ask && !this.isUp(c.ask)) return
      return this.goAhead(c)
    }
    const job = c.job === null ? null : this.d.store.getJob(c.job)
    if (!job) return this.finish(c, 'The task it was waiting for is gone.')
    await this.settleIn(c, job)
    if (job.status === 'queued' || job.status === 'running' || job.status === 'held') return this.watch(c, job)
    // A killed task's processes end, and where it left the files is noted, before anything is cleared.
    if (this.d.runner.goingDown(job.id)) return
    if (c.stage === 'finding') return this.found(c, job)
    return this.ended(c, job)
  }

  /** The time to answer is up. */
  private async goAhead(c: Chain): Promise<void> {
    const open = c.ideas.filter(i => i.state === 'idea')
    if (c.ask?.kind !== 'next' && c.kind === 'controlled') for (const i of open) i.state = 'picked'
    else {
      const next = open.find(i => i.n === c.ask?.n) ?? open[0]
      if (next) next.state = 'picked'
    }
    c.ask = null
    await this.advance(c, { waited: true })
  }

  /**
   * A task paused on something nobody settles is given up after a while, so the chain goes on. One
   * you paused waits for you, and so does one whose folder you haven't trusted yet: the next task
   * would only ask the same.
   */
  private async watch(c: Chain, job: Job): Promise<void> {
    if (job.status !== 'held' || job.holdReason === STOPPED || job.holdReason === UNTRUSTED) {
      if (c.held) {
        c.held = null
        this.save(c)
      }
      return
    }
    if (!c.held) {
      c.held = { reason: job.holdReason ?? 'it was paused', ...this.clock(Math.max(this.settings.wait, MIN_HOLD)) }
      this.save(c)
      return
    }
    if (this.isUp(c.held)) await this.d.runner.kill(job.id, { by: NAME })
  }

  /** The search for ideas is over: its list, or another try. */
  private async found(c: Chain, job: Job): Promise<void> {
    const held = c.held
    c.held = null
    // It only looked: whatever it left in the chain's worktree goes.
    if (job.workDir) await this.drop(c, job)
    if (job.status !== 'done') {
      if (job.status === 'cancelled' && !held) return this.finish(c, `You stopped #${job.id}, which was looking for ideas.`)
      c.fails++
      if (c.fails >= MAX_FAILS) return this.finish(c, `It couldn't look for ideas: ${reasonOf(job, held)}.`)
      this.look(c)
      return this.save(c)
    }
    const list = parseIdeas(job.lastMessage)
    if (list === null) {
      if (c.reread) return this.finish(c, `It couldn't read a list of ideas in #${job.id}'s answer.`)
      c.reread = true
      c.job = c.scout = this.d.runner.enqueue({ ...this.scoutSpec(c), prompt: againPrompt(), isolate: false, sessionPolicy: 'session', sessionId: job.sessionId ?? undefined }).id
      return this.save(c)
    }
    c.fails = 0
    // Said before, and built or turned down: not news.
    const known = new Set(c.earlier.filter(i => i.state !== 'failed').map(i => sameTitle(i.title)))
    const most = this.settings.count || MAX_IDEAS
    c.ideas = list
      .filter(i => !known.has(sameTitle(i.title)))
      .slice(0, most)
      .map((i, at) => ({ round: c.round, n: at + 1, ...i, state: 'idea', job: null, note: null }))
    this.d.log(`chain ${c.id}: ${plural(c.ideas.length, 'idea')} in round ${c.round} (#${job.id})`)
    if (c.ideas.length === 0) {
      c.empty++
      if (c.kind === 'controlled' || c.empty >= MAX_EMPTY) return this.finish(c, c.round === 1 ? 'It found nothing worth adding.' : 'It found nothing more worth adding.')
      this.nextRound(c)
      return this.save(c)
    }
    c.empty = 0
    c.job = null
    c.stage = 'asking'
    c.ask = this.settings.wait > 0 ? { kind: 'pick', n: null, ...this.clock(this.settings.wait) } : null
    this.save(c)
    this.tell(c, 'ideas')
    if (!c.ask) {
      if (c.kind === 'controlled') for (const i of c.ideas) i.state = 'picked'
      await this.advance(c, { quiet: true })
    }
  }

  /** The task that built a feature has ended, one way or another. */
  private async ended(c: Chain, job: Job): Promise<void> {
    const idea = c.ideas.find(i => i.job === job.id)
    const held = c.held
    c.held = null
    if (idea && job.status === 'done') {
      idea.state = 'done'
      idea.note = job.summary
      c.fails = 0
      await this.followBranch(c, job)
    } else if (idea) {
      const you = job.status === 'cancelled' && !held
      idea.state = you ? 'skipped' : 'failed'
      idea.note = you ? 'You stopped it' : reasonOf(job, held)
      if (!you) c.fails++
      await this.drop(c, job)
    }
    this.d.log(`chain ${c.id}: #${job.id} ${idea?.state ?? 'ended'}`)
    if (c.fails >= MAX_FAILS && !c.stopping) return this.finish(c, `${MAX_FAILS} features in a row didn’t work out.`, idea)
    await this.advance(c, { last: idea })
  }

  /** Nothing is being built: what comes next, and a word about it (`quiet`: you asked for it, so you know). */
  private async advance(c: Chain, o: { last?: ChainIdea; waited?: boolean; quiet?: boolean } = {}): Promise<void> {
    if (c.stopping) return this.finish(c, 'You stopped it.', o.last)
    const picked = c.ideas.find(i => i.state === 'picked')
    const left = c.again || !this.oneByOne(c) ? undefined : c.ideas.find(i => i.state === 'idea')
    let waited = o.waited ?? false
    if (picked) await this.build(c, picked)
    else if (left && c.ask && !this.isUp(c.ask)) {
      // It was quicker than you: the next one keeps the time you have to say no.
      c.stage = 'asking'
      c.job = null
    } else if (left) {
      waited ||= c.ask !== null
      await this.build(c, left)
    } else if (c.again || c.kind === 'uncontrolled') this.nextRound(c)
    else return this.finish(c, 'Everything you wanted from the list is done.', o.last)
    this.save(c)
    if (!o.quiet) this.tell(c, 'step', o.last, waited)
  }

  /** Whether it goes through the list by itself, asking about each: nobody picked from it. */
  private oneByOne(c: Chain): boolean {
    return c.kind === 'uncontrolled' && !c.chosen
  }

  private askNext(c: Chain): void {
    const next = this.oneByOne(c) && !c.again && !c.stopping ? c.ideas.find(i => i.state === 'idea') : undefined
    c.ask = next && this.settings.wait > 0 ? { kind: 'next', n: next.n, ...this.clock(this.settings.wait) } : null
  }

  /** The list is done with; another one is looked for. */
  private nextRound(c: Chain): void {
    for (const i of c.ideas) if (i.state === 'idea' || i.state === 'picked') i.state = 'skipped'
    // Its text is with its task from here on.
    c.earlier.push(...c.ideas.map(i => ({ ...i, what: '' })))
    for (const i of c.earlier.splice(0, Math.max(0, c.earlier.length - MAX_EARLIER))) c.before[i.state as keyof Chain['before']]++
    c.ideas = []
    c.ask = null
    c.round++
    c.chosen = c.again = c.reread = false
    this.look(c)
  }

  private look(c: Chain): void {
    this.checkDir(c)
    c.job = c.scout = this.d.runner.enqueue(this.scoutSpec(c)).id
    c.stage = 'finding'
  }

  /** Queues the task that builds an idea; meanwhile, the one after it is asked about. */
  private async build(c: Chain, idea: ChainIdea): Promise<void> {
    this.checkDir(c)
    // What you've merged since (and anything else in your checkout) is there for the next one.
    if (c.workDir && !this.othersThere(c)) await this.d.git.catchUp(c.folder, c.workDir)
    const job = this.d.runner.enqueue(this.featureSpec(c, idea))
    idea.state = 'building'
    idea.job = c.job = job.id
    c.stage = 'building'
    this.askNext(c)
    this.d.log(`chain ${c.id}: builds idea ${idea.n} of round ${c.round} as #${job.id}`)
  }

  private async halt(c: Chain, quiet = false): Promise<void> {
    const job = c.job === null ? null : this.d.store.getJob(c.job)
    const idea = c.ideas.find(i => i.state === 'building')
    if (job && (job.status === 'queued' || job.status === 'running' || job.status === 'held')) {
      await this.settleIn(c, job)
      await this.d.runner.kill(job.id, { by: NAME })
    }
    if (idea) {
      const done = job?.status === 'done'
      idea.state = done ? 'done' : 'skipped'
      idea.note = done ? job.summary : 'Stopped before it was done'
    }
    await this.drop(c, job)
    await this.finish(c, 'You stopped it.', undefined, quiet)
  }

  private async finish(c: Chain, why: string, last?: ChainIdea, quiet = false): Promise<void> {
    for (const i of c.ideas) if (i.state === 'idea' || i.state === 'picked') i.state = 'skipped'
    c.stage = 'ended'
    c.stopping = c.ask = c.held = c.job = null
    c.endedAt = this.d.now()
    c.ending = why
    // A branch with nothing on it that isn't merged or proposed already is of no use.
    if (c.workDir && c.branch && !this.othersThere(c) && this.d.store.onBranch({ branch: c.branch, projectDir: c.folder }).length === 0 && (await this.d.git.removeEmpty(c.folder, c.branch, c.workDir))) {
      c.workDir = c.branch = null
    }
    this.save(c)
    this.d.log(`chain ${c.id}: over after round ${c.round}`)
    if (!quiet) this.tell(c, 'ended', last)
  }

  // --- its tasks ----------------------------------------------------------------------

  private scoutSpec(c: Chain): JobSpec {
    const { ideas, scout, count } = this.settings
    const d = this.d.config().defaults
    const reads = scout === 'plan'
    return {
      projectDir: c.folder,
      prompt: scoutPrompt({ focus: c.focus, direction: c.direction, round: c.round, count, reads, earlier: c.earlier }),
      plan: false,
      review: false,
      execMode: reads ? 'plan' : 'auto',
      model: ideas.model ?? d.model,
      effort: ideas.effort ?? d.effort,
      sessionPolicy: 'new',
      // Running the app may leave files behind, so it never happens in your checkout.
      isolate: !reads && !c.workDir && !c.inPlace,
      // What earlier rounds built is on the chain's branch.
      ...(c.workDir ? { workDir: c.workDir } : {}),
      group: chainGroup(c.id),
      source: SCOUT,
    }
  }

  private featureSpec(c: Chain, idea: Pick<ChainIdea, 'title' | 'why' | 'what'>): JobSpec {
    const { features, build } = this.settings
    const d = this.d.config().defaults
    const plan = build === 'plan'
    return {
      projectDir: c.folder,
      prompt: featurePrompt({ idea, direction: c.direction, folder: c.folder, own: !c.inPlace }),
      plan,
      review: false,
      execMode: 'auto',
      model: features.model ?? d.model,
      effort: features.effort ?? d.effort,
      workModel: plan && !features.model ? (d.workModel ?? null) : null,
      workEffort: plan && !features.effort ? (d.workEffort ?? null) : null,
      sessionPolicy: 'new',
      // The first one gets a branch in a worktree of its own; the others are built there too.
      isolate: !c.workDir && !c.inPlace,
      ...(c.workDir ? { workDir: c.workDir, branch: c.branch, stackedOn: this.newest(c) ?? c.below } : {}),
      group: chainGroup(c.id),
      source: CHAIN,
    }
  }

  /** The last feature finished on the chain's branch: what the next one builds on. */
  private newest(c: Chain): number | null {
    return [...c.earlier, ...c.ideas].findLast(i => i.state === 'done' && i.job !== null && this.d.store.getJob(i.job)?.branch === c.branch)?.job ?? null
  }

  /** The first task that needed a worktree has started: the chain keeps it. */
  private async settleIn(c: Chain, job: Job): Promise<void> {
    if (c.workDir || c.inPlace || !job.isolate || job.launches === 0) return
    if (job.workDir) {
      c.workDir = job.workDir
      c.branch = job.branch ?? (await this.d.git.branchOf(job.workDir))
      c.below = job.stackedOn
      // A search has no branch, so nothing of it is stacked on anything.
      if (job.source === SCOUT) this.d.store.updateJob(job.id, { stackedOn: null })
    } else c.inPlace = true
    this.save(c)
  }

  /** Told not to, Claude may still have switched branches: the work is on that one now. */
  private async followBranch(c: Chain, job: Job): Promise<void> {
    if (!c.workDir) return
    const on = await this.d.git.branchOf(c.workDir)
    if (!on || on === c.branch) return
    this.d.log(`chain ${c.id}: #${job.id} moved to another branch; the chain follows`)
    c.branch = on
    this.d.store.updateJob(job.id, { branch: on })
  }

  /** What an unfinished task left behind goes, so it can't slip into the next one's commit. It stays to be seen as the task's diff. */
  private async drop(c: Chain, job: Job | null): Promise<void> {
    if (!c.workDir || this.othersThere(c)) return
    // Usually noted as it ended; a big project can take longer than a kill waits for.
    if (job && job.launches > 0 && this.d.store.getJob(job.id)?.endTree === null) {
      const tree = await this.d.git.snapshot(c.workDir)
      if (tree) this.d.store.updateJob(job.id, { endTree: tree })
    }
    await this.d.git.dropChanges(c.workDir)
  }

  /** Whether another task (a reply to one of its conversations) is at work in the chain's worktree. */
  private othersThere(c: Chain): boolean {
    return this.d.store.running().some(j => j.id !== c.job && j.workDir !== null && j.workDir === c.workDir)
  }

  /** Its worktree was removed (merged by hand, say): the next feature gets a new one. */
  private checkDir(c: Chain): void {
    if (c.workDir && !(this.d.exists ?? existsSync)(c.workDir)) c.workDir = c.branch = c.below = null
  }

  // --- its branch, for branches.ts ------------------------------------------------------

  private onBranch(job: Pick<Job, 'branch' | 'projectDir'>): Chain | undefined {
    return this.active.find(c => c.branch !== null && c.branch === job.branch && samePath(c.folder, job.projectDir))
  }

  builds(job: Job): boolean {
    return this.onBranch(job) !== undefined
  }

  /** Its branch is in a pull request now: what's being built, and what comes after, goes on a new one from there. */
  proposed(job: Job): Promise<void> {
    return this.turn(async () => {
      const c = this.onBranch(job)
      if (!c?.workDir || !c.branch) return
      const [, base, part] = /^(.*?)(?:-part-(\d+))?$/.exec(c.branch)!
      for (let n = Number(part ?? 1) + 1; n < 100; n++) {
        const name = `${base}-part-${n}`
        if (!(await this.d.git.branchOff(c.workDir, name))) continue
        c.branch = name
        c.below = job.id
        const now = c.job === null ? null : this.d.store.getJob(c.job)
        if (now?.branch) this.d.store.updateJob(now.id, { branch: name })
        this.d.log(`chain ${c.id}: goes on on ${name}`)
        return this.save(c)
      }
      this.d.log(`chain ${c.id}: couldn't start a new branch after the pull request`)
    })
  }

  why(job: number): string | null {
    for (const c of this.list) {
      const idea = [...c.ideas, ...c.earlier].find(i => i.job === job)
      if (idea) return idea.why || null
    }
    return null
  }

  // --- small things -----------------------------------------------------------------------

  private clock(minutes: number): Clock {
    const ms = minutes * 60_000
    return this.d.runner.paused ? { until: null, left: ms } : { until: this.d.now() + ms, left: null }
  }

  private isUp(t: Clock): boolean {
    return t.until !== null && this.d.now() >= t.until
  }

  /** Stops a clock while the queue is paused, and starts it again after. True when it changed. */
  private runClock(t: Clock | null): boolean {
    if (!t) return false
    const now = this.d.now()
    if (this.d.runner.paused && t.until !== null) {
      t.left = Math.max(0, t.until - now)
      t.until = null
      return true
    }
    if (!this.d.runner.paused && t.until === null) {
      t.until = now + (t.left ?? 0)
      t.left = null
      return true
    }
    return false
  }

  /** One thing at a time, so an answer never lands in the middle of a step. */
  private turn<T>(run: () => T | Promise<T>): Promise<T> {
    const mine = this.last.then(run)
    this.last = mine.catch(() => {})
    return mine
  }

  private save(c: Chain): void {
    this.d.store.kvSet(key(c.id), c)
  }

  private reply(c: Chain, text: string): ChainReply {
    return { ok: true, chain: this.info(c), text }
  }

  private tell(c: Chain, event: ChainNews['event'], last?: ChainIdea, waited = false): void {
    // As it is now: the chain goes on changing after it's sent.
    this.d.notify({ type: 'chain', event, chain: structuredClone(this.info(c)), last: last ? { ...last } : null, waited })
  }
}

const refuse = (code: Extract<ChainReply, { ok: false }>['code'], text: string): ChainReply => ({ ok: false, code, text })

const reasonOf = (job: Job, held: { reason: string } | null): string => excerpt(oneLine(held?.reason ?? job.error ?? 'it ended without an answer', 300), 300)

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}
