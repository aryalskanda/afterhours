import type { ExecMode } from '../shared/types'

// Recognizers for the few Claude Code screens cq answers with keystrokes. They work on
// `tmux capture-pane` text, so they key on stable wording rather than layout.

export interface MenuOption {
  n: number
  label: string
  focused: boolean
}

const OPTION_RE = /^\s*(❯\s*)?(\d+)\.\s+(.*\S)\s*$/

function optionsAfter(screen: string, marker: RegExp): MenuOption[] {
  const lines = screen.split('\n')
  const start = lines.findIndex(l => marker.test(l))
  if (start < 0) return []
  const options: MenuOption[] = []
  for (const line of lines.slice(start + 1)) {
    const m = OPTION_RE.exec(line)
    if (m) options.push({ n: Number(m[2]), label: m[3]!, focused: Boolean(m[1]) })
  }
  return options
}

/**
 * "Yes, I trust this folder"; since Claude Code 2.1.358 also "this folder and its repository", and
 * "this repository" (in a worktree). Not the one that takes in your home folder as well: that is
 * more than the project, so it's asked about like any other menu.
 */
const TRUSTS = 'Yes, I trust this (?:folder(?: and its repository)?|repository)[ \\t]*$'
const TRUST_OPTION = new RegExp(TRUSTS, 'm')
const TRUST_CHOSEN = new RegExp(`❯\\s*${TRUSTS}`, 'm')

/** "Quick safety check: Is this a project you created or one you trust?", or "Trust this repository?". Focus starts on "No, exit". */
export function trustDialog(screen: string): { present: boolean; yesFocused: boolean } {
  const present = TRUST_OPTION.test(screen) && /No, exit|Quick safety check/.test(screen)
  return { present, yesFocused: TRUST_CHOSEN.test(screen) }
}

/**
 * Claude Code's theme picker ("To change this later, run /theme"), which it can show before a
 * session starts (after an account switch, with no theme saved). Enter keeps the one selected.
 */
export function themeDialog(screen: string): boolean {
  return /run \/theme/.test(screen) && /Dark mode/.test(screen) && /Light mode/.test(screen)
}

/**
 * "Adding a new directory: <dir> … Is this a directory you created or one you trust?", shown for
 * --add-dir (and a folder Claude is asked to add) since Claude Code 2.1.3xx. Focus starts on
 * "No, exit", so Enter there ends Claude.
 */
export function addDirDialog(screen: string): { present: boolean; dir: string | null; yesFocused: boolean } {
  const present = /Adding a new directory/.test(screen) && /Yes, add it/.test(screen)
  if (!present) return { present: false, dir: null, yesFocused: false }
  const lines = screen.split('\n')
  const at = lines.findLastIndex(l => /Adding a new directory/.test(l))
  // The folder is on the next line (capture-pane -J joins a long one that wrapped).
  const dir = lines.slice(at + 1).map(l => l.trim()).find(Boolean) ?? null
  return { present, dir, yesFocused: /❯\s*Yes, add it/.test(screen) }
}

/** A Claude Code dialog with "No, exit" selected: Enter would end the session. */
export function exitSelected(screen: string): boolean {
  return /❯\s*No, exit/.test(screen)
}

const PLAN_MARKER = /Would you like to proceed\?/

/** The plan approval dialog shown after Claude calls ExitPlanMode. */
export function planDialog(screen: string): { present: boolean; options: MenuOption[] } {
  if (!PLAN_MARKER.test(screen) || !/plan/i.test(screen)) return { present: false, options: [] }
  return { present: true, options: optionsAfter(screen, PLAN_MARKER) }
}

export interface PlanChoice {
  option: MenuOption
  /** The dialog didn't offer the job's mode: approve with manual edits and switch on the next permission prompt. */
  switchAfter?: ExecMode
}

export function choosePlanOption(options: MenuOption[], execMode: ExecMode): PlanChoice | null {
  const find = (re: RegExp) => options.find(o => re.test(o.label))
  // An ask task never approves a plan (the runner answers the dialog with feedback instead).
  if (execMode === 'plan') return null
  const wanted: Record<Exclude<ExecMode, 'plan'>, RegExp> = {
    auto: /auto mode/i,
    acceptEdits: /auto-accept|accept edits/i,
    bypassPermissions: /bypass/i,
  }
  const exact = find(wanted[execMode])
  if (exact) return { option: exact }
  const fallback = find(/manually approve/i) ?? options.find(o => /^yes\b/i.test(o.label))
  return fallback ? { option: fallback, switchAfter: execMode } : null
}

