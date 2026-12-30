// What a task's chat, branch, commits and pull request are called. By default nothing in them says
// which program ran the task: they read as if you had asked Claude Code yourself. A machine's owner can
// put a label on them, and give branches the form their company uses.
//
// The engine, the apps and `cq web` share this, so the example you see as you type is the name a task gets.

export interface Naming {
  /** Put in front of chats, commits and branches, to tell them from your own; null for none. */
  label: string | null
  /** The form branches have here, like "feature/{words}"; null for the usual. */
  branches: string | null
}

export const PLAIN: Naming = { label: null, branches: null }
/** The label offered when it's turned on. */
export const USUAL_LABEL = 'Afterhours'
export const MAX_LABEL = 30
export const MAX_PATTERN = 80

/** Words in a branch's name, and how many more it may take when that name is taken. */
const WORDS = 5
const MORE_WORDS = 10
/** How far it counts (-2, -3…) once there are no more words. */
const MOST_TRIES = 99

/** "Add a dark mode toggle!" → "add-a-dark-mode-toggle". Empty when there's no letter or digit in it. */
export function slugOf(text: string, words: number, max: number): string {
  const all = text.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  return all.split('-').slice(0, words).join('-').slice(0, max).replace(/-+$/, '')
}

/** A ticket's ID in a prompt: "ABC-123". Not what only looks like one (UTF-8, SHA-256). */
export function ticketIn(text: string): string | null {
  const ids = text.match(/\b[A-Z][A-Z0-9]{1,9}-\d+\b/g) ?? []
  return ids.find(id => !/^(UTF|SHA|ISO|GPT|RFC|AES|RSA|CVE|MD|ES|HTTP|TLS|IPV|COVID)-/.test(id)) ?? null
}

/** Why git, or a terminal you paste the name into, wouldn't take this as a branch's name; null when both do. */
export function branchProblem(name: string): string | null {
  if (!name) return 'It needs a name.'
  if (/[^A-Za-z0-9._/+-]/.test(name)) return 'Use letters, digits and - _ . / + only.'
  if (/^[-/.]|[/.]$|\/\/|\.\.|\/[.-]/.test(name)) return 'Git doesn’t take a branch name like that.'
  if (/\.lock(\/|$)/i.test(name) || /^head$/i.test(name)) return 'Git doesn’t take a branch name like that.'
  return null
}

/** Why branches can't have this form, in a sentence; null when they can. */
export function patternProblem(pattern: string): string | null {
  if (pattern.length > MAX_PATTERN) return `That’s too long: ${MAX_PATTERN} characters at most.`
  if (pattern.split('{words}').length !== 2) return 'It needs {words} once: the words of the task go there.'
  const unknown = /\{(?!words\}|user\}|ticket\})[^}]*\}?/.exec(pattern)
  if (unknown) return `There’s no ${unknown[0]}: use {words}, {user} and {ticket}.`
  // With everything there, and with what may be missing left out.
  return branchProblem(fill(pattern, { words: 'words', user: 'user', ticket: 'ABC-1' })) ?? branchProblem(fill(pattern, { words: 'words', user: null, ticket: null }))
}

/** A form filled in. What there is none of goes, with the - or / after it (or before it, at the end). */
export function fill(pattern: string, parts: { words: string; user: string | null; ticket: string | null }): string {
  let name = pattern
  for (const [key, value] of [['{user}', parts.user], ['{ticket}', parts.ticket]] as const) {
    while (name.includes(key)) {
      const at = name.indexOf(key)
      const before = name.slice(0, at)
      const after = name.slice(at + key.length)
      if (value) name = before + value + after
      else name = /^[-_./]/.test(after) ? before + after.slice(1) : before.replace(/[-_./]$/, '') + after
    }
  }
  return name.replace('{words}', parts.words)
}

/**
 * The names a task's branch may have, the best first: the caller takes the first that's free. The form
 * set on the machine, else the label with the task's number, else just the task's words. When a name is
 * taken the next has more of the words, then a number, and still the same form, which a company's rules
 * may insist on. `text`: what the task is about. `user`: git's user name.
 */
export function branchNames(naming: Naming, task: { id: number; text: string; user?: string | null }): string[] {
  const pattern = naming.branches && !patternProblem(naming.branches) ? naming.branches : null
  const ticket = pattern?.includes('{ticket}') ? ticketIn(task.text) : null
  const text = ticket ? task.text.replace(ticket, ' ') : task.text
  const short = slugOf(text, WORDS, 40) || 'task'
  const longer = Array.from({ length: MORE_WORDS - WORDS }, (_, i) => slugOf(text, WORDS + 1 + i, 60)).filter(s => s.length > short.length)
  const words = [short, ...new Set(longer), ...Array.from({ length: MOST_TRIES - 1 }, (_, i) => `${short}-${i + 2}`)]
  const user = task.user ? slugOf(task.user, 3, 30) || null : null
  const label = naming.label ? slugOf(naming.label, 3, 20) : ''
  const plain = words.filter(w => !branchProblem(w))
  if (pattern) return [...words.map(w => fill(pattern, { words: w, user, ticket })).filter(n => !branchProblem(n)), ...plain]
  return label ? words.map(w => `${label}/${task.id}-${w}`) : plain
}

/** "Afterhours: Add dark mode"; after a label that ends in a sign, without the colon: "🌙 Add dark mode". */
export function labelled(label: string | null, text: string): string {
  return label ? `${labelStart(label)}${text}` : text
}

export function labelStart(label: string): string {
  return /[\p{L}\p{N}]$/u.test(label) ? `${label}: ` : `${label} `
}

/** The first line of a task's commit. */
export function commitSubject(naming: Naming, id: number, title: string): string {
  return naming.label ? `${naming.label} #${id}: ${title}` : title
}

/** The message of the commit that merges a branch; without a label, git's own. `range`: "#14", or "#13–#15". */
export function mergeSubject(naming: Naming, branch: string, range: string, title: string): string {
  return naming.label ? `Merge ${naming.label} ${range}: ${title}` : `Merge branch '${branch}'`
}

/** What a task would be called with these settings, for the example beside them. */
export function exampleNames(naming: Naming): { chat: string; branch: string; commit: string } {
  const title = 'Add a dark mode toggle'
  return {
    chat: labelled(naming.label, title),
    // The ticket only where the form has a place for it.
    branch: branchNames(naming, { id: 14, text: naming.branches?.includes('{ticket}') ? `ABC-123 ${title}` : title, user: 'sam' })[0]!,
    commit: commitSubject(naming, 14, title),
  }
}
