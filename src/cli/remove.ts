// `cq uninstall --all` and `cq reset`: Afterhours gone from this computer, or started over. Both look
// at what's there first, say what goes and what that ends, and ask once. Neither needs settings or a
// queue that can be read: a broken setup is a reason to run them.

import { Database } from 'bun:sqlite'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, relative, sep } from 'node:path'
import { LID_KEY } from '../daemon/awake'
import { folderLabel } from '../daemon/folder-suggest'
import { oneLine, taskTitle } from '../daemon/format'
import { endProcesses, systemProcs } from '../daemon/procs'
import { Store } from '../daemon/store'
import { branchMark } from '../daemon/system'
import { tmuxInUse } from '../daemon/tmux'
import { findHost } from '../daemon/winterm'
import { desktopLid, RULE_FILES } from '../platform/linux-lid'
import { isLinux, isMac, isWindows, isWsl, removeLine } from '../platform/os'
import { machineWord, sleepDisabled, SUDOERS_FILE, systemSleepSwitch, windowsLidSwitch } from '../platform/power'
import { conhost, service } from '../platform/service'
import { spawnDetached } from '../platform/win32'
import { readAdded, type Added } from '../shared/added'
import { BRAND } from '../shared/brand'
import { cleanEnv, CQ_HOME, findClaude, findExecutable, findGitBash, paths, TMUX_SOCKET, writeFileAtomic, type Config } from '../shared/config'
import { samePath, within } from '../shared/paths'
import type { Job } from '../shared/types'
import { cqLink, customHome, installKind, isOurLink, launcherPath, offPath, type InstallKind } from './install'
import { setup } from './setup'
import { confirmNo, confirmYes, daemonHealth, run, runAsync, runHere, shellQuote } from './util'
import { claudeRemoval, realProgram, toolRemoval } from './web-commands'

/** What these two work on: this computer, or a test's. */
export interface Computer {
  os: 'mac' | 'linux' | 'windows'
  /** Your home folder, and the state folder: ~/.afterhours, or one you `chose` (CQ_HOME). */
  home: string
  state: string
  chose: boolean
  install: InstallKind
  /** This runs inside one of Afterhours' own tasks. */
  inTask: boolean
  /** This runs as root, for someone whose Afterhours isn't root's own. */
  throughSudo: boolean
  /** What starts it by itself, and the state folder that was set up with. */
  background: { name: string; state(): string | null; there(): boolean; stop(): void; remove(): void }
  /** The daemon that answers, whoever started it. */
  daemon(): Promise<{ pid: number; home: string } | null>
  /** What the tasks run in, which outlives the daemon. `pids` is null when it isn't there. */
  terminals: { name: string; pids(): Promise<number[] | null>; close(): void; byHand(): string }
  /** `cq` in any terminal. */
  command: { where: string; there(): boolean; remove(): void }
  /** Linux: your services run on after you log out. `off` is false where that takes sudo. */
  lingering: { on(): boolean; off(): boolean } | null
  /** macOS: the rule `cq awake lid on` made. */
  sudoRule: string
  /** Sleep on again, after it was held off for tasks with the lid closed. */
  sleepAgain(): boolean
  /** Where something is that may have been installed for Afterhours; null when it isn't here. */
  find(what: Exclude<Added, 'linger' | 'polkit-rule' | 'earlier'>): string | null
  /** What removes tmux (on Windows, Git) if a package manager has it: for installs from before that was noted. */
  removeTool(): string | null
  /** Runs something out of sight, or in this terminal with its questions and what it says. */
  run(argv: string[]): { ok: boolean; out: string }
  here(argv: string[]): boolean
}

const APPLE_TOOLS = '/Library/Developer/CommandLineTools'

function thisComputer(): Computer {
  const svc = service()
  return {
    os: isMac ? 'mac' : isWindows ? 'windows' : 'linux',
    home: homedir(),
    state: CQ_HOME,
    chose: customHome !== null,
    install: installKind(),
    inTask: Boolean(process.env.CQ_JOB_ID || process.env.TMUX?.split(',')[0]?.endsWith(`/${TMUX_SOCKET}`)),
    throughSudo: throughSudo(),
    // Set up but not running counts too: it starts at the next login.
    background: { name: svc.name, state: () => svc.home(), there: () => svc.installed() || svc.home() !== null, stop: () => svc.stop(), remove: () => svc.uninstall() },
    daemon: daemonHealth,
    terminals: isWindows ? terminalHost() : tmuxServer(),
    command: {
      where: isWindows ? paths.bin : cqLink(),
      there: () => (isWindows ? run(['reg.exe', 'query', 'HKCU\\Environment', '/v', 'Path']).out.toLowerCase().includes(paths.bin.toLowerCase()) : isOurLink()),
      remove: offPath,
    },
    lingering: svc.lingers ? { on: () => svc.lingers!(), off: () => svc.stopLingering!() } : null,
    sudoRule: SUDOERS_FILE,
    sleepAgain: () => (isMac ? systemSleepSwitch : isLinux && !isWsl() ? desktopLid() : windowsLidSwitch).setNow(false),
    find: what => {
      if (what === 'claude') return realProgram(findClaude())
      if (what === 'apple-tools') return existsSync(APPLE_TOOLS) ? APPLE_TOOLS : null
      return what === 'git' && isWindows ? findGitBash() : findExecutable(what)
    },
    removeTool: toolRemoval,
    run,
    here: runHere,
  }
}

