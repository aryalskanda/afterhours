// What a chain reaction says to Claude, and how it reads the answer: the task that looks for ideas
// ends with a numbered list, and each idea that's built becomes a task of its own.

import type { ChainFocus, ChainIdea } from '@afterhours/protocol'
import { BRAND } from '../shared/brand'

/** One idea as the list has it. */
export interface FoundIdea {
  title: string
  why: string
  what: string
}

/** The most ideas a round has, whatever the setting says. */
export const MAX_IDEAS = 12
/** The longest an idea's "What" gets: the list goes to every phone that listens. */
const MAX_WHAT = 1200

export const FOCUS_LABEL: Record<ChainFocus, string> = {
  any: 'Anything',
  ui: 'UI',
  features: 'New features',
  bugs: 'Bugs and tests',
  speed: 'Speed',
}

const FOCUS_TEXT: Record<ChainFocus, string> = {
  any: 'anything that makes it better: new features, rough edges, missing pieces, bugs',
  ui: 'the interface: layout, spacing, wording, empty, loading and error states, dark mode, small screens, accessibility, and how each action feels',
  features: "new features: things its users would want that it can't do yet",
  bugs: 'bugs and tests: things that break or behave wrongly, cases nobody handled, and tests that are missing or weak',
  speed: 'speed: slow screens, commands or queries, start-up time, needless work, and the size of what it ships',
}

/** How many titles of earlier ideas a prompt carries, of each kind (the newest). */
const REMEMBERED = 60

function remembered(earlier: ChainIdea[]): string[] {
  const titles = (states: ChainIdea['state'][]) => earlier.filter(i => states.includes(i.state)).slice(-REMEMBERED).map(i => `- ${i.title}`)
  const parts: [string, string[]][] = [
    ['Already built:', titles(['done'])],
    ['Turned down:', titles(['skipped'])],
    ["Tried, and it didn't work out:", titles(['failed'])],
  ]
  const shown = parts.filter(([, list]) => list.length > 0).map(([head, list]) => `${head}\n${list.join('\n')}`)
  return shown.length > 0 ? ["What this chain reaction has been through, so don't suggest it again in other words:", ...shown] : []
}

/** The form the list has to have, to be read. */
const LIST_FORM = `IDEAS
1. A title of at most 8 words
Why: one sentence on what it gives the people who use this
What: two to four sentences on what to build, and where
2. The next title
Why: …
What: …`

const LIST_RULES = `End your answer with the list in exactly this form, with nothing after it:

${LIST_FORM}

If nothing is worth adding, end with this line instead:
NO IDEAS`

const quoted = (notes: string[]): string => notes.map(n => `- "${n}"`).join('\n')

/** Asks for features to add. Its first line is the task's title in every list. `notes`: what the user has said since it began. */
export function scoutPrompt(o: { focus: ChainFocus; direction: string; notes?: string[]; round: number; count: number; reads: boolean; earlier: ChainIdea[] }): string {
  const most = o.count > 0 ? Math.min(o.count, MAX_IDEAS) : MAX_IDEAS
  return [
    `Find features to add${o.round > 1 ? ` (round ${o.round})` : ''}`,
    'Find what would improve this project most, and end with a numbered list. Someone picks from the list on their phone, and every feature they pick is then built by a task of its own. So only look and suggest: change nothing in the project.',
    [`Look for ${FOCUS_TEXT[o.focus]}.`, ...(o.direction ? [`In their own words: "${o.direction}"`] : [])].join('\n'),
    ...(o.notes?.length ? [`What they've said since then, the newest last. Let the list go that way, by the newest most of all, and keep room for the best of the rest:\n${quoted(o.notes)}`] : []),
    [
      'How to look:',
      '- Read the project first: its README, its structure, its recent commits, its open to-dos and its tests. Work out what it is and who uses it.',
      o.reads
        ? '- You can only read here, so judge from the code what using it is like.'
        : '- Then run it and use it the way they would, and note what is missing, awkward or broken. Use a free port, and stop every server you started before you answer.',
    ].join('\n'),
    [
      'What belongs on the list:',
      '- Things a user would notice and want, not refactoring for its own sake.',
      '- Each one is a single piece of work that stands on its own, since any of the others may be left out.',
      "- Each one is concrete enough for someone who hasn't seen this conversation to build it.",
      `- The best first. ${o.count > 0 ? `At most ${most}.` : `As many as are really worth it, ${most} at most.`}`,
    ].join('\n'),
    ...remembered(o.earlier),
    LIST_RULES,
  ].join('\n\n')
}

/** Asks once more, in the same conversation, for a list that couldn't be read. */
export function againPrompt(): string {
  return `List the features again\n\nI couldn't read a list in your answer. Give it once more, with the features you found.\n\n${LIST_RULES}`
}

/** Goes before a note that's typed into a search already at work. */
export function notePrompt(): string {
  return "The person who gets this list has just added something. Let the list go that way too, and still end with it in the form I gave you:"
}