export function feedbackOption(options: MenuOption[]): MenuOption | undefined {
  return options.find(o => /tell claude what to change|keep planning/i.test(o.label))
}

/** Claude Code's own auto-continue is armed and counting down to the reset. */
export function autoContinueArmed(screen: string): boolean {
  return /continuing automatically/i.test(screen)
}

// --- any other menu --------------------------------------------------------------------------------

export interface PromptOption {
  label: string
  description?: string
  focused: boolean
}

/** A menu (or "Press Enter to continue") Claude Code shows and waits at. */
export interface PromptDialog {
  /** Its first line: "Claude in Chrome extension detected". */
  title: string
  /** The lines between the title and the options. */
  body: string[]
  options: PromptOption[]
  /** The same menu has the same key, whichever option is highlighted. */
  key: string
  /**
   * What may be picked for you when you don't answer: the highlighted option, or null when that
   * would grant something (trust, access, a permission) or end Claude.
   */
  fallback: string | null
}

/** The last line of a menu: which keys answer it. */
const MENU_FOOTER = /\b(?:enter|return)\b[^·|]{0,12}\bto (?:confirm|select|continue|submit|approve|choose|accept)\b|\besc(?:ape)? to (?:cancel|exit|close|skip|go back|reject|dismiss)\b/i
const CONTINUE = /^\W*(?:press )?(?:enter|return)(?: key)? to continue\W*$/i
/** Several can be ticked before Enter: arrows and Enter alone don't answer it. */
const TICKING = /\bspace\b[^·|]{0,8}\bto (?:select|toggle|check)\b|\[[ x✔✓]\]\s/i
const RULE = /^[\s│┃╭╮╰╯]*[─━═╌]{8,}[\s─━═╌│┃╭╮╰╯]*$/
const MARK = /^[✔✓●○◉◯•] /
const MAX_OPTIONS = 20
const MAX_BODY = 12

