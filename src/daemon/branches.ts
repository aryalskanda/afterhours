// A finished task's own branch: merged into your checkout, or thrown away. The same for apps (the
// router, which checks a device's rules first) and the Telegram bot.

import { mergeSubject, PLAIN, type Naming } from '@afterhours/protocol'
import { inChain, type Job } from '../shared/types'
import { signed, type Attribution } from './attribution'
import { oneLine, taskTitle } from './format'
import type { Store } from './store'
import type { git as gitModule } from './system'

export type BranchGit = Pick<typeof gitModule, 'mergeBranch' | 'discardBranch' | 'pullRequest'>

/** What the chain reactions know of branches: each builds feature after feature on one (chains.ts). */
export interface ChainBranches {
  /** Whether one still builds on this task's branch. */
  builds(job: Job): boolean
  /** The branch went into a pull request: what's built next goes on a new one. */
  proposed(job: Job): Promise<void>
  /** What a feature is for, in a sentence. */
  why(job: number): string | null
}

export async function settleBranch(
  store: Store,
  git: BranchGit,
  id: number,
  action: 'merge' | 'discard' | 'pr',
  /**
   * `all`: said knowing that the features of a chain reaction go together. `naming`: what the machine
   * has its work called. `attribution`: what Claude Code signs with in a folder.
   */
  o: { chains?: ChainBranches; all?: boolean; naming?: Naming; attribution?: (dir: string) => Attribution } = {},
): Promise<{ ok: true; text: string } | { ok: false; code: 'not-found' | 'invalid' | 'gone' | 'failed'; text: string }> {
  const asked = store.getJob(id)
  if (!asked) return { ok: false, code: 'not-found', text: `No task #${id}.` }
  if (!asked.branch) return { ok: false, code: 'invalid', text: `#${asked.id} didn't run on its own branch.` }
  if (asked.status === 'queued' || asked.status === 'running' || asked.status === 'held') return { ok: false, code: 'gone', text: `#${asked.id} hasn't finished.` }
  // Tasks can share a branch (a chain reaction's features, replies in one conversation): it's settled
  // for all of them, and the newest stands for it.
  const together = asked.branchNote === null ? store.onBranch(asked) : [asked]
  const job = together[0] ?? asked
  // And the ones it builds on whose branches are still open: merging or proposing it takes their work too.
  const others = stackBelow(store, job, together)
  const tasks = [job, ...others].sort((a, b) => a.id - b.id)
  const range = tasks.length > 1 ? `#${tasks[0]!.id}–#${tasks.at(-1)!.id}` : `#${job.id}`
  // Something still at work in a worktree keeps it, and what it hasn't finished stays out.
  const working = (j: Job): Job | undefined => store.running().find(r => r.id !== j.id && r.workDir !== null && r.workDir === j.workDir)
  const inUse = (j: Job): boolean => Boolean(o.chains?.builds(j) || working(j))
  const features = tasks.filter(inChain)
  const title = features.length > 1 ? oneLine(features.map(taskTitle).join(', '), 72) : oneLine(taskTitle(job), 72)
  const naming = o.naming ?? PLAIN
  if (action === 'merge') {
    const done = await git.mergeBranch(job.projectDir, job.branch!, job.workDir, mergeSubject(naming, job.branch!, range, title), { keep: inUse(job), rest: title })
    if (!done.ok) return { ok: false, code: 'failed', text: done.text }
    store.updateJob(job.id, { branchNote: done.text })
    const gone = new Set([job.branch])
    for (const b of others) {
      store.updateJob(b.id, { branchNote: `Merged with #${job.id}` })
      if (gone.has(b.branch) || inUse(b)) continue
      gone.add(b.branch)
      await git.discardBranch(b.projectDir, b.branch!, b.workDir, { merged: true })
    }
    return { ok: true, text: others.length > 0 ? `${done.text} It has the work of ${range}.` : done.text }
  }
  if (action === 'pr') {
    const line = (t: Job) => {
      const why = o.chains?.why(t.id)
      // Its number means nothing to who reads it there, and GitHub would link it to an issue of theirs.
      return `- ${naming.label ? `#${t.id}: ` : ''}${oneLine(taskTitle(t), 100)}${why ? `. ${why}` : ''}`
    }
    const listed = tasks.length > 1 ? `${features.length > 1 ? 'Features built one after another' : naming.label ? 'This builds on earlier tasks' : 'This has several changes'}, one commit each:\n${tasks.map(line).join('\n')}\n\n` : ''
    // What a chain reaction tells Claude is for Claude (it names folders on this computer): only the feature itself goes in.
    const intro = !inChain(job) ? `${job.prompt}\n\n` : tasks.length > 1 ? '' : `${taskTitle(job)}${o.chains?.why(job.id) ? `. ${o.chains.why(job.id)}` : ''}\n\n`
    const from = naming.label ? `From ${naming.label} task${tasks.length > 1 ? 's' : ''} ${range}.` : (o.attribution?.(job.workDir ?? job.projectDir).pr ?? '')
    const body = signed(`${intro}${listed}${job.summary ?? ''}`.trimEnd(), from)
    const pr = await git.pullRequest(job.workDir ?? job.projectDir, job.branch!, title, body)
    if (!pr.ok) return { ok: false, code: 'failed', text: pr.text }
    store.updateJob(job.id, { branchNote: pr.url ?? pr.text })
    for (const b of others) store.updateJob(b.id, { branchNote: `In #${job.id}'s pull request` })
    if (o.chains?.builds(job)) await o.chains.proposed(job)
    return { ok: true, text: pr.text }
  }
  if (o.chains?.builds(job)) return { ok: false, code: 'invalid', text: 'A chain reaction still builds on this branch: stop it first.' }
  const busy = working(job)
  if (busy) return { ok: false, code: 'invalid', text: `#${busy.id} is at work on this branch: wait until it's done.` }
  const mine = tasks.filter(t => t.branch === job.branch)
  if (mine.filter(inChain).length > 1 && !o.all) {
    return { ok: false, code: 'invalid', text: `#${asked.id} shares its branch with the other features of its chain reaction (${range}). They're thrown away together, from the chain reaction.` }
  }
  // Thrown away under a task that builds on it, that one's branch would lose its base.
  const above = mine.flatMap(t => store.stackedOnto(t.id)).filter(a => a.branchNote === null && a.status !== 'cancelled' && !mine.some(t => t.id === a.id))
  if (above.length > 0) {
    return { ok: false, code: 'invalid', text: `#${above[0]!.id} builds on #${job.id}: discard #${above[0]!.id} first, or merge it (that merges both).` }
  }
  const done = await git.discardBranch(job.projectDir, job.branch!, job.workDir)
  if (!done.ok) return { ok: false, code: 'failed', text: done.text }
  for (const t of mine) store.updateJob(t.id, { branchNote: 'Discarded' })
  return { ok: true, text: `Threw away ${job.branch}${mine.length > 1 ? `, with the work of ${mine.length} tasks` : ''}.` }
}

/** The tasks `job` builds on, nearest first, while their branches are still open; and `together`, the ones that share its branch, with theirs. */
export function stackBelow(store: Store, job: { id?: number; stackedOn: number | null }, together: Job[] = []): Job[] {
  const out = new Map(together.filter(t => t.id !== job.id).map(t => [t.id, t]))
  const seen = new Set<number>()
  for (const from of [job, ...together]) {
    let id = from.stackedOn
    while (id !== null && !seen.has(id)) {
      seen.add(id)
      const below = store.getJob(id)
      if (!below || !below.branch || below.branchNote !== null) break
      if (id !== job.id) out.set(id, below)
      id = below.stackedOn
    }
  }
  return [...out.values()]
}