/** Asks for one feature. Its first line is the task's title in every list, and its commit's message. */
export function featurePrompt(o: { idea: Pick<ChainIdea, 'title' | 'why' | 'what'>; direction: string; notes?: string[]; folder: string; own: boolean }): string {
  const { idea } = o
  return [
    idea.title,
    ...(idea.what ? [idea.what] : []),
    ...(idea.why ? [`Why: ${idea.why}`] : []),
    ...(o.direction ? [`What the user said about all of these features: "${o.direction}"`] : []),
    ...(o.notes?.length ? [`What they've said since then, the newest last. Go by it where it's about this feature; the rest is for the ones after it:\n${quoted(o.notes)}`] : []),
    [
      'This is one of several features that are built one after another, each by its own task. Nobody may be around to answer, so decide the small things yourself.',
      '- Build this feature and nothing else.',
      ...(o.own
        ? [
            `- You're in a copy of the project made for this work. Things git ignores may be missing: install the dependencies the way the project does, and if it needs a file like .env, copy it from ${o.folder}, but only if git ignores it here too. Change nothing in ${o.folder}.`,
          ]
        : []),
      '- Run it and try the feature the way a user would, on a free port, and fix what is wrong. Then run the project’s own checks and tests, and add tests where the project has them.',
      '- Stop every server and background command you started before you finish.',
      ...(o.own ? [`- Don't commit, push or switch branches: ${BRAND.name} commits your work when you're done.`] : []),
      '- End with two or three sentences: what changed, and how you checked it.',
    ].join('\n'),
  ].join('\n\n')
}

// --- reading the list ---------------------------------------------------------

/** Markdown around a word or a line: bold, code, heading marks. */
const bare = (s: string) =>
  s
    .replace(/^\s*#{1,6}\s+/, '')
    .replace(/\*\*|__|`/g, '')
    .trim()

const START = /^\s{0,3}(?:#{1,6}\s*)?(?:[-*•]\s+)?(?:\*\*|__)?\s*(\d{1,2})\s*[.)]\s*(?:\*\*|__)?\s*(\S.*)$/
const LABEL = /^\s*(?:[-*•]\s+)?(?:\*\*|__)?\s*(why|what)\b[^:：]{0,20}[:：]\s*(?:\*\*|__)?\s*(.*)$/i

interface Block {
  title: string
  lines: string[]
}

/** The numbered blocks; with `labelled`, only numbers that a "Why:" or "What:" follows (not steps inside one). */
function blocks(lines: string[], labelled: boolean): Block[] {
  const out: Block[] = []
  lines.forEach((line, at) => {
    const m = START.exec(line)
    const next = lines.slice(at + 1).find(l => l.trim())
    const starts = m && !LABEL.test(line) && (!labelled || (next !== undefined && LABEL.test(next)))
    if (starts) out.push({ title: m[2]!, lines: [] })
    else out.at(-1)?.lines.push(line)
  })
  return out
}

const cut = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s)

/** A title on its own: without the marks around it or a full stop. */
const titled = (s: string) => cut(bare(s).replace(/\s+/g, ' ').replace(/[.:;,\s]+$/, ''), 90)

function read(block: Block, labelled: boolean): FoundIdea {
  if (!labelled) {
    // "1. Dark mode: a switch in Settings" on one line, perhaps with more below.
    const line = bare(block.title)
    const at = /\s[—–-]\s|:\s/.exec(line)
    const rest = [at ? line.slice(at.index + at[0].length) : '', ...block.lines.map(bare)].join('\n').trim()
    return { title: titled(at ? line.slice(0, at.index) : line), why: '', what: cut(rest, MAX_WHAT) }
  }
  const parts = { why: [] as string[], what: [] as string[] }
  let into: 'why' | 'what' | null = null
  for (const line of block.lines) {
    const m = LABEL.exec(line)
    if (m) into = m[1]!.toLowerCase() as 'why' | 'what'
    if (into) parts[into].push(m ? m[2]! : line)
  }
  const text = (list: string[]) => list.join('\n').replace(/\*\*|__/g, '').trim()
  return { title: titled(block.title), why: cut(text(parts.why).replace(/\s+/g, ' '), 400), what: cut(text(parts.what), MAX_WHAT) }
}

/** The list an answer ends with: null when there's none to read, empty when it says there's nothing to add. */
export function parseIdeas(answer: string | null): FoundIdea[] | null {
  const all = (answer ?? '').replace(/\r/g, '').split('\n').filter(l => !/^\s*```/.test(l))
  const word = (l: string) => bare(l).replace(/[:.\s]+$/, '').toLowerCase()
  const head = all.findLastIndex(l => word(l) === 'ideas')
  const lines = head >= 0 ? all.slice(head + 1) : all
  const found = blocks(lines, true)
  const labelled = found.length > 0
  // Without the labels, only what stands under the heading is a list of ideas: numbers elsewhere may be anything.
  const list = labelled ? found : head >= 0 ? blocks(lines, false) : []
  const seen = new Set<string>()
  const ideas = list
    .map(b => read(b, labelled))
    .filter(i => {
      const key = sameTitle(i.title)
      if (!key || seen.has(key)) return false
      seen.add(key)
      return true
    })
    .slice(0, MAX_IDEAS)
  if (ideas.length > 0) return ideas
  return all.some(l => word(l) === 'no ideas') ? [] : null
}

/** What two titles have to share to be the same idea: their letters and digits. */
export function sameTitle(title: string): string {
  return title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
}
