// The line Claude Code signs its commits and pull requests with, for the ones made here after its work:
// they say the same as if it had made them. Its own settings decide: `attribution`, or the older
// includeCoAuthoredBy, in the managed settings, the project's or yours.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { CLAUDE_DIR } from './sessions'

export interface Attribution {
  /** At the end of a commit's message; empty for none. */
  commit: string
  /** At the end of a pull request; empty for none. */
  pr: string
}

export const NO_ATTRIBUTION: Attribution = { commit: '', pr: '' }
const USUAL: Attribution = {
  commit: 'Co-Authored-By: Claude <noreply@anthropic.com>',
  pr: '🤖 Generated with [Claude Code](https://claude.com/claude-code)',
}

const MANAGED: Partial<Record<NodeJS.Platform, string>> = {
  darwin: '/Library/Application Support/ClaudeCode',
  linux: '/etc/claude-code',
  win32: 'C:\\Program Files\\ClaudeCode',
}

function settingsAt(path: string): Record<string, unknown> {
  try {
    const read: unknown = JSON.parse(readFileSync(path, 'utf8'))
    return read && typeof read === 'object' ? (read as Record<string, unknown>) : {}
  } catch {
    // Not there, or not to be read: Claude Code goes by the others too.
    return {}
  }
}

/** What Claude Code would sign with in the project at `dir`. */
export function attributionIn(dir: string, o: { claudeDir?: string; managed?: string | null } = {}): Attribution {
  const managed = o.managed === undefined ? MANAGED[process.platform] : o.managed
  // The first that says something counts.
  const all = [
    ...(managed ? [join(managed, 'managed-settings.json')] : []),
    join(dir, '.claude', 'settings.local.json'),
    join(dir, '.claude', 'settings.json'),
    join(o.claudeDir ?? CLAUDE_DIR, 'settings.json'),
  ].map(settingsAt)
  const said = (key: keyof Attribution): string | undefined => {
    for (const { attribution: a } of all) {
      if (a === false) return ''
      const text = a && typeof a === 'object' ? (a as Record<string, unknown>)[key] : undefined
      if (typeof text === 'string') return text
    }
  }
  const [commit, pr] = [said('commit'), said('pr')]
  if (commit === undefined && pr === undefined) {
    return all.find(s => typeof s.includeCoAuthoredBy === 'boolean')?.includeCoAuthoredBy === false ? NO_ATTRIBUTION : USUAL
  }
  return { commit: commit ?? USUAL.commit, pr: pr ?? USUAL.pr }
}

/** A message, and under it the line it's signed with. */
export const signed = (message: string, line: string): string => (line ? `${message}\n\n${line}` : message)