/** Whether sudo ran this for someone whose Afterhours isn't root's: macOS keeps their home folder then, and Linux has root's, with none in it. */
export function throughSudo(state = CQ_HOME, env = process.env, uid = process.getuid?.()): boolean {
  return uid === 0 && Boolean(env.SUDO_USER) && !(existsSync(state) && statSync(state).uid === 0)
}

export function tmuxServer(socket = TMUX_SOCKET): Computer['terminals'] {
  const bin = () => tmuxInUse(findExecutable('tmux', readConfig(paths.config)?.tmuxPath), paths.tmux, socket)
  // As the daemon runs it (cleanEnv): with a TMUX_TMPDIR of your terminal's, it would look in another place.
  const tmux = (...args: string[]): string | null => {
    const found = bin()
    const r = found && Bun.spawnSync([found, '-L', socket, ...args], { env: cleanEnv(), stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', timeout: 10_000 })
    return r && r.exitCode === 0 ? r.stdout.toString() : null
  }
  return {
    name: 'a tmux server of its own',
    pids: async () => {
      // A window stays after its task ended, and that pid can be something else's by now.
      const panes = tmux('list-panes', '-a', '-F', '#{?pane_dead,,#{pane_pid}}')
      if (panes === null) dropTmuxFolder()
      return panes?.split('\n').map(Number).filter(pid => pid > 1) ?? null
    },
    close: () => {
      const at = tmux('display-message', '-p', '#{socket_path}')?.trim()
      tmux('kill-server')
      // It leaves its socket behind.
      if (at && tmux('list-panes', '-a') === null) rmSync(at, { force: true })
    },
    byHand: () => `${bin() ?? 'tmux'} -L ${socket} kill-server`,
  }
}

/** Where tmux keeps its sockets, a folder it makes just to look for a server. With one of your own in it, it stays. */
function dropTmuxFolder(): void {
  try {
    rmdirSync(`/tmp/tmux-${process.getuid!()}`)
  } catch {
    // in use, or not there
  }
}

function terminalHost(): Computer['terminals'] {
  return {
    name: 'its terminal host',
    pids: async () => {
      const host = await findHost()
      return host && [host.pid]
    },
    // The host is the first of those pids, and the tasks are below it.
    close: () => {},
    byHand: () => 'Stop-Process -Name cq',
  }
}

// --- Looking ----------------------------------------------------------------------------------

const machine = (c: Computer) => machineWord(c.os === 'windows' ? 'wsl' : c.os)
const many = (n: number, one: string, more = `${one}s`) => `${n} ${n === 1 ? one : more}`
/** The first `max`, and how many more there are. */
const some = (items: string[], max: number) => (items.length > max ? [...items.slice(0, max), `and ${items.length - max} more`] : items)

/** Where one of `paths` is in this computer's state folder. */
const inState = (c: Computer, path: string) => join(c.state, relative(CQ_HOME, path))

function list(dir: string): string[] {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

/** A path as you'd type it: "~/code/shop", or all of it in quotes where that wouldn't work. */
function typed(c: Computer, path: string): string {
  const short = folderLabel(path, { home: c.home })
  return c.os !== 'windows' && shellQuote(short, false) === short ? short : shellQuote(path, c.os === 'windows')
}

/** The settings as the file has them; null when there are none, or none that can be read. */
function readConfig(file: string): Partial<Config> | null {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as Partial<Config>
  } catch {
    return null
  }
}

/** Whether a Telegram bot's token is in the settings, broken ones included. */
function hasBot(c: Computer): boolean {
  const file = inState(c, paths.config)
  return existsSync(file) && /"token"\s*:\s*"\d+:/.test(readFileSync(file, 'utf8'))
}

/** Something from the queue, which is only read; null when there's no queue, or none that can be read. */
function fromQueue<T>(c: Computer, read: (db: Database) => T): T | null {
  try {
    const db = new Database(inState(c, paths.db), { readonly: true })
    try {
      return read(db)
    } finally {
      db.close()
    }
  } catch {
    return null
  }
}

/** A value of the daemon's own (Store.kvGet). */
function stored<T>(c: Computer, key: string): T | null {
  return fromQueue(c, db => {
    const row = db.query<{ value: string }, [string]>('SELECT value FROM kv WHERE key = ?').get(key)
    return row && (JSON.parse(row.value) as T)
  })
}

/** The daemon of this state folder, if it answers: another one's isn't touched. */
async function daemonPid(c: Computer): Promise<number | null> {
  const daemon = await c.daemon()
  return daemon && samePath(daemon.home, c.state) ? daemon.pid : null
}

/** The branches Afterhours made in a project whose work is in no other branch there, the newest first. */
async function unmerged(dir: string): Promise<string[]> {
  // Marked in the repo's config as they're made (daemon/system.ts); before 0.13.0 their name said it.
  const [there, marked] = await Promise.all([
    runAsync(['git', '-C', dir, 'for-each-ref', '--format=%(refname:lstrip=2)', 'refs/heads']),
    runAsync(['git', '-C', dir, 'config', '--name-only', '--get-regexp', `^branch\\..*\\.${BRAND.slug}$`]),
  ])
  const marks = new Set(marked.ok ? marked.out.split('\n').map(line => line.trim()) : [])
  const ours = there.ok ? there.out.split('\n').map(line => line.trim()).filter(b => b.startsWith(`${BRAND.slug}/`) || marks.has(branchMark(b))) : []
  if (ours.length === 0) return []
  // All commits that only those branches have; where a branch ends, its name comes along (%D).
  const only = [...ours.map(b => `refs/heads/${b}`), '--not', ...ours.map(b => `--exclude=${b}`), '--branches', ...ours.map(b => `--exclude=*/${b}`), '--remotes']
  const r = await runAsync(['git', '-C', dir, 'log', '--format=%D', ...ours.map(b => `--decorate-refs=refs/heads/${b}`), ...only])
  return r.ok ? r.out.split(/[\n,]/).map(name => name.trim()).filter(Boolean) : []
}

/** What this ends, and what's left unfinished: a line for each kind. */
async function warnings(c: Computer): Promise<string[]> {
  const q = fromQueue(c, db => {
    const tasks = (where: string) => db.query<Pick<Job, 'id' | 'prompt' | 'source'>, []>(`SELECT id, prompt, source FROM jobs WHERE ${where}`).all()
    return {
      working: tasks(`status IN ('running', 'held') ORDER BY id`),
      waiting: tasks(`status = 'queued' ORDER BY position, id`),
      projects: db.query<{ dir: string }, []>('SELECT project_dir AS dir FROM jobs GROUP BY project_dir ORDER BY MAX(id) DESC LIMIT 50').all(),
      // branch_note says what became of a branch: merged, perhaps squashed, or in a pull request.
      settled: db.query<{ dir: string; branch: string }, []>('SELECT project_dir AS dir, branch FROM jobs WHERE branch IS NOT NULL GROUP BY project_dir, branch HAVING COUNT(*) = COUNT(branch_note)').all(),
    }
  })
  if (!q) return existsSync(inState(c, paths.db)) ? ["The queue can't be read, so this can't tell which tasks it ends, or which branches aren't merged."] : []
  // As Git has them, not the queue: that knows nothing of the ones from before a cq reset.
  const open = await Promise.all(q.projects.map(async ({ dir }) => (await unmerged(dir)).map(branch => ({ dir, branch }))))
  const merges = open
    .flat()
    .filter(b => !q.settled.some(s => s.dir === b.dir && s.branch === b.branch))
    .map(b => `git -C ${typed(c, b.dir)} merge ${b.branch}`)
  const say = (tasks: typeof q.working, what: string) =>
    tasks.length > 0 ? [`${many(tasks.length, 'task')} ${tasks.length === 1 ? 'is' : 'are'} ${what}: ${some(tasks.map(t => `#${t.id} ${oneLine(taskTitle(t), 60)}`), 5).join(', ')}`] : []
  return [
    ...say(q.working, "at work or waiting for you, and won't finish"),
    ...say(q.waiting, "in the queue, and won't run"),
    ...(merges.length > 0
      ? [`${many(merges.length, 'branch has', 'branches have')} work that isn't merged. It stays in your projects; to merge it:\n${some(merges, 8).map(line => `      ${line}`).join('\n')}`]
      : []),
  ]
}

async function warn(c: Computer): Promise<void> {
  const lines = await warnings(c)
  if (lines.length > 0) console.log(`\nBefore you do:\n${lines.map(line => `  ! ${line}`).join('\n')}`)
}

/** Why it can't be done from here; null when it can. */
async function refusal(c: Computer): Promise<string | null> {
  if (c.inTask) return `This is one of ${BRAND.name}'s own tasks, which would end with it. Run it in a terminal of your own.`
  // root has services and terminals of its own: it would find none of yours, and leave them running.
  if (c.throughSudo) return `Run this without sudo: ${BRAND.name} belongs to your own account, and root doesn't see what runs in it. It asks for your password where it needs that.`
  // The Docker image runs the daemon as its main program: when that ends, so does the container, with this in it.
  if (c.os === 'linux' && (await c.daemon())?.pid === 1) {
    return `${BRAND.name} is what this container runs, so it goes with the container and its volume. Where Docker runs, with the names you gave them:\n  docker rm -f ${BRAND.slug} && docker volume rm ${BRAND.slug}`
  }
  // With a CQ_HOME of its own, a second copy would stop the one you really use.
  const other = c.background.state()
  if (other && !samePath(other, c.state)) {
    return `What runs in the background on this ${machine(c)} is another ${BRAND.name}: its queue and settings are in ${typed(c, other)}, and this one's in ${typed(c, c.state)}. Set CQ_HOME to the folder of the one you mean, then run this again.`
  }
  return null
}

/** Says why it stops here, as a failure. */
function fail(why: string): void {
  console.error(why)
  process.exitCode = 1
}

const reason = (err: unknown) => (err instanceof Error ? err.message : String(err))

// --- Stopping ---------------------------------------------------------------------------------

/** Stops the daemon with `how`, and waits until it's gone: it writes in the state folder to its last moment. */
async function stopDaemon(c: Computer, how: () => void): Promise<boolean> {
  const pid = await daemonPid(c)
  how()
  if (pid === null) return true
  // launchd doesn't always wait for it, and one in a terminal (`cq daemon`) is nobody's to stop. It's told by
  // its pid where that's surely still its own: Windows gives them out again right away.
  if ((c.os !== 'windows' && systemProcs.alive(pid)) || (await daemonPid(c)) === pid) await endProcesses([pid], { procs: systemProcs, graceMs: 10_000 })
  return (await daemonPid(c)) === null
}

/** Ends the tasks and everything they started, with the terminals they run in. */
async function endTasks(c: Computer): Promise<boolean> {
  const pids = await c.terminals.pids()
  if (!pids) return true
  // A small system may have no ps: then just what runs in each window, and what tmux ends along with it.
  const trees = await Promise.all(pids.map(pid => systemProcs.tree(pid).catch(() => [pid])))
  const all = trees.flat().filter(pid => pid > 1 && pid !== process.pid)
  c.terminals.close()
  await endProcesses(all, { procs: systemProcs })
  return (await c.terminals.pids()) === null
}

/** Whether sleep is held off for tasks. The daemon ends that as it stops, but not if it crashed, or was ended the way Windows ends programs. */
function sleepHeld(c: Computer): boolean {
  // On Windows, WSL included, and on a Linux desktop, this file has what closing the lid did before.
  if (c.os !== 'mac') return existsSync(inState(c, paths.lidAction))
  // On a Mac you may have turned it off yourself. Without the rule, it wasn't Afterhours.
  if (!existsSync(c.sudoRule) || !sleepDisabled(c.run(['pmset', '-g']).out)) return false
  return stored(c, LID_KEY) !== null || fromQueue(c, db => db.query('SELECT 1 FROM kv LIMIT 1').all()) === null
}

const sleepByHand = (c: Computer) =>
  c.os === 'mac' ? 'sudo pmset -a disablesleep 0' : c.os === 'linux' ? 'in your desktop’s power settings, choose what closing the lid does' : 'Control Panel → Power Options → "Choose what closing the lid does"'

// --- cq uninstall --all -----------------------------------------------------------------------

/** One thing it left on this computer. */
interface Part {
  what: string
  /** What to expect, said before. */
  hint?: string
  /** Removes it; false when it's still there. */
  remove(): boolean | Promise<boolean>
  /** How you do that yourself, for when it didn't work. */
  byHand: string
}

export async function uninstallAll(c = thisComputer()): Promise<void> {
  const no = await refusal(c)
  if (no) return fail(no)
  // All that has to be known is read now: most of it goes.
  const added = readAdded(inState(c, paths.added))
  const shell = shellFiles(c)
  const parts = await everything(c, shell, added)
  const yours = onlyYours(c)
  if (parts.length === 0) {
    console.log(`There's nothing of ${BRAND.name} left to remove on this ${machine(c)}.`)
    return sayYours(yours)
  }
  console.log(`This removes ${BRAND.name} from this ${machine(c)}:`)
  for (const p of parts) console.log(`  • ${p.what}${p.hint ? `; ${p.hint}` : ''}`)
  await warn(c)
  console.log("\nYour projects stay as they are, with the branches and worktrees its tasks made there, and so do Claude's chats.")
  if (!confirmNo('Remove all of this?')) return console.log('Nothing was removed.')

  console.log()
  let left = 0
  for (const p of parts) {
    let gone = false
    let why = ''
    try {
      gone = await p.remove()
    } catch (err) {
      why = ` (${reason(err)})`
    }
    if (!gone) left++
    console.log(gone ? `  ✔ ${p.what}` : `  ✖ ${p.what}\n    That didn't work${why}. Do it yourself: ${p.byHand}`)
  }

  offer(c, added)
  stillInBin(c, shell)
  console.log(`\n${left === 0 ? `${BRAND.name} is gone from this ${machine(c)}.` : "The rest is gone. What's marked ✖ is left for you."}`)
  sayYours(yours)
  if (left > 0) process.exitCode = 1
}

/** All it left on this computer, in the order it goes: what runs first, and its folder once nothing needs that. */
async function everything(c: Computer, shell: string[], added: Map<string, string> | null): Promise<Part[]> {
  const { background, command, terminals } = c
  const windows = c.os === 'windows'
  const parts: Part[] = []
  const pid = await daemonPid(c)
  if (background.there() || pid !== null) {
    parts.push({
      what: background.there() ? `${BRAND.name} in the background (${background.name})` : `${BRAND.name}, running in a terminal`,
      remove: async () => (await stopDaemon(c, () => background.remove())) && !background.there(),
      byHand: pid === null ? 'cq uninstall' : `${windows ? 'Stop-Process' : 'kill'} ${pid}`,
    })
  }
  if (await terminals.pids()) {
    parts.push({ what: `the terminals its tasks run in (${terminals.name})`, remove: () => endTasks(c), byHand: terminals.byHand() })
  }
  // After the daemon, which would hold it off again, and before the rule and the folder it needs.
  if (sleepHeld(c)) parts.push({ what: 'sleep, held off for its tasks', hint: 'that goes back to how it was', remove: () => c.sleepAgain(), byHand: sleepByHand(c) })
  if (c.os === 'mac' && existsSync(c.sudoRule)) {
    parts.push({
      what: `the rule that lets it work with the lid closed (${c.sudoRule})`,
      hint: 'sudo asks for your password',
      remove: () => c.here(['sudo', 'rm', '-f', c.sudoRule]) && !existsSync(c.sudoRule),
      byHand: `sudo rm ${c.sudoRule}`,
    })
  }
  const polkit = added?.get('polkit-rule')
  if (polkit && RULE_FILES.includes(polkit)) {
    parts.push({
      what: `the rule that lets it stay awake with nobody logged in (${polkit})`,
      hint: 'sudo asks for your password',
      // Both places: a system update can have moved it.
      remove: () => c.here(['sudo', 'rm', '-f', ...RULE_FILES]),
      byHand: `sudo rm -f ${RULE_FILES.join(' ')}`,
    })
  }
  if (command.there()) {
    parts.push({
      what: windows ? `cq on your Path (${command.where})` : `the cq command (${typed(c, command.where)})`,
      remove: () => (command.remove(), !command.there()),
      byHand: windows ? 'Settings → System → About → Advanced system settings → Environment Variables' : `rm ${typed(c, command.where)}`,
    })
  }
  for (const file of shell) {
    parts.push({ what: `the line for it in ${typed(c, file)}`, remove: () => (dropShellLine(file), !hasShellLine(file)), byHand: `delete the line below "${SHELL_COMMENT}"` })
  }
  if (!c.chose && existsSync(c.state)) {
    const copies = list(inState(c, paths.backups)).length
    parts.push({
      what: `${typed(c, c.state)}: the queue, the history, the settings and cq itself${copies > 0 ? `, and ${many(copies, 'copy', 'copies')} that cq reset saved` : ''}`,
      // Never from under a daemon that's still at work.
      remove: async () => (await daemonPid(c)) === null && removeState(c),
      byHand: `${windows ? 'Remove-Item -Recurse -Force' : 'rm -rf'} ${typed(c, c.state)}`,
    })
  }
  if (c.install.kind === 'homebrew') {
    parts.push({ what: `the Homebrew package (${BRAND.formula})`, remove: () => c.here(['brew', 'uninstall', BRAND.formula]), byHand: `brew uninstall ${BRAND.formula}` })
  }
  // Last: it can end whatever runs for you without a login, this too. Without a note it may be your own doing, so then it's a question.
  if (added?.has('linger') && c.lingering?.on()) {
    parts.push({ what: 'lingering, which keeps it running after you log out', remove: () => stopLingering(c), byHand: `sudo loginctl disable-linger ${user()}` })
  }
  return parts
}

/** What nothing here can remove, or shouldn't. */
function onlyYours(c: Computer): string[] {
  return [
    ...(hasBot(c) ? ['your Telegram bot: send /deletebot to @BotFather'] : []),
    ...(c.os === 'mac' && existsSync(inState(c, launcherPath)) ? [`${basename(launcherPath)}, if it's in System Settings → Privacy & Security → Full Disk Access: select it and click −`] : []),
    ...(c.chose && existsSync(c.state) ? [`${typed(c, c.state)}, the folder you chose for its queue and settings: see what else is in there first`] : []),
    ...(c.install.kind === 'source' ? [`the code you built it from: ${typed(c, c.install.dir)}`] : []),
  ]
}

function sayYours(yours: string[]): void {
  if (yours.length > 0) console.log(`Only you can remove:\n${yours.map(what => `  • ${what}`).join('\n')}`)
}

const user = () => process.env.USER || String(process.getuid?.() ?? '')

function stopLingering(c: Computer): boolean {
  return c.lingering!.off() || (c.here(['sudo', 'loginctl', 'disable-linger', user()]) && !c.lingering!.on())
}

/** What install.sh adds to a shell's startup file when ~/.local/bin isn't on the PATH, below an empty line. */
const SHELL_COMMENT = '# Afterhours (cq)'
const SHELL_LINE = 'export PATH="$HOME/.local/bin:$PATH"'
const SHELL_ADDED = `${SHELL_COMMENT}\n${SHELL_LINE}\n`

// Byte for byte (latin1): the rest of the file is yours, in whatever encoding.
const readBytes = (file: string) => (existsSync(file) ? readFileSync(file, 'latin1') : '')
const hasShellLine = (file: string) => readBytes(file).includes(SHELL_ADDED)
const shellFiles = (c: Computer) => (c.os === 'windows' ? [] : ['.zshrc', '.bash_profile', '.bashrc', '.profile'].map(name => join(c.home, name)).filter(hasShellLine))

/** Takes out just what was added, in the file itself: it may be a link to where you keep it. */
function dropShellLine(file: string): void {
  const rest = readBytes(file).replaceAll(`\n${SHELL_ADDED}`, '').replaceAll(SHELL_ADDED, '')
  // With nothing else in it, it was made for that line.
  if (rest === '' && !lstatSync(file).isSymbolicLink()) rmSync(file)
  else writeFileSync(file, rest, 'latin1')
}

/** ~/.local/bin may have been on the PATH only through the line that went, with more in it than cq. */
function stillInBin(c: Computer, shell: string[]): void {
  const programs = list(join(c.home, '.local', 'bin'))
  if (shell.length === 0 || programs.length === 0) return
  // Ubuntu's own ~/.profile, say, puts it there at the next login, now that the folder exists.
  const files = basename(shell[0]!).startsWith('.z') ? ['.zshrc', '.zprofile', '.zshenv'] : ['.bashrc', '.bash_profile', '.profile']
  if (files.some(name => readBytes(join(c.home, name)).includes('.local/bin'))) return
  const [is, it] = programs.length === 1 ? ['is', 'it'] : ['are', 'them']
  console.log(`\n${some(programs, 3).join(', ')} ${is} still in ~/.local/bin, which new terminals knew through that line. If you use ${it}, put it back:\n  echo '${SHELL_LINE}' >> ${typed(c, shell[0]!)}`)
}

function removeState(c: Computer): boolean {
  if (c.os === 'windows') moveSelfAside(c)
  // It can be a link to a folder on another disk.
  for (const dir of [realpathSync(c.state), c.state]) patiently(() => rmSync(dir, { recursive: true, force: true }))
  return !existsSync(c.state)
}

/** Windows holds on to the files of a program that just ended for another moment. */
function patiently(what: () => void): void {
  for (let tries = 0; ; tries++) {
    try {
      return what()
    } catch (err) {
      if (!isWindows || tries >= 20 || !/^(EBUSY|EPERM|EACCES|ENOTEMPTY)$/.test((err as NodeJS.ErrnoException).code ?? '')) throw err
      Bun.sleepSync(250)
    }
  }
}

/** Windows deletes no program that's running, but moves one: cq.exe goes to the temp folder, and from there once this has ended. */
function moveSelfAside(c: Computer): void {
  if (!within(c.state, process.execPath)) return
  // Only within a disk, and the temp folder can be on another.
  for (const dir of [tmpdir(), c.home]) {
    const aside = join(dir, `cq-${process.pid}.exe`)
    try {
      renameSync(process.execPath, aside)
    } catch {
      continue
    }
    return deleteOnceEnded(aside, process.pid)
  }
}

/** The PowerShell that deletes a file when the process `pid` has ended, trying for a while: a virus scanner may still be looking at it. */
export function onceEnded(file: string, pid: number): string {
  const path = shellQuote(file, true)
  return `Wait-Process -Id ${pid} -ErrorAction SilentlyContinue; foreach ($try in 1..30) { Remove-Item -Force -LiteralPath ${path} -ErrorAction SilentlyContinue; if (-not (Test-Path -LiteralPath ${path})) { break }; Start-Sleep 1 }`
}

/** Windows: deletes a file when the process `pid`, which can be this one, has ended. */
export function deleteOnceEnded(file: string, pid: number): void {
  const env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined))
  spawnDetached([conhost(), '--headless', 'powershell.exe', '-NoProfile', '-NonInteractive', '-Command', onceEnded(file, pid)], { cwd: tmpdir(), env })
}

/** What may have been installed for it, as the question says it. */
const names = (c: Computer): Record<Exclude<Added, 'linger' | 'polkit-rule' | 'earlier'>, string> => ({
  tmux: 'tmux',
  git: c.os === 'windows' ? 'Git for Windows' : 'Git',
  curl: 'curl',
  claude: 'Claude Code (your chats stay)',
  'apple-tools': "Apple's command line tools (Homebrew needs them, and anything that compiles)",
})

/** What removes something that was installed for Afterhours by the package manager `by`, as you'd type it; null when it's gone, or that can't be told. */
function removal(c: Computer, what: keyof ReturnType<typeof names>, by: string): string | null {
  const found = c.find(what)
  // The tmux in its folder went with that.
  if (!found || within(c.state, found)) return null
  if (what === 'claude') return claudeRemoval(found, c.os === 'windows')
  if (what === 'apple-tools') return `sudo rm -rf ${found}`
  if (c.os !== 'windows') return removeLine(what, by)
  // Git for Windows: `found` is <Git>\bin\bash.exe, and its own uninstaller is in <Git>.
  return c.run(['winget.exe', '--version']).ok ? 'winget uninstall --id Git.Git -e' : `Start-Process -Wait ${shellQuote(found.replace(/bin\\bash\.exe$/i, 'unins000.exe'), true)}`
}

/** What came along with it, a question for each: something else of yours may need it by now. */
function offer(c: Computer, added: Map<string, string> | null): void {
  const name = names(c)
  const known = (what: string): what is keyof typeof name => what in name
  const found = [...(added ?? [])].flatMap(([what, by]) => {
    const line = known(what) && removal(c, what, by)
    return line ? [{ name: name[what as keyof typeof name], line }] : []
  })
  // Homebrew got tmux for Afterhours, and knows whether something else needs it.
  if (c.install.kind === 'homebrew' && c.run(['brew', 'leaves', '--installed-as-dependency']).out.split('\n').includes('tmux')) found.push({ name: name.tmux, line: 'brew uninstall tmux' })
  if (found.length > 0) console.log(`\n${found.length === 1 ? 'This was' : 'These were'} installed for ${BRAND.name}. Something else of yours may need ${found.length === 1 ? 'it' : 'them'} by now.`)
  for (const { name, line } of found) {
    if (!confirmNo(`  Remove ${name}? It runs: ${line}`)) continue
    console.log(c.here(c.os === 'windows' ? ['powershell.exe', '-NoProfile', '-Command', line] : ['sh', '-c', line]) ? '  ✔ Removed.' : "  ✖ That didn't work.")
  }
  if (!added?.has('linger') && c.lingering?.on() && confirmNo(`\nPrograms of yours run on after you log out (lingering). ${BRAND.name} turns that on, unless you already had. Turn it off?`)) {
    console.log(stopLingering(c) ? '  ✔ Turned off.' : `  ✖ That didn't work. Do it yourself: sudo loginctl disable-linger ${user()}`)
  }
  if ((added && !added.has('earlier')) || c.install.kind === 'homebrew') return
  const tool = c.removeTool()
  const claude = claudeRemoval(c.find('claude'), c.os === 'windows')
  const lines = [...(tool ? [`${c.os === 'windows' ? name.git : name.tmux}: ${tool}`] : []), ...(claude ? [`${name.claude}: ${claude}`] : [])]
  if (lines.length > 0) console.log(`\n${BRAND.name} didn't note yet what it installed when it came here. If this was among it, and nothing else of yours needs it:\n${lines.map(line => `  ${line}`).join('\n')}`)
}

// --- cq reset ---------------------------------------------------------------------------------

/** What the bot knows of your chat with it: without these it answers your last messages again, and says its buttons are new. */
const BOT_STATE = ['telegram.offset', 'telegram.look']

export async function reset(c = thisComputer(), o: { setup?: () => Promise<void>; now?: Date } = {}): Promise<void> {
  const { setup: setUp = setup, now = new Date() } = o
  const no = await refusal(c)
  if (no) return fail(no)
  if (clearable(c).length === 0) {
    console.log(`There's no queue here yet, and no settings, so this just sets ${BRAND.name} up.\n`)
    return setUp()
  }
  const copy = copyFolder(c, now)
  const telegram = readConfig(inState(c, paths.config))?.telegram
  const apps = fromQueue(c, db => db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM remote_devices WHERE revoked_at IS NULL').get()!.n) ?? 0
  console.log(`This starts ${BRAND.name} over on this ${machine(c)}:`)
  console.log('  • its tasks end, and the queue, the history and the settings are cleared')
  console.log(`  • a copy of them is saved first, in ${typed(c, copy)}`)
  if (apps > 0) console.log(`  • ${many(apps, 'app')} paired with this ${machine(c)} can't reach it any more, until you pair ${apps === 1 ? 'it' : 'them'} again (cq pair)`)
  console.log('  • then cq setup runs again')
  await warn(c)
  console.log("\nYour projects stay as they are, and so do Claude's chats and your sign-in to Claude.")
  if (!confirmNo('Start over?')) return console.log('Nothing was changed.')
  const bot = telegram?.enabled && telegram.token && confirmYes(`Keep your Telegram bot${telegram.ownerName ? `, paired with ${telegram.ownerName}` : ''}?`) ? telegram : null

  console.log()
  if (!(await stopDaemon(c, () => c.background.stop()))) return fail(`${BRAND.name} didn't stop, so nothing was cleared.`)
  if (!(await endTasks(c))) return fail(`Its tasks didn't end, so nothing was cleared. End them yourself, then run this again: ${c.terminals.byHand()}`)
  console.log(`  ✔ Stopped ${BRAND.name} and its tasks`)
  if (sleepHeld(c) && !c.sleepAgain()) console.log(`  ! Sleep is still held off. To put that right: ${sleepByHand(c)}`)

  const last = lastTask(c)
  const chat = bot ? BOT_STATE.map(key => [key, stored(c, key)] as const) : []
  const unread = !telegram && hasBot(c)
  try {
    // Moved, not copied: that's done at once however big it is, and nothing is ever deleted.
    mkdirSync(copy, { recursive: true, mode: 0o700 })
    for (const name of clearable(c)) patiently(() => renameSync(join(c.state, name), join(copy, name)))
  } catch (err) {
    return fail(`Not everything could be put aside (${reason(err)}). What was is in ${typed(c, copy)}. Put that right, then run this again.`)
  }
  console.log(`  ✔ Saved the old queue, history and settings in ${typed(c, copy)}`)

  const store = new Store(inState(c, paths.db))
  store.countOnFrom(last)
  for (const [key, value] of chat) if (value !== null) store.kvSet(key, value)
  store.close()
  if (bot) {
    writeFileAtomic(inState(c, paths.config), JSON.stringify({ telegram: bot }, null, 2) + '\n', 0o600)
    console.log('  ✔ Kept your Telegram bot')
  } else if (unread) {
    console.log("  ! The old settings can't be read, so your bot has to be connected again. Its token is still in the copy, in config.json.")
  }
  console.log()
  await setUp()
}

/** ~/.afterhours/backups/2026-12-25-1004 */
function copyFolder(c: Computer, now: Date): string {
  const two = (n: number) => String(n).padStart(2, '0')
  const name = `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}-${two(now.getHours())}${two(now.getMinutes())}`
  const taken = new Set(list(inState(c, paths.backups)))
  let free = name
  for (let n = 2; taken.has(free); n++) free = `${name}-${n}`
  return join(inState(c, paths.backups), free)
}

/**
 * What cq and the daemon keep in the state folder: all in `paths`, but for the programs (Full Disk
 * Access is given to one of them), the note of what was installed, and earlier copies. `env` isn't in
 * there: you wrote that yourself. Nor is anything else in a folder you chose.
 */
function clearable(c: Computer): string[] {
  const top = (path: string) => relative(CQ_HOME, path).split(sep)[0]!
  const stays = new Set([paths.home, paths.bin, paths.added, paths.backups].map(top))
  const ours = new Set(Object.values(paths).map(top).filter(name => !stays.has(name)))
  // SQLite has what isn't in the database yet beside it.
  return list(c.state).filter(name => ours.has(name.replace(/-(wal|shm|journal)$/, '')))
}

/** The number of the last task there was. Each that ran has a settings file, named by it, so a queue that can't be read is no problem. */
function lastTask(c: Computer): number {
  const seq = fromQueue(c, db => db.query<{ seq: number }, []>(`SELECT seq FROM sqlite_sequence WHERE name = 'jobs'`).get()?.seq)
  return Math.max(seq ?? 0, ...list(inState(c, paths.jobs)).map(name => parseInt(name, 10) || 0))
}
