import { statSync } from 'node:fs'
import { homedir } from 'node:os'
import { posix, resolve } from 'node:path'
import { BRAND } from '../shared/brand'
import { loginCommand } from '../daemon/account'
import { codeRoots, expandHome, findExecutable, findGitBash, loadConfig, saveConfig, type Config } from '../shared/config'
import { browse, canChoose, startNear, type BrowseEnv } from '../daemon/browse'
import { folderLabel, folderPath, suggestProjectFolders, type FolderSuggestion } from '../daemon/folder-suggest'
import { within } from '../shared/paths'
import type { Effort, ExecMode } from '../shared/types'
import { inContainer, installHint, isMac, isWindows, isWsl } from '../platform/os'
import { copyText, findToken, maskToken, openLink, readClipboard } from './clipboard'
import { called, CLAUDE_INSTALLER, claudeStatus, doctor, type ClaudeStatus } from './doctor'
import { cqByPath, cqCommand, install, migrateIfNeeded } from './install'
import { detectModels, type DetectedModel } from '../daemon/models'
import { BOTFATHER, checkToken, connectBot } from './telegram'
import { ask, confirmYes, daemonHealth, installPackage, restartAgent, run, runHere } from './util'

/** "/Users/me/code" → "~/code" (on Windows "C:\Users\me\code" → "~/code" too, which expandHome reads back). */
const tilde = (p: string) => {
  const home = homedir()
  if (isWindows) return within(home, p) ? ('~' + p.slice(home.length)).replace(/\\/g, '/') : p
  return p === home || p.startsWith(home + '/') ? '~' + p.slice(home.length) : p
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory()
  } catch {
    return false
  }
}

export { folderPath }

/**
 * "1, 3", "1 ~/work" or a path (spaces and Windows paths included) → folders; a string is what to
 * tell the person instead. Commas separate; inside a piece, numbers separate by spaces, but a piece
 * that is a folder as it stands (D:\IT Works) is taken whole.
 */
export function parseFolderChoice(answer: string, candidates: string[], wsl = isWsl()): string[] | string {
  const pieces = answer.split(',').map(x => x.trim()).filter(Boolean)
  if (pieces.length === 0) return 'Pick at least one folder.'
  const out: string[] = []
  for (const piece of pieces) {
    const whole = /^[\d\s]+$/.test(piece) ? null : folderPath(piece, wsl)
    if (whole && isDir(whole)) {
      out.push(whole)
      continue
    }
    // Not a folder as a whole: numbers and paths without spaces, separated by spaces.
    for (const t of piece.split(/\s+/)) {
      if (/^\d+$/.test(t)) {
        const p = candidates[Number(t) - 1]
        if (!p) return `There's no option ${t}.`
        out.push(p)
      } else {
        const p = folderPath(t, wsl)
        if (!isDir(p)) {
          // A path with spaces is reported whole, not as the word that stopped it.
          const shown = /^\d/.test(piece) ? t : piece
          return `Not a folder: ${shown}${wsl && /^[A-Za-z]:/.test(shown) ? ` (looked for ${folderPath(shown, wsl)})` : ''}`
        }
        out.push(p)
      }
    }
  }
  return [...new Set(out)]
}

/**
 * Choosing the folder that holds your projects by browsing, like a file picker in a terminal: you
 * start in your home folder, open folders by number, go up, turn pages, and press Enter to choose
 * the one you are in. A few found places are offered as shortcuts, and a path can still be typed.
 * Returns the chosen folder.
 */
