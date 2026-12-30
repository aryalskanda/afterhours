// Changing what the machine has its work called (Config.naming): the same for an app, `cq web`, the
// bot and `cq label` / `cq branches`, with the same words back.

import { exampleNames, labelStart, MAX_LABEL, patternProblem, USUAL_LABEL, type Naming, type NamingInfo } from '@afterhours/protocol'

export const namingInfo = (naming: Naming): NamingInfo => ({ ...naming, example: exampleNames(naming) })

/** The settings with a change made, or why not. What's left out stays; empty or null turns it off. */
export function changeNaming(now: Naming, change: Partial<Naming>): { ok: true; naming: Naming } | { ok: false; error: string } {
  const naming = { ...now }
  if (change.label !== undefined) {
    naming.label = change.label?.replace(/\s+/g, ' ').trim() || null
    if (naming.label && naming.label.length > MAX_LABEL) return { ok: false, error: `That label is too long: ${MAX_LABEL} characters at most.` }
    if (naming.label && /[\p{Cc}]/u.test(naming.label)) return { ok: false, error: 'A label is a word or two, or an emoji.' }
  }
  if (change.branches !== undefined) {
    naming.branches = change.branches?.trim() || null
    const problem = naming.branches && patternProblem(naming.branches)
    if (problem) return { ok: false, error: problem }
  }
  return { ok: true, naming }
}

export function labelText(naming: Naming): string {
  if (!naming.label) return 'No label: chats, branches, commits and pull requests of new tasks say nothing of Afterhours.'
  return `New tasks are labelled: a chat starts with “${labelStart(naming.label).trim()}”, a commit reads “${exampleNames(naming).commit}”.`
}

export function branchesText(naming: Naming): string {
  return `${naming.branches ? `Branches have the form ${naming.branches}` : 'Branches are named after the task'}, for example ${exampleNames(naming).branch}.`
}

/** `label`, `label on|off|<text>`, `branches`, `branches off|<form>`: the settings changed, if they are, and what to say. */
export function namingCommand(word: 'label' | 'branches', rest: string, now: Naming): { ok: boolean; text: string; naming?: Naming } {
  const said = rest.trim()
  const text = word === 'label' ? labelText : branchesText
  const usage = word === 'label' ? 'Change it with label <text>, label on or label off.' : 'Change it with branches <form>, like branches feature/{words}, or branches off. {user} and {ticket} can be in it too.'
  if (!said) return { ok: true, text: `${text(now)}\n${usage}` }
  const value = /^(off|none|default)$/i.test(said) ? null : word === 'label' && /^on$/i.test(said) ? (now.label ?? USUAL_LABEL) : said
  const r = changeNaming(now, { [word]: value })
  return r.ok ? { ok: true, text: text(r.naming), naming: r.naming } : { ok: false, text: r.error }
}
