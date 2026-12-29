// What was installed on this computer for Afterhours, and wasn't there before: ~/.afterhours/added has
// one thing a line, with the package manager that has it where there is one ("tmux apt-get"). The
// installers (install.sh, install.ps1) and cq add to it as they go, and `cq uninstall --all` offers to
// remove each. The tmux in ~/.afterhours/bin isn't in it: it goes with the folder.

import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { paths } from './config'

/**
 * Two aren't programs. `linger` is a setting: Linux keeps your services running after you log out.
 * `polkit-rule` is the file, named after it, that lets this keep the computer awake with nobody logged
 * in (platform/linux-lid.ts): only root can look whether it's there. `earlier` says that what was
 * installed before this note began isn't in it.
 */
export type Added = 'tmux' | 'git' | 'curl' | 'claude' | 'apple-tools' | 'linger' | 'polkit-rule' | 'earlier'

function append(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  appendFileSync(file, text, { mode: 0o600 })
}

/** Notes that `what` was just installed, by the package manager `by` if one did it. */
export function noteAdded(what: Added, by = '', file = paths.added): void {
  append(file, `${`${what} ${by}`.trim()}\n`)
}

/** Makes the note, with nothing in it yet: without one, nobody knows whether anything was added (readAdded). */
export function startNote(file = paths.added): void {
  append(file, '')
}

/** What was installed, each with the package manager that has it ('' without one); null if nobody noted it. */
export function readAdded(file = paths.added): Map<string, string> | null {
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return null
  }
  // PowerShell ends its lines with \r\n.
  const lines = text.split('\n').map(line => line.trim().split(/\s+/))
  return new Map(lines.filter(([what]) => what).map(([what, by = '']) => [what!, by]))
}