export function chooseFolder(current?: string, o: { wsl?: boolean; found?: FolderSuggestion[]; env?: BrowseEnv } = {}): string {
  const env = { ...o.env, wsl: o.wsl ?? o.env?.wsl ?? isWsl() }
  const found = o.found ?? suggestProjectFolders({ wsl: env.wsl })
  let dir = startNear(current, env)
  let page = 0
  console.log('  Claude only works inside the folder you choose. You can change it later from Telegram or the app.')
  for (;;) {
    const v = browse(dir, page, 9, env)
    console.log(`\n  You are in: ${v.label}${v.pages > 1 ? `   (page ${v.page + 1} of ${v.pages})` : ''}`)
    if (v.items.length === 0) console.log('    (no folders in here)')
    v.items.forEach((it, i) => console.log(`    ${i + 1}) ${it.title}${it.isRepo ? '  (a git project)' : ''}`))
    if (v.page === 0 && dir === startNear(current, env) && found.length > 0) {
      console.log('  Shortcuts, from where you have used Claude Code and where your git projects are:')
      found.forEach((f, i) => console.log(`    ${String.fromCharCode(97 + i)}) ${folderLabel(f.path, { wsl: env.wsl })}  (${f.why})`))
    }
    const keys = [
      ...(canChoose(dir, env) ? ['Enter = choose this folder'] : []),
      'number = open it',
      ...(v.parent !== null ? ['u = up'] : []),
      ...(v.pages > 1 ? ['n / p = next / previous page'] : []),
      ...(found.length > 0 ? ['a, b… = a shortcut'] : []),
      'or type a folder',
    ]
    const answer = ask(`  ${keys.join(' · ')}`, '').trim()
    if (answer === '') {
      if (canChoose(dir, env)) return dir
      console.log('  Open a folder first: this one is too big to be a project folder.')
      continue
    }
    const lower = answer.toLowerCase()
    if (/^\d+$/.test(answer)) {
      const it = v.items[Number(answer) - 1]
      if (!it) console.log(`  There's no ${answer} on this page.`)
      else (dir = it.path), (page = 0)
    } else if (lower === 'u') {
      if (v.parent === null) console.log("  That's the top.")
      else (dir = v.parent), (page = 0)
    } else if (lower === 'n') page = Math.min(v.pages - 1, page + 1)
    else if (lower === 'p') page = Math.max(0, page - 1)
    else if (/^[a-z]$/.test(lower) && found[lower.charCodeAt(0) - 97]) return found[lower.charCodeAt(0) - 97]!.path
    else {
      // A typed folder: used right away when it is one.
      const typed = folderPath(answer, env.wsl)
      if (canChoose(typed, env)) return typed
      console.log(`  Not a folder I can use: ${answer}`)
    }
  }
}

function choose<T extends string>(label: string, options: [T, string][], current: string): T {
  options.forEach(([value, hint], i) => console.log(`    ${i + 1}) ${value}${hint ? ` · ${hint}` : ''}`))
  const fallback = String(Math.max(1, options.findIndex(([v]) => v === current) + 1))
  for (;;) {
    const answer = ask(`  ${label}`, fallback)
    const picked = options[Number(answer) - 1] ?? options.find(([v]) => v === answer)
    if (picked) return picked[0]
    console.log('  Pick one of the numbers above.')
  }
}

let stepNo = 0
let stepTotal = 0
function step(title: string): void {
  stepNo++
  console.log(`\nStep ${stepNo} of ${stepTotal}: ${title}`)
}

async function waitForHealth(seconds: number) {
  for (let i = 0; i < seconds; i++) {
    const h = await daemonHealth()
    if (h) return h
    await Bun.sleep(1000)
  }
  return null
}

/** Claude Code: installed without asking if it isn't here, then signed in, which takes a person. Null when setup can't go on (it says why). */
export async function claudeStep(o: { status?: () => Promise<ClaudeStatus>; here?: (argv: string[]) => boolean } = {}): Promise<ClaudeStatus | null> {
  const { status = claudeStatus, here = runHere } = o
  let claude = await status()
  if (!claude.path) {
    console.log('  Claude Code is missing; installing it with Anthropic’s own installer…')
    const installer = isWindows
      ? ['powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', CLAUDE_INSTALLER]
      : ['sh', '-c', CLAUDE_INSTALLER]
    if (!here(installer)) {
      console.log('  ✖ The Claude Code installer did not finish. See https://claude.com/claude-code, then run cq setup again.')
      return null
    }
    claude = await status()
    if (!claude.path) {
      console.log('  ✖ Claude Code installed, but cq cannot find it. Open a new terminal and run cq setup again.')
      return null
    }
  }
  if (!claude.loggedIn) {
    console.log('  Sign in with your Claude account (a Pro or Max plan), in the browser that opens or with the link below. Then setup goes on by itself.')
    console.log(`  (To pay for API use instead: Ctrl+C, then ${called('claude', claude.path)} auth login --console, then cq setup again.)\n`)
    here(loginCommand(claude.path))
    claude = await status()
    if (!claude.loggedIn) {
      console.log('  ✖ Not signed in yet. Run cq setup again to go on from here.')
      return null
    }
  }
  console.log(`  ✔ ${claude.version}, signed in${claude.authMethod ? ` (${claude.authMethod})` : ''}. ${BRAND.name} uses it as you would, with your own plan.`)
  return claude
}

