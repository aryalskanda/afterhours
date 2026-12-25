// A chain reaction in plain words: for the log, pushes and the terminal (the bot and the apps draw
// their own).

import type { ChainIdea, ChainInfo } from '@afterhours/protocol'
import { oneLine, projectLabel } from './format'
import { formatClock } from './limits'

/** What a chain's news are about. */
export interface ChainNews {
  event: 'ideas' | 'step' | 'ended'
  chain: ChainInfo
  /** The feature that has just ended. */
  last: ChainIdea | null
  /** Nobody answered in time, so it went ahead by itself. */
  waited: boolean
}

/** "2. Search": an idea as every message names it. */
export const named = (i: Pick<ChainIdea, 'n' | 'title'>): string => `${i.n}. ${i.title}`

export const plural = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 's'}`

/** "5 built, 1 failed, 2 left out"; without the ones there are none of. */
export function tally(c: Pick<ChainInfo, 'built' | 'failed' | 'skipped'>): string {
  const parts = [c.built ? `${c.built} built` : '', c.failed ? `${c.failed} failed` : '', c.skipped ? `${c.skipped} left out` : ''].filter(Boolean)
  return parts.join(', ') || 'nothing built'
}

/** What it does when nobody answers, and when. */
export function withoutAnswer(c: ChainInfo, now: number): string {
  const what = c.ask?.kind === 'next' ? 'it’s built too' : c.kind === 'controlled' ? (c.ideas.length === 1 ? 'it’s built' : 'they’re all built') : 'the first is built'
  if (!c.ask || c.ask.until === null) return `The queue is paused, so there’s no hurry. After that, without an answer, ${what}.`
  const late = c.ask.kind === 'next' && c.stage === 'building' && c.ask.until <= now
  return `Without an answer ${what} ${late ? 'after this one' : `at ${formatClock(c.ask.until, now)}`}.`
}

/** What became of the feature that has just ended. */
export function outcomeOf(i: ChainIdea): string {
  if (i.state === 'done') return `${named(i)} is done${i.note ? ` (${i.note})` : ''}.`
  return i.state === 'failed' ? `${named(i)} didn’t work out: ${(i.note ?? 'no reason given').replace(/[.\s]+$/, '')}.` : `${named(i)} was left out${i.note ? `: ${i.note}` : ''}.`
}

/** What it does now, and what's after that. */
export function nowAndNext(c: ChainInfo): string {
  const now = c.ideas.find(i => i.state === 'building')
  const next = c.ask?.kind === 'next' ? c.ideas.find(i => i.n === c.ask!.n) : undefined
  const waiting = c.ideas.filter(i => i.state === 'picked').length
  return [
    now ? `Now: ${named(now)}.` : c.stage === 'finding' ? 'Looking for new ideas.' : '',
    c.stopping ? 'Then it stops.' : next ? `Next: ${named(next)}, unless you say no.` : waiting ? `Then ${waiting} more.` : '',
  ]
    .filter(Boolean)
    .join(' ')
}

/** Where a chain stands, for the terminal: its list while it asks, else what it does and what's next. */
export function chainStatus(c: ChainInfo, aliases: Record<string, string>, now: number): string {
  const kept = c.stopping ? [] : (c.notes ?? []).filter(n => !n.used).map(n => `\nFor the next ideas: “${oneLine(n.text, 160)}”`)
  const head = `🔁 ${projectLabel(c.folder, aliases)} · ${c.kind} · round ${c.round} · ${tally(c)}${kept.join('')}`
  if (c.stage === 'finding') return `${head}\n#${c.job} looks for ideas.`
  if (c.ask?.kind === 'pick') return `${head}\n${c.ideas.map(i => `${named(i)}${i.why ? `: ${oneLine(i.why, 160)}` : ''}`).join('\n')}\n${withoutAnswer(c, now)}\nchain pick 1 3 · chain all · chain more (other ideas) · chain steer <words> · chain stop`
  const answers = c.ask ? `\n${withoutAnswer(c, now)}\nchain go · chain skip · chain pick <numbers> · chain steer <words> · chain stop` : c.stopping ? '' : '\nchain steer <words>: for the next ideas · chain stop: after this one · chain stop now'
  return `${head}\n${nowAndNext(c)}${answers}`
}

export function chainText(n: ChainNews, aliases: Record<string, string>, now: number): string {
  const c = n.chain
  const where = projectLabel(c.folder, aliases)
  if (n.event === 'ideas') {
    const list = c.ideas.map(i => `${named(i)}${i.why ? `: ${oneLine(i.why, 160)}` : ''}`).join('\n')
    const how = c.ask ? `Which ones? ${withoutAnswer(c, now)}` : c.kind === 'controlled' ? 'It builds them one after another.' : 'It starts with the first.'
    return `💡 ${where}: ${plural(c.ideas.length, 'idea')}. ${how}\n${list}`
  }
  if (n.event === 'ended') return `🏁 ${where}: the chain reaction is over, ${tally(c)}. ${c.ending ?? ''}`.trim()
  const mark = !n.last ? '▶️' : n.last.state === 'done' ? '✅' : n.last.state === 'failed' ? '❌' : '⏭'
  return `${mark} ${where}: ${[n.last ? outcomeOf(n.last) : n.waited ? 'No answer, so it goes ahead.' : '', nowAndNext(c)].filter(Boolean).join(' ')}`
}