/** Picking it changes nothing: a refusal. */
const REFUSES = /^(?:no\b|don['’]t|not now|skip|keep|cancel|later|never)/i
/** Picking it ends Claude. */
const EXITS = /\b(?:exit|quit)\b/i
/** The menu gives something away, or lets something run. */
const GRANTS = /\bdo you want to\b|\bask again\b|\bcommands?\b|\bexecut|\bmcp server|\btrust|\bpermissions?\b|\ballow|\baccess\b|\bgrant|\bcredential|\bapi key\b|\bpassword|\bbypass|\bdanger|\bauthori[sz]|\bapprove|\baccept\b|\bdelete|\bpurchase|\bpay\b/i

/** Where a line's text starts, and the text, past the pointer, a tick and a number. */
function optionText(line: string): { indent: number; text: string; pointed: boolean; numbered: boolean } {
  const pointed = /^\s*❯/.test(line)
  let rest = line.replace('❯', ' ')
  const indent = rest.length - rest.trimStart().length
  rest = rest.trimStart()
  const marked = MARK.test(rest)
  if (marked) rest = rest.slice(2)
  const n = /^\d+\.\s+/.exec(rest)
  return { indent: indent + (marked ? 2 : 0), text: (n ? rest.slice(n[0].length) : rest).trim(), pointed, numbered: n !== null }
}

/**
 * The menu Claude Code is waiting at, whatever it asks: one option pointed at (❯), its siblings in
 * the same column, and the keys that answer it on the last line. Null for anything else, its own
 * output and message box included: those have more under them.
 */
export function menuDialog(screen: string): PromptDialog | null {
  const lines = screen.split('\n').map(l => l.replace(/\s+$/, ''))
  while (lines.length > 0 && !lines.at(-1)) lines.pop()
  const last = lines.length - 1
  if (last < 0) return null
  // A menu's last line says its keys; a stray line (a hint) may follow.
  let foot = last
  while (foot > last - 2 && foot > 0 && !MENU_FOOTER.test(lines[foot]!) && !CONTINUE.test(lines[foot]!)) foot--
  const footer = lines[foot]!
  if (CONTINUE.test(footer)) {
    const above = headAbove(lines, foot)
    return dialog(above[0] ?? 'Claude is waiting for you to continue', above.slice(1), [{ label: 'Continue', focused: true }])
  }
  if (!MENU_FOOTER.test(footer) || TICKING.test(footer)) return null

  let at = -1
  for (let i = foot - 1; i >= 0 && at < 0; i--) if (/^\s*❯\s*\S/.test(lines[i]!)) at = i
  if (at < 0) return null
  const pointed = optionText(lines[at]!)
  const sibling = (line: string) => {
    const o = optionText(line)
    return o.text !== '' && o.indent === pointed.indent && o.numbered === pointed.numbered
  }
  const under = (line: string) => line.trim() !== '' && !RULE.test(line) && optionText(line).indent > pointed.indent

  // Up to the first option: siblings, what's written under them, and blank lines between them.
  let first = at
  for (let i = at - 1; i >= 0; i--) {
    const line = lines[i]!
    if (sibling(line)) first = i
    else if (!under(line) && !(line === '' && pointed.numbered)) break
  }
  const options: PromptOption[] = []
  for (let i = first; i < foot; i++) {
    const line = lines[i]!
    if (sibling(line)) options.push({ label: optionText(line).text, focused: i === at })
    else if (under(line)) {
      const o = options.at(-1)!
      o.description = [o.description, line.trim()].filter(Boolean).join(' ')
    } else if (line !== '') break
    else if (!lines.slice(i + 1, foot).some(sibling)) break
  }
  if (options.length === 0 || options.length > MAX_OPTIONS || options.some(o => TICKING.test(`${o.label} `))) return null
  // Two options reading the same couldn't be told apart in an answer.
  const seen = new Map<string, number>()
  for (const o of options) {
    const n = (seen.get(o.label) ?? 0) + 1
    seen.set(o.label, n)
    if (n > 1) o.label = `${o.label} (${n})`
  }
  const head = headAbove(lines, first)
  return dialog(head[0] ?? 'Claude is asking you to choose', head.slice(1), options)
}

/** What's written above line `end`, back to the rule that opens the dialog. */
function headAbove(lines: string[], end: number): string[] {
  let start = end
  while (start > 0 && !RULE.test(lines[start - 1]!)) start--
  return lines
    .slice(start, end)
    .map(l => l.replace(/^[\s│┃]+|[\s│┃]+$/g, ''))
    .filter(Boolean)
    .slice(-(MAX_BODY + 1))
}

function dialog(title: string, body: string[], options: PromptOption[]): PromptDialog {
  const focused = options.find(o => o.focused)?.label ?? null
  const gives = GRANTS.test([title, ...body, ...options.map(o => o.label)].join('\n'))
  const fallback = focused && !EXITS.test(focused) && (REFUSES.test(focused) || !gives) ? focused : null
  return { title, body, options, key: JSON.stringify([title, options.map(o => o.label)]), fallback }
}

/**
 * Which option an answer picks: its words (as the apps send them, `"question" → label`, or typed),
 * its number, or its letter. Null when it's none of them, or could be two.
 */
export function matchOption(answer: string, options: { label: string }[]): number | null {
  const said = answer.slice(answer.lastIndexOf('" → ') >= 0 ? answer.lastIndexOf('" → ') + 4 : 0).trim()
  const flat = (s: string) => s.toLowerCase().replace(/[’]/g, "'").replace(/[.!]+$/, '').trim()
  const exact = options.findIndex(o => flat(o.label) === flat(said))
  if (exact >= 0) return exact
  const n = /^1?([a-z])$/i.exec(said) ? said.toLowerCase().charCodeAt(said.length - 1) - 97 : /^\d+$/.test(said) ? Number(said) - 1 : -1
  if (n >= 0) return n < options.length ? n : null
  if (!said) return null
  const starts = options.flatMap((o, i) => (new RegExp(`^${flat(said).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9])`).test(flat(o.label)) ? [i] : []))
  return starts.length === 1 ? starts[0]! : null
}