/** Git for Windows, whose bash Claude Code runs its commands with: installed without asking, as tmux is elsewhere. */
export function gitStep(o: { find?: () => string | null; here?: (argv: string[]) => boolean } = {}): boolean {
  const { find = findGitBash, here = runHere } = o
  if (!find()) {
    console.log('  Git for Windows is missing; installing it (Windows may ask you to allow it)…')
    if (!here([...installHint('git').split(' '), '--source', 'winget', '--accept-package-agreements', '--accept-source-agreements']) || !find()) {
      console.log('  ✖ Git did not install. Install it from https://git-scm.com/downloads/win, open a new terminal, and run cq setup again.')
      return false
    }
  }
  const git = run(['git', '--version'])
  console.log(`  ✔ ${git.ok ? git.out : 'Git for Windows'} (${find()})`)
  return true
}

/**
 * Where Claude will work, without asking: the folders you have, else the best one found. Your bot
 * shows it once it's paired, with Change folder. With nothing found it's empty: codeRoots has what to use then.
 */
export function pickFolders(have: string[], find: () => FolderSuggestion[] = () => suggestProjectFolders({ wsl: isWsl() })): { path: string; why?: string }[] {
  return have.length > 0 ? have.map(path => ({ path })) : find().slice(0, 1)
}

/** Full Disk Access, a switch only you can flip: opens the pane, with what to add there on the clipboard. */
export async function fullDiskAccess(
  program: string,
  o: { health?: () => Promise<{ fullDiskAccess: boolean } | null>; copy?: (text: string) => boolean; open?: () => void; restart?: () => Promise<void> } = {},
): Promise<void> {
  const {
    health = () => waitForHealth(15),
    copy = copyText,
    open = () => void run(['open', 'x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles']),
    // It takes effect once the program starts again.
    restart = async () => {
      restartAgent()
      await Bun.sleep(2000)
    },
  } = o
  if ((await health())?.fullDiskAccess) {
    console.log('  ✔ Already granted.')
    return
  }
  const name = program.split('/').pop()
  const copied = copy(program)
  console.log(`  The Claude sessions ${BRAND.name} starts need this to work in your folders while nobody is there to click "Allow".`)
  console.log('  Opening System Settings → Privacy & Security → Full Disk Access.')
  console.log(`  Click +, press ⌘⇧G, ${copied ? 'then ⌘V (the path is copied already)' : 'paste the path below'}, Return and Open. The switch next to ${name} should be on.\n\n    ${program}\n`)
  open()
  for (let attempt = 0; attempt < 5; attempt++) {
    ask("  Press Enter when it's switched on")
    await restart()
    if ((await health())?.fullDiskAccess) {
      console.log('  ✔ Granted.')
      return
    }
    console.log(`  ✖ Not yet. Check that the switch next to ${name} is on.`)
  }
  console.log('  Skipping for now. Once it is on, run cq restart and then cq doctor.')
}

/** Your Telegram bot: the token BotFather gives you, then one tap on Start. True once your phone is paired. */
export async function telegramStep(
  o: {
    telegram?: Config['telegram']
    open?: (url: string) => Promise<boolean>
    paste?: () => string
    check?: (token: string) => Promise<string | null>
    connect?: (token: string, bot: string) => Promise<boolean>
  } = {},
): Promise<boolean> {
  const { telegram = loadConfig().telegram, open = openLink, paste = readClipboard, check = checkToken, connect = connectBot } = o
  if (telegram.enabled && telegram.ownerId) {
    console.log(`  ✔ Already connected${telegram.ownerName ? ` and paired with ${telegram.ownerName}` : ''}.`)
    return true
  }
  if (telegram.enabled && telegram.token) {
    // The bot is there from last time: only the tap on Start is left.
    const bot = await check(telegram.token)
    if (bot) return connect(telegram.token, bot)
  }
  const opened = await open(BOTFATHER)
  console.log(`  You talk to ${BRAND.name} through a Telegram bot that only you can use. BotFather, Telegram's own bot, makes it for you:`)
  console.log(`    1. ${opened ? 'It opens in Telegram now, with /newbot typed already. Send that' : `Open ${BOTFATHER} and send the /newbot that's typed there`} (tap Start first if it shows that).`)
  console.log("       No Telegram app on the computer you're at? Sign in at web.telegram.org, and send /newbot to @BotFather there.")
  console.log('    2. Pick a name, and a username that ends in "bot".')
  console.log('    3. It replies with a token, a long code like 123456789:AAH4… Tap it to copy.')
  // Where nothing opens (over SSH), what you copy isn't on this computer's clipboard either.
  const question = opened ? 'After you copy the token, press Enter (or paste it here, or type "skip")' : 'Paste the token here (or type "skip")'
  // Not forever: with nobody at the terminal, every answer is empty.
  for (let tries = 0; tries < 20; tries++) {
    const typed = ask(`  ${question}`)
    if (/^skip$/i.test(typed)) break
    // Pasted here, or still on the clipboard.
    const token = findToken(typed) ?? (typed ? null : findToken(paste()))
    if (!token) {
      console.log(typed ? "  That doesn't look like a bot token (it looks like 123456789:AAH4…)." : `  I couldn't find a token on your clipboard. Copy it in Telegram first, then ${opened ? 'press Enter' : 'paste it here'}.`)
      continue
    }
    if (!typed) console.log(`  Found it: ${maskToken(token)}`)
    const bot = await check(token)
    if (bot) return connect(token, bot)
  }
  console.log('  Skipped. Connect it later with: cq telegram <token>')
  return false
}

const MODES: Record<'plan' | 'auto' | 'review', { plan: boolean; review: boolean; execMode: ExecMode }> = {
  plan: { plan: true, review: false, execMode: 'auto' },
  auto: { plan: false, review: false, execMode: 'auto' },
  review: { plan: true, review: true, execMode: 'auto' },
}

/** What the setup says about a model it knows; one it doesn't (a newer one) is listed plainly. */
const MODEL_HINTS: Record<string, string> = {
  sonnet: 'balanced; the best fit for a Pro plan',
  opus: 'strong; uses your limit faster',
  haiku: 'fast and light',
}

/** The models to pick from: Claude Code's own list when it gives one, otherwise the config's. */
export function modelChoices(found: DetectedModel[] | null, config: Pick<Config, 'models' | 'defaults'>): [string, string][] {
  const named = Object.fromEntries((found ?? []).map(m => [m.value, m.name]))
  const values = [...new Set([...Object.keys(named), ...config.models, config.defaults.model])]
  // "opus · Opus 5.5, strong; uses your limit faster"; a version Claude Code lists says its name.
  return values.map(m => [m, [named[m] && named[m] !== m ? named[m] : '', MODEL_HINTS[m] ?? ''].filter(Boolean).join(', ')])
}

async function askDefaults(config: Config): Promise<void> {
  const d = config.defaults
  const claude = findExecutable('claude')
  const found = claude ? await detectModels(claude) : null
  d.model = choose('Model', modelChoices(found, config), d.model)
  d.effort = choose<Effort>('Effort', [['low', ''], ['medium', ''], ['high', 'recommended'], ['xhigh', ''], ['max', '']], d.effort)
  const mode = choose('Mode', [['plan', 'Claude plans first, then does it (recommended)'], ['auto', 'no plan'], ['review', 'you approve each plan from your phone']], d.review ? 'review' : d.plan ? 'plan' : 'auto')
  Object.assign(d, MODES[mode])
  config.isolate = confirmYes('  Run each new conversation on its own git branch, so your checkout is never touched?')
}

/** `cq setup`. However it ends, the page of `cq web` says what's left to do, with the commands for it. */
export async function setup(o: { custom?: boolean } = {}): Promise<void> {
  await walkThrough(o)
  if (inContainer()) return
  // A terminal from before it was installed may not know `cq` yet.
  const cq = Bun.which('cq') ? cqCommand() : cqByPath()
  console.log(`\nTo see in your browser whether everything works, with every handy command ready to copy:\n  ${cq} web`)
}

async function walkThrough(o: { custom?: boolean }): Promise<void> {
  stepNo = 0
  // Steps this run will show: Claude, Git Bash or tmux, folder, (defaults), background, (Mac: disk access), phone.
  stepTotal = 5 + (o.custom ? 1 : 0) + (isMac ? 1 : 0)
  console.log(`${BRAND.name} setup: queue Claude Code tasks from Telegram; they run on this ${isMac ? 'Mac' : isWindows || isWsl() ? 'PC' : 'computer'} while you're away.`)
  if (!o.custom) console.log(`You sign in to Claude, ${isMac ? 'flip one switch, ' : ''}make a Telegram bot and tap Start; the rest is done for you.`)
  console.log('You can press Ctrl+C at any time and run cq setup again.')
  if (!migrateIfNeeded()) return

  step('Claude Code')
  if (!(await claudeStep())) return

  if (isWindows) {
    // No tmux on Windows: tasks run in cq's own terminal host. Claude Code needs Git Bash, though.
    step('Git for Windows (Claude Code runs its commands with its bash)')
    if (!gitStep()) return
  } else {
    step('tmux (runs Claude in the background)')
    if (!(await tmuxStep())) return
  }

  step('The folder that holds your projects')
  const config = loadConfig()
  const have = config.folders.roots.map(expandHome).filter(isDir)
  if (o.custom) {
    const keep = have.length > 0 && confirmYes(`  Keep using ${have.map(tilde).join(', ')}?`)
    config.folders.roots = keep ? have.map(tilde) : [tilde(chooseFolder(have[0]))]
    step('Defaults for new tasks (each task can still change them)')
    await askDefaults(config)
  } else {
    const picked = pickFolders(have)
    config.folders.roots = picked.map(f => tilde(f.path))
    for (const path of codeRoots(config)) {
      const why = picked.length === 0 ? (path === homedir() ? 'your home folder, as no projects were found' : 'no projects in it yet') : picked.find(f => f.path === path)?.why
      console.log(`  ✔ ${folderLabel(path, { wsl: isWsl() })}${why ? ` (${why})` : ''}`)
    }
    console.log('  Your bot shows this too, with a button to change it.')
    console.log('  New tasks start with the recommended settings (Claude plans first, Sonnet, high effort, on its own git branch), which you')
    console.log('  can change on any task. To choose all of this here instead: cq setup --custom')
  }
  saveConfig(config)

  step(`Run ${BRAND.name} in the background`)
  const result = await install()
  if (!result) return
  // It takes a moment to answer, and the check at the end would call that not running.
  if (result.started && result.service !== 'none') await waitForHealth(15)

  if (isMac) {
    step('Full Disk Access')
    await fullDiskAccess(result.program)
  }

  step('Your phone (Telegram)')
  if (await telegramStep()) {
    console.log(`\nAll set. Send your bot what Claude should do; ${BRAND.name} takes it from there.`)
    console.log('Everything else (folders, settings, sleep, working with the lid closed) is in the bot too. In a terminal, just type cq for a short menu.')
  }
  console.log()
  await doctor()
}

async function tmuxStep(): Promise<boolean> {
  if (!findExecutable('tmux')) {
    // It comes with Afterhours: installed here without asking (sudo may ask for your password).
    console.log('  tmux is missing; installing it…')
    const r = installPackage('tmux')
    if (!r.ok || !findExecutable('tmux')) {
      const hint = installHint('tmux')
      console.log(
        r.ran
          ? `  ✖ That did not work${isMac ? ' (Homebrew is from https://brew.sh)' : ''}. Install tmux yourself (${hint}), then run cq setup again.`
          : `  ✖ No package manager found. Install tmux (${hint}), then run cq setup again.`,
      )
      return false
    }
  }
  console.log(`  ✔ ${run([findExecutable('tmux')!, '-V']).out}`)
  return true
}
