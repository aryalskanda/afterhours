import { randomInt, randomUUID } from 'node:crypto'
import { existsSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { repoOf, samePath, within } from '../shared/paths'
import { commitSubject, labelled, type Naming } from '@afterhours/protocol'
import { BRAND } from '../shared/brand'
import { signed } from './attribution'
import type { Config } from '../shared/config'
import { inChain, SCOUT, type Approval, type ExecMode, type Job, type JobSpec, type LaunchSpec, type LimitState, type LimitWindow } from '../shared/types'
import { TOKEN } from './account'
import { duration, excerpt, modeLabel, oneLine, taskTitle } from './format'
import type { Worktree } from './system'
import { claudeArgv, sessionSettings, type ScriptPaths } from './launch'
import { currentLimits, EARLY_GRACE_MS, fallbackModel, modelFamily, modelLimited, pickResetTime, pickWrapUpReset, type ResetPick, resetsOnScreen, windowsFromStatusline, withoutUsed } from './limits'
import { describeAnswers, permissionDetail, promptOf, type Notice, type Question, type TerminalPrompt } from './notify'
import { addDirDialog, choosePlanOption, exitSelected, feedbackOption, matchOption, menuDialog, planDialog, themeDialog, trustDialog, type MenuOption, type PromptDialog } from './screens'
import { findSessions, type LiveSession, whereLabel } from './sessions'
import type { Store } from './store'
import { tail, type TmuxDriver } from './tmux'
import { suggestionLabel, usableSuggestions } from './rules'
import { toolName, toolSummary } from './tools'
import { withAttachments } from './uploads'
import type { LimitWait } from './usage'
import { isDiskFull } from './disk'
import { endProcesses, systemProcs, type Procs } from './procs'
import { lookAtCommands, worked, type CommandState, type LookAtCommands } from './background'
import { costOf, mentionedSince, outputFiles, readTranscript, usageOf, wrappedUpAt } from './transcript'

/** A tool call starting or ending in the running task, for apps watching it live. */
export interface ToolActivity {
  job: number
  at: number
  phase: 'start' | 'end'
  tool: string
  detail: string
}

/** A conversation longer than this isn't opened in VS Code by itself after a task (VS Code can hang loading it). */
export const REOPEN_MAX_BYTES = 5 * 1_048_576

export interface RunnerDeps {
  store: Store
  tmux: TmuxDriver
  notify: (notice: Notice) => void
  config: () => Config
  saveConfig: (config: Config) => void
  now: () => number
  claudePath: string
  /** argv prefix that runs this program (`cq`), used for `cq launch <id>` inside tmux. */
  selfCommand: string[]
  port: number
  home: string
  jobsDir: string
  scripts: ScriptPaths
  writeFile: (path: string, text: string) => void
  sessionHolders: (sessionId: string) => LiveSession[]
  git: {
    head(dir: string): Promise<string | null>
    diffStat(dir: string, since: string | null): Promise<string | null>
    worktree(projectDir: string, jobId: number, text: string, base?: string, o?: { naming?: Naming; taken?: string[] }): Promise<Worktree | null>
    /** The top of the repo `dir` is in; null outside git. */
    top?(dir: string): Promise<string | null>
    commitAll(dir: string, message: string): Promise<boolean>
    /** The folder's files as a git tree, without touching the index or refs; null outside git. */
    snapshot(dir: string): Promise<string | null>
  }
  killPid: (pid: number) => void
  log: (line: string) => void
  /** A write failed because the disk is full: said at once, not only in the log. */
  diskFull?: () => void
  /** Defaults to Bun.sleep; tests make waiting instant. */
  sleep?: (ms: number) => Promise<void>
  /** Opens a conversation in VS Code again, after a task took it from there. */
  reopenInVsCode?: (sessionId: string, folder: string) => void
  /** Tool calls as they happen, for apps watching the task. */
  activity?: (a: ToolActivity) => void
  /** Whether a folder is one the machine shares with apps (extra folders a rule may allow). */
  allowedDir?: (dir: string) => boolean
  /** Where apps' attachments are kept; a task with some may read there. */
  uploadsDir?: string
  /** Finding and ending a task's processes (tests use a fake). */
  procs?: Procs
  /** What a task's background commands are doing (tests use a fake). */
  commands?: LookAtCommands
  /** The models Claude Code offers now, in its order: where a task goes when its model is at its limit. */
  models?: () => string[]
  /** Whether Claude Code saved a conversation (one that never got its first message wasn't). Unset: assumed yes. */
  conversationExists?: (sessionId: string) => boolean
  /** A task is about to go on with this conversation: its name loses what older versions put in it. */
  resuming?: (sessionId: string) => void
  /** What Claude Code signs a commit with in this folder; unset or empty: nothing. */
  attribution?: (dir: string) => string
  /** Whether Claude is signed in here. Unset: a task that's turned down simply pauses. */
  signIn?: {
    readonly out: boolean
    /** Claude turned this task down: it isn't signed in. */
    refused(job: number): void
    /** A task started then has got an answer. */
    works(since: number): void
  }
}

/** Why a task pauses that Claude turned down. Apps offer to sign in where they see it. */
export const SIGNED_OUT = 'Claude is signed out on this machine'

/** Paused until someone signs in; also in the words of versions before 0.11.0. */
export const waitsForSignIn = (job: Pick<Job, 'status' | 'holdReason'>): boolean =>
  job.status === 'held' && (job.holdReason === SIGNED_OUT || (job.holdReason?.startsWith('Claude stopped with "authentication_failed"') ?? false))

/** What a hook sends: the documented common fields plus per-event ones. */
export interface HookPayload {
  session_id?: string
  transcript_path?: string
  permission_mode?: string
  tool_name?: string
  tool_input?: Record<string, unknown>
  notification_type?: string
  message?: string
  error?: string
  error_details?: string
  last_assistant_message?: string
  background_tasks?: { id?: string; type?: string; status?: string; description?: string }[]
  stop_hook_active?: boolean
  [key: string]: unknown
}

type HookResponse = Record<string, unknown>

interface Resolution {
  status: 'allowed' | 'denied' | 'answered' | 'expired'
  answer: string | null
  /** Allowed with one of the request's suggestions applied (its index). */
  rule?: number
  /** Answered at this computer, on the page `cq web` opens: Claude isn't told that you're away. */
  here?: boolean
}

interface Background {
  since: number
  /** When it's given up on. */
  until: number
  /** The commands' ids, as far as they have any. */
  ids: string[]
  /** Where the commands print, when that's known for all of them: then they can be looked at. */
  outputs?: string[]
  lookedAt?: number
  /** How they were when they last did something, and when that was. */
  last?: { at: number; state: CommandState[] }
  /** Its wait has been made longer already: that's done once. */
  extended?: boolean
}

/** In-memory state for the job being supervised. Rebuilt from the database after a restart. */
interface Runtime {
  window: string
  launchedAt: number
  sessionStarted: boolean
  lastActivity: number
  /** Claude did something after opening (took the prompt, used a tool): it started. */
  moved?: boolean
  lastTool?: string
  plan?: {
    since: number
    attempts: number
    sentAt?: number
    choice?: string
    switchAfter?: ExecMode
    reviewCode?: string
    feedbackStage?: 'selected' | 'typed'
  }
  /** Plan approved with "manually approve edits"; switch to the job's mode on the next permission prompt. */
  switchAfter?: ExecMode
  trust?: { since: number; code?: string; approved?: boolean }
  limit?: { at: number | null; window?: string; since: number; stage: 0 | 1 | 2; sentAt?: number; force?: boolean; /** Its model hit its own limit: start it again on the model it was moved to. */ switched?: boolean; /** Reset before its time, at `at`. */ early?: boolean; /** When its screen was last read for limit resets the account has. */ lookedAt?: number }
  retry?: { at: number; count: number }
  /** The turn ended with background commands still running; Claude wakes again when they finish. */
  background?: Background
  /** Told to wrap up at a limit, and until when it waited for it: that note doesn't count again after. */
  wrapUp?: { toldAt: number; until: number }
  finishing?: { since: number; exitSentAt?: number }
  promptSeenAt?: number
  /** An MCP server asked for input (what it said): the reason to pause if its screen can't be answered from here. */
  elicitation?: string
  /** A menu in the terminal: how often it was seen in a row, and since when it's gone; your pick, until it's pressed. */
  menu?: { key?: string; seen: number; gone: number; lookedAt?: number; pick?: { key: string; label: string }; pressed?: { key: string; at: number }; failed?: number }
  /** When you last typed or pressed keys into the session (say, keys), to tell who ended a limit wait. */
  saidAt?: number
  /** Work time not yet written to the job, and when it was last counted. */
  unsaved?: number
  countedAt?: number
  /** What Claude had said when it was first asked for its plan: the answer, if it turns out there's nothing to plan. */
  beforeNudge?: string
}

/** Why a task you stopped is paused. */
export const STOPPED = 'stopped by you'
/** Why a task is paused when only you can say whether Claude may work in its folder. */
export const UNTRUSTED = 'waiting for you to trust the folder'
/** A working task quiet for this long may be at a menu; then its screen is read this often. */
const PROMPT_QUIET_MS = 10_000
const PROMPT_LOOK_MS = 5000
/** After Enter, a menu gets this long to close before it's taken to be asking again. */
const PROMPT_CLOSE_MS = 6000

const questionsIn = (a: Approval): Question[] => (a.payload as { questions?: Question[] } | null)?.questions ?? []

/** How Claude says a plan-first task needs no plan: the first words of its reply to the nudge. */
export const NOTHING_TO_PLAN = 'Nothing to plan:'

/** How long a task waits for someone changing it, unless they keep at it: a forgotten edit can't hold the queue. */
export const EDIT_LOCK_MS = 15 * 60_000
const NUDGE =
  "You're running unattended from a prompt queue and the user can't reply right now. " +
  'Make reasonable assumptions, finish your plan, and call ExitPlanMode to present it. ' +
  "If the task is already done and there is nothing left to plan or change, don't present a plan: " +
  `reply with one line that starts with "${NOTHING_TO_PLAN}" and says why.`

/** What the work model is told when it takes over an approved plan (plan with one model, work with another). */
const HANDOFF_PROMPT = 'Your plan is approved. Carry it out now, step by step, and finish the task.'

/** What an ask task tells Claude when it presents a plan anyway. */
const ASK_FEEDBACK = "This task is a question: answer it directly in your reply. Don't present a plan or change anything."

/** Whether the work runs on another model or effort than the plan. */
export function differentWork(job: Pick<Job, 'model' | 'workModel' | 'effort' | 'workEffort'>): boolean {
  return Boolean((job.workModel && job.workModel !== job.model) || (job.workEffort && job.workEffort !== job.effort))
}

/** "sonnet at medium", "sonnet", or "medium effort": what carries a plan out. */
function workLabel(job: Pick<Job, 'model' | 'workModel' | 'effort' | 'workEffort'>): string {
  const model = job.workModel && job.workModel !== job.model ? job.workModel : null
  const effort = job.workEffort && job.workEffort !== job.effort ? job.workEffort : null
  return model && effort ? `${model} at ${effort}` : (model ?? `${job.model} at ${effort}`)
}

/** Tools that only read your files: a mode that doesn't ask allows them at once, inside the folders apps may use. */
const READ_FILES = new Set(['Read', 'Glob', 'Grep', 'LS', 'NotebookRead'])
/** And the web: nothing on your disk. */
const READ_WEB = new Set(['WebFetch', 'WebSearch'])

/** Where a read tool is pointed: its file or folder, or null when it has none (Glob and Grep search the task's own folder). */
function readPath(input: Record<string, unknown> | undefined): string | null {
  for (const key of ['file_path', 'notebook_path', 'path']) {
    const v = input?.[key]
    if (typeof v === 'string' && v) return v
  }
  return null
}

/** The path with its symlinks followed, as far as it exists (a file Claude is about to read may not). */
function realOf(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    const parent = dirname(path)
    return parent === path ? path : join(realOf(parent), basename(path))
  }
}

function inside(path: string, dir: string): boolean {
  return within(realOf(dir), path)
}

/** Whether a tool changes something: the edit tools, and anything from an MCP server. */
function isChange(tool: string): boolean {
  return ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(tool) || tool.startsWith('mcp__')
}

/**
 * What a task that plans first is told when it asks to change something while still in plan mode:
 * nothing can change yet, so the ask never goes to the phone; presenting the plan is the way on.
 */
function planFirstReason(review: boolean): string {
  return (
    "This task plans first and you're still in plan mode, so nothing can change yet. " +
    `Present your plan now with ExitPlanMode. ${review ? 'The user reviews it' : "It's approved automatically"}, ` +
    'and then you can make this change.'
  )
}

const CODE_LETTERS = 'abcdefghijkmnopqrstuvwxyz' // no "l": it reads like 1 and I on a phone

/** A key typed right after Esc arrives as one Alt+key sequence; wait this long in between. */
const ESC_SETTLE_MS = 600

/** A percentage only grows until its window is over, give or take the rounding. */
const EARLY_DROP = 5

/** After a limit came back early, a screen may still name the limit reset that did it for this long. */
const USED_RESET_MS = 10 * 60_000

/** Whether two readings of a window say the same, as one that's only repeated does. */
const sameReading = (a: LimitWindow | undefined, b: LimitWindow | undefined): boolean =>
  a?.usedPct != null && b?.usedPct != null && Math.abs(a.usedPct - b.usedPct) < 1.5 && Math.abs((a.resetsAt ?? 0) - (b.resetsAt ?? 0)) < 5 * 60_000

/** When a limit ends isn't known: it's tried again after this long. */
const UNKNOWN_RESET_MS = 15 * 60_000

/** Events that prove a turn ran again after a usage-limit stop. */
const ACTIVITY_EVENTS = new Set(['UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PermissionRequest', 'Stop'])

/** Background work that always finishes and wakes the session; shells and monitors may run forever. */
const FINITE_TASKS = new Set(['subagent', 'workflow'])
/** Background work that always ends (subagents, workflows) is waited on this many times longer than commands. */
const UNBOUNDED_WAIT = 3

/** How often background commands are looked at. */
const COMMANDS_LOOK_MS = 15_000
/** Servers that did nothing for this long aren't waited on; a command that did something since is still at work. */
const COMMANDS_QUIET_MS = 2 * 60_000

/** What a background task is, in a few words: its description, else its kind. */
function backgroundLabel(t: { type?: string; description?: string }): string {
  const d = (t.description ?? '').trim()
  return d ? excerpt(d, 60) : t.type === 'subagent' ? 'a subagent' : t.type === 'workflow' ? 'a workflow' : 'a background command'
}

/** From when a task's own runs of its conversation count (a little before it started, for clocks). */
export function taskStart(job: Pick<Job, 'startedAt'>): number {
  return job.startedAt ? job.startedAt - 1000 : 0
}

export function windowName(jobId: number): string {
  return `job-${jobId}`
}

/**
 * Whether the job may close the other windows holding its conversation: you asked it to take the
 * conversation over, and every one of them is an idle interactive session opened before you asked.
 * A window you (re)opened afterwards is never closed; you're asked again instead.
 */
export function canTakeOver(job: Pick<Job, 'takeoverAt'>, holders: LiveSession[]): boolean {
  const since = job.takeoverAt
  if (since === null || holders.length === 0) return false
  return holders.every(h => (h.kind ?? 'interactive') === 'interactive' && h.status !== 'busy' && (h.startedAt ?? 0) <= since)
}

/** How long a task taken off the queue can be put back. */
const RESTORE_MS = 10 * 60_000

/** After asking the other windows to close, how long to wait for them to let go of the conversation. */
const RELEASE_WAIT_MS = 10_000
/** And how long to watch for one opening it again (an editor that restarts its Claude process). */
const RELEASE_SETTLE_MS = 1500

/** What a queued task waits for: `after` when it was told to follow that task. */
export interface Wait {
  job: number
  why: 'after' | 'conversation' | 'project'
}

/** One project: the same folder, one inside the other, or two in one git repo. */
function sameProject(a: string, b: string): boolean {
  if (within(a, b) || within(b, a)) return true
  const repo = repoOf(a)
  return repo !== null && samePath(repo, repoOf(b) ?? '')
}

export class Runner {
  /** Only VS Code has the conversation open, and you've said to take it from there without asking. */
  private fromVsCode(holders: LiveSession[]): boolean {
    return this.d.config().takeOverVsCode !== false && holders.length > 0 && holders.every(h => h.entrypoint === 'claude-vscode' && (h.kind ?? 'interactive') === 'interactive')
  }

  private runtimes = new Map<number, Runtime>()
  private waiters = new Map<string, (r: Resolution) => void>()
  private limitNotified = new Set<number>()
  private killing = new Set<number>()
  private diskFullAt = 0
  private ticking = false
  private tickStartedAt = 0
  private stallLoggedAt = 0
  /** When each job was last started again after its window vanished (one try per 10 minutes). */
  private recoveredAt = new Map<number, number>()

  constructor(private d: RunnerDeps) {}

  // --- queue ------------------------------------------------------------------

  enqueue(spec: JobSpec): Job {
    return this.d.store.addJob(spec, this.d.now())
  }

  /** Nobody is signed in to Claude here: nothing starts until someone is. */
  get signedOut(): boolean {
    return this.d.signIn?.out ?? false
  }

  get paused(): boolean {
    return this.d.store.kvGet<boolean>('paused') ?? false
  }

  setPaused(paused: boolean): void {
    this.d.store.kvSet('paused', paused)
  }

  hasWork(): boolean {
    return this.d.store.running().length > 0 || (!this.paused && this.d.store.queued().length > 0)
  }

  /**
   * The task a control means: the one named, else (where several run) the one that started last,
   * preferring one that `prefer` picks. Null when nothing is running.
   */
  private target(id?: number, prefer?: (job: Job) => boolean): Job | null {
    const running = this.d.store.running()
    if (id !== undefined) return running.find(j => j.id === id) ?? null
    return (prefer && running.filter(prefer).at(-1)) || running.at(-1) || null
  }

  /**
   * What a task would collide with: its conversation, and the project it changes (none when it only
   * answers). `own`: it works on a branch of its own, in a worktree.
   */
  private footprint(job: Job): { session: string | null; project: string | null; dir: string | null; own: boolean } {
    const session = job.sessionId ?? (job.sessionPolicy === 'continue' ? (this.d.store.getThread(job.projectDir)?.sessionId ?? null) : null)
    if (job.execMode === 'plan' && !job.plan) return { session, project: null, dir: null, own: false }
    if (job.status === 'running' || job.status === 'held') {
      return { session, project: job.projectDir, dir: job.workDir ?? job.launchSpec?.cwd ?? job.projectDir, own: Boolean(job.workDir) }
    }
    // Queued: a new conversation in a git repo gets its own worktree; anything else works in place.
    const fresh = job.isolate && !session && !job.workDir && existsSync(join(job.projectDir, '.git'))
    return { session, project: job.projectDir, dir: fresh ? null : (job.workDir ?? job.projectDir), own: fresh || Boolean(job.workDir) }
  }

  /**
   * Which of `others` keeps `job` waiting; null when it can run beside them all. Projects run side
   * by side, and one project's tasks run one after another, each building on the last. A task that
   * only answers changes nothing, so only its own conversation keeps it. With `stack` off, tasks on
   * branches of their own don't build on each other, so they needn't wait either.
   */
  collision(job: Job, others: Job[]): { job: number; why: 'conversation' | 'project' } | null {
    const mine = this.footprint(job)
    const stack = this.d.config().stack
    for (const other of others) {
      const theirs = this.footprint(other)
      if (mine.session && mine.session === theirs.session) return { job: other.id, why: 'conversation' }
      if (!mine.project || !theirs.project) continue
      const sameDir = mine.dir !== null && theirs.dir !== null && samePath(mine.dir, theirs.dir)
      const apart = !stack && (mine.own || theirs.own)
      if (sameDir || (!apart && sameProject(mine.project, theirs.project))) return { job: other.id, why: 'project' }
    }
    return null
  }

  /** On hold, being changed, or scheduled for later: it keeps its place, and the next one may go first. */
  private resting(job: Job, now: number): boolean {
    return job.onHold || (job.editingUntil !== null && now < job.editingUntil) || (job.notBefore !== null && now < job.notBefore)
  }

  /**
   * The queued tasks that wait for another task, and which: the one they were told to follow, else
   * the last one before them in their project or conversation. The rest start as soon as they may
   * (see startNext, which goes by the same rules).
   */
  waits(): Map<number, Wait> {
    const now = this.d.now()
    const waits = new Map<number, Wait>()
    const line = this.d.store.running().reverse()
    for (const job of this.d.store.queued()) {
      const before = job.afterJob !== null ? this.d.store.getJob(job.afterJob) : null
      if (before && (before.status === 'queued' || before.status === 'running' || before.status === 'held')) {
        waits.set(job.id, { job: before.id, why: 'after' })
        continue
      }
      if (this.resting(job, now)) continue
      const hit = this.collision(job, line)
      if (hit) waits.set(job.id, hit)
      line.unshift(job)
    }
    return waits
  }

  /** The usage limits as they stand now: a window that has reset since the last reading is unknown. */
  limits(): LimitState {
    return currentLimits(this.d.store.kvGet<LimitState>('limits') ?? {}, this.d.now())
  }

  private saveLimits(state: LimitState): void {
    this.d.store.kvSet('limits', state)
  }

  /** The limits as Claude Code gives them when it's asked (usage.ts), a model's own included, and which of them came `back` early. */
  readLimits(r: Pick<LimitState, 'fiveHour' | 'sevenDay'> & { models: Record<string, LimitWindow> }, back: string[] = []): void {
    const now = this.d.now()
    const was = this.limits()
    // Used less than before, in a window that isn't over: it was reset early.
    const early = (a: LimitWindow | undefined, b: LimitWindow | undefined) => (a?.usedPct != null && a.resetsAt !== null && b?.usedPct != null && a.usedPct - b.usedPct >= EARLY_DROP ? a : undefined)
    const [five, week] = [early(was.fiveHour, r.fiveHour), early(was.sevenDay, r.sevenDay)]
    const models = Object.fromEntries(Object.entries(was.models ?? {}).filter(([family]) => (r.models[family]?.usedPct ?? 100) >= 100))
    this.saveLimits({
      ...was,
      ...(r.fiveHour ? { fiveHour: r.fiveHour } : {}),
      ...(r.sevenDay ? { sevenDay: r.sevenDay } : {}),
      ...(was.models ? { models } : {}),
      ...(five || week || back.length > 0 ? { before: { at: now, fiveHour: five ?? was.before?.fiveHour, sevenDay: week ?? was.before?.sevenDay } } : {}),
      // Back early: that's what a limit reset is for, so one of that kind has been used.
      ...(was.resets ? { resets: withoutUsed(was.resets, back) } : {}),
      updatedAt: now,
    })
    this.sampleLimits(now)
  }

  /** What waits on a usage limit now: tasks stopped by one, and the queue behind them. */
  limitWait(): LimitWait | null {
    const now = this.d.now()
    const { blockedUntil, blockedAt } = this.limits()
    const stops = this.d.store
      .running()
      .filter(j => j.phase === 'limited' && j.status === 'running')
      .map(j => this.runtime(j).limit)
      .filter((l): l is NonNullable<typeof l> => l !== undefined && !l.switched && !l.early && !l.force && l.stage === 0)
    const queued = blockedUntil && blockedUntil > now && !this.paused && this.d.store.queued().some(j => !j.onHold)
    if (stops.length === 0 && !queued) return null
    const last = stops.length > 0 ? stops.reduce((a, b) => (b.since > a.since ? b : a)) : null
    return {
      since: last?.since ?? blockedAt ?? 0,
      until: last ? (stops.some(l => l.at === null) ? null : Math.max(...stops.map(l => l.at!))) : blockedUntil!,
      window: last?.window,
      models: stops.flatMap(l => (l.window?.startsWith('model:') ? [l.window.slice('model:'.length)] : [])),
    }
  }

  /** The limit is free again before its time: new tasks start, and the ones it stopped go on. Returns those. */
  limitFreed(): number[] {
    const now = this.d.now()
    this.saveLimits({ ...this.limits(), blockedUntil: null, freedAt: now })
    const going = this.d.store.running().filter(j => {
      const limit = j.phase === 'limited' && j.status === 'running' ? this.runtime(j).limit : undefined
      if (!limit || limit.switched || limit.stage > 0) return false
      Object.assign(limit, { at: now, early: true })
      return true
    })
    if (going.length > 0) this.d.log(`${going.map(j => `#${j.id}`).join(', ')}: ${BRAND.name} types continue in ${EARLY_GRACE_MS / 1000}s unless Claude Code continues first`)
    return going.map(j => j.id)
  }

  /** Claude Code names the limit resets an account has on its screen only: what it says is kept, and new ones are news. */
  private noteResets(screen: string): void {
    const now = this.d.now()
    const resets = resetsOnScreen(screen, now)
    const l = this.limits()
    if (resets.length === 0 || (l.before && now - l.before.at < USED_RESET_MS)) return
    const known = l.resets ?? []
    // Each screen may name only some of them.
    const all = [...known.filter(k => !resets.some(r => r.kind === k.kind)), ...resets]
    if (JSON.stringify(all) === JSON.stringify(known)) return
    this.saveLimits({ ...l, resets: all })
    const fresh = resets.filter(r => r.left > (known.find(k => k.kind === r.kind && k.until === r.until)?.left ?? 0))
    if (fresh.length > 0) this.d.notify({ type: 'reset_offer', resets: fresh, last: false })
  }

  /**
   * Moves a task off a model family that's at its own limit (its plan model, its work model, or
   * both), to the model `fallbackModel` picks, and says so. Null when every model is at its limit.
   */
  private moveOffModel(job: Job, family: string): Job | null {
    const now = this.d.now()
    const limits = this.limits()
    const working = job.planApproved && job.workModel ? job.workModel : job.model
    const other = working === job.model ? job.workModel : job.model
    const to = fallbackModel({ current: family, other, preferred: this.d.config().defaults.model, offered: this.d.models?.() ?? [], limits, now })
    if (!to) return null
    const patch: Partial<Job> = {}
    if (modelFamily(job.model) === family) patch.model = to
    if (job.workModel && modelFamily(job.workModel) === family) patch.workModel = to
    // Named by an alias ("best") that turned out to be this model: the one it runs on now moves.
    if (!patch.model && !patch.workModel) {
      if (working === job.workModel) patch.workModel = to
      else patch.model = to
    }
    // Planning and working on the same model now: it's simply that model.
    const workModel = patch.workModel !== undefined ? patch.workModel : job.workModel
    if (workModel && workModel === (patch.model ?? job.model)) patch.workModel = null
    const updated = this.d.store.updateJob(job.id, patch)
    const until = limits.models?.[family] ?? null
    this.d.log(`#${job.id}: ${family} is at its own limit${until ? ` until ${new Date(until).toISOString()}` : ''}; it carries on with ${to}`)
    this.d.notify({ type: 'model_switched', job: updated, from: family, to, until })
    return updated
  }

  /**
   * Claude Code is signed in to another account: usage limits are an account's own, so the old
   * one's readings and its block on new tasks no longer apply. A task waiting on the old account's
   * reset is continued now. Returns the tasks continued.
   */
  accountChanged(): number[] {
    this.saveLimits({})
    const continued: number[] = []
    for (const job of this.d.store.running()) {
      const rt = this.runtimes.get(job.id)
      if (job.phase === 'limited' && rt) {
        rt.limit = { ...(rt.limit ?? { at: null, since: this.d.now(), stage: 0 }), force: true }
        continued.push(job.id)
      }
    }
    this.d.log(`Claude Code is signed in to another account: usage limits start fresh${continued.length ? `; continuing #${continued.join(', #')}` : ''}`)
    return continued
  }

  launchSpec(id: number): LaunchSpec | null {
    return this.d.store.getJob(id)?.launchSpec ?? null
  }

  runtimeInfo(jobId: number): { lastActivity: number; lastTool?: string } | null {
    const rt = this.runtimes.get(jobId)
    return rt ? { lastActivity: rt.lastActivity, lastTool: rt.lastTool } : null
  }

  // --- main loop ----------------------------------------------------------------

  async tick(): Promise<void> {
    if (this.ticking) {
      // One supervision pass at a time; one that hangs would stop limit restarts, so say so.
      const now = this.d.now()
      if (now - this.tickStartedAt > 60_000 && now - this.stallLoggedAt > 60_000) {
        this.stallLoggedAt = now
        this.d.log(`supervision has been stuck for ${duration(now - this.tickStartedAt)}`)
      }
      return
    }
    this.ticking = true
    this.tickStartedAt = this.d.now()
    try {
      const running = this.d.store.running()
      for (const job of running) {
        // One that ended while another was looked at is left alone.
        if (!this.ended(job.id)) await this.supervise(this.d.store.getJob(job.id) ?? job)
      }
      // One start a tick. A project that frees up this tick has its next task started on a later one.
      await this.startNext()
    } catch (err) {
      if (isDiskFull(err)) {
        // Every tick fails the same way until there's room: once a minute in the log is enough.
        if (this.d.now() - this.diskFullAt > 60_000) {
          this.diskFullAt = this.d.now()
          this.d.log(`tick failed: the disk is full (${err instanceof Error ? err.message : err})`)
          this.d.diskFull?.()
        }
      } else {
        this.d.log(`tick failed: ${err instanceof Error ? (err.stack ?? err.message) : err}`)
      }
    } finally {
      this.ticking = false
    }
  }

  private async startNext(): Promise<void> {
    if (this.paused || this.d.signIn?.out) return
    const now = this.d.now()
    const blockedUntil = this.limits().blockedUntil
    if (blockedUntil && now < blockedUntil) return
    const running = this.d.store.running()
    // The account's usage limit stops every task, so nothing new starts while one waits on it.
    if (running.some(j => j.phase === 'limited')) return
    /** What a later task may not overtake or run beside: what runs, and those already waiting their turn. */
    const line = [...running]
    for (const job of this.d.store.queued()) {
      if (this.resting(job, now)) continue
      if (job.afterJob !== null) {
        const before = this.d.store.getJob(job.afterJob)
        if (before && (before.status === 'queued' || before.status === 'running' || before.status === 'held')) continue
        if (!before || before.status !== 'done') {
          const reason = `#${job.afterJob} ${before ? (before.status === 'failed' ? 'failed' : 'was cancelled') : 'is gone'}, so #${job.id}, which waited for it, didn't start`
          const dropped = this.d.store.updateJob(job.id, { status: 'cancelled', finishedAt: now, error: reason })
          this.d.notify({ type: 'failed', job: dropped, reason })
          this.scheduleRepeat(dropped)
          continue
        }
      }
      // Its project is busy: it keeps its place there, and other projects go ahead.
      if (this.collision(job, line)) {
        line.push(job)
        continue
      }
      await this.launch(job)
      return
    }
  }

  /** A daily task queues its next run when this one ends, however it ended. */
  private scheduleRepeat(job: Job): void {
    if (job.repeatDaily === null) return
    const next = new Date(this.d.now())
    next.setHours(Math.floor(job.repeatDaily / 60), job.repeatDaily % 60, 0, 0)
    if (next.getTime() <= this.d.now()) next.setDate(next.getDate() + 1)
    const again = this.enqueue({
      projectDir: job.projectDir,
      prompt: job.prompt,
      plan: job.plan,
      review: job.review,
      execMode: job.execMode,
      model: job.model,
      effort: job.effort,
      sessionPolicy: job.sessionPolicy === 'session' ? 'continue' : job.sessionPolicy,
      isolate: job.isolate,
      source: job.source,
      notBefore: next.getTime(),
      repeatDaily: job.repeatDaily,
      maxMinutes: job.maxMinutes,
      workModel: job.workModel,
      workEffort: job.workEffort,
    })
    this.d.log(`#${job.id} repeats daily: #${again.id} is queued for ${next.toISOString()}`)
  }

  /**
   * Whether a task has ended (killed, skipped, finished) since the code holding it last looked:
   * then that code must leave it alone, so a task killed mid-launch never starts again.
   */
  private ended(id: number): boolean {
    const status = this.d.store.getJob(id)?.status
    return status === undefined || status === 'cancelled' || status === 'done' || status === 'failed'
  }

  private runtime(job: Job): Runtime {
    let rt = this.runtimes.get(job.id)
    if (!rt) {
      const now = this.d.now()
      rt = {
        window: windowName(job.id),
        launchedAt: job.lastEventAt ?? job.startedAt ?? now,
        sessionStarted: job.transcriptPath !== null,
        lastActivity: job.lastEventAt ?? now,
      }
      if (job.phase === 'finishing') rt.finishing = { since: now }
      // Waiting on background commands: until when it was, whatever they are.
      if (job.waitingSince !== null && job.waitingUntil !== null) {
        rt.background = { since: job.waitingSince, until: job.waitingUntil, ids: [] }
      }
      if (job.phase === 'limited') rt.limit = { at: this.limits().blockedUntil ?? null, since: now, stage: 0 }
      this.runtimes.set(job.id, rt)
    }
    return rt
  }

  private async launch(job: Job, promptOverride?: string, opts: { skipConflictCheck?: boolean } = {}): Promise<void> {
    if (this.ended(job.id)) return
    const now = this.d.now()
    const config = this.d.config()
    // Its model is at its own limit: it starts on another one rather than waiting.
    const runsOn = job.planApproved && job.workModel ? job.workModel : job.model
    if (modelLimited(this.limits(), runsOn, now)) job = this.moveOffModel(job, modelFamily(runsOn)) ?? job
    if (!existsSync(job.projectDir)) {
      this.d.store.updateJob(job.id, { status: 'failed', finishedAt: now, error: `folder not found: ${job.projectDir}` })
      this.d.notify({ type: 'failed', job: this.d.store.getJob(job.id)!, reason: `folder not found: ${job.projectDir}` })
      return
    }

    // A thread whose worktree you've since removed can't be continued: start a new conversation.
    let thread = job.sessionPolicy === 'continue' && !job.sessionId ? this.d.store.getThread(job.projectDir) : null
    if (thread?.workDir && !existsSync(thread.workDir)) thread = null
    let sessionId = job.sessionId ?? thread?.sessionId ?? null
    // A follow-up runs where its conversation lives: on that conversation's branch, if it has one.
    const home = !job.workDir && sessionId ? this.d.store.sessionWorktree(sessionId) : null
    const lives = home && existsSync(home.workDir) ? home : null
    let workDir = job.workDir ?? lives?.workDir ?? thread?.workDir ?? null
    let branch = job.branch ?? lives?.branch ?? null
    let sessionArgs: string[]
    let isNew = false
    let tookEntry: string | null = null
    // Never saved (Claude Code stopped before its first message): there's nothing to resume, so it starts.
    if (sessionId && this.d.conversationExists && !this.d.conversationExists(sessionId)) {
      this.d.log(`#${job.id}: conversation ${sessionId} was never saved; starting it`)
      if (job.fork) sessionId = randomUUID()
      sessionArgs = ['--session-id', sessionId]
      isNew = true
    } else if (sessionId && job.fork) {
      const copy = randomUUID()
      sessionArgs = ['--resume', sessionId, '--fork-session', '--session-id', copy]
      sessionId = copy
    } else if (sessionId) {
      let holders = opts.skipConflictCheck ? [] : this.d.sessionHolders(sessionId)
      let tookFrom: string | null = null
      let stuck = false
      if (canTakeOver(job, holders) || this.fromVsCode(holders)) {
        tookFrom = whereLabel(holders[0]!)
        tookEntry = holders[0]!.entrypoint ?? 'claude'
        const left = await this.release(sessionId, holders)
        if (this.ended(job.id)) return
        stuck = left.length > 0
        holders = left
      }
      if (holders.length > 0) {
        const h = holders[0]!
        const busy = h.status === 'busy'
        // Asked once and it didn't let go: don't ask again by itself, wait for you.
        const held = this.d.store.updateJob(job.id, {
          status: 'held',
          holdReason: 'conflict',
          sessionId,
          workDir,
          ...(stuck ? { takeoverAt: null } : {}),
        })
        const state = stuck ? 'stuck' : held.takeoverAt !== null && busy ? 'waiting' : 'open'
        this.d.notify({ type: 'conflict', job: held, holder: `${h.entrypoint ?? 'claude'} pid ${h.pid}`, where: whereLabel(h), busy, state })
        return
      }
      if (tookFrom) {
        this.d.log(`#${job.id}: took conversation ${sessionId} over from ${tookFrom}`)
        this.d.notify({ type: 'took_over', job, where: tookFrom })
      }
      sessionArgs = ['--resume', sessionId]
    } else {
      sessionId = randomUUID()
      sessionArgs = ['--session-id', sessionId]
      isNew = true
      if (job.isolate && !workDir) {
        // Build on the last unmerged task's branch in this repo, so their work stacks instead of conflicting.
        const below = config.stack ? await this.stackBase(job) : null
        // A chain reaction builds all its features on this one branch, so it isn't named after the first.
        const about = !inChain(job) ? (job.name ?? job.prompt) : config.naming.label ? 'chain reaction' : 'new features'
        const how = { naming: config.naming, taken: this.d.store.branchesOpen(job.projectDir) }
        let wt = below ? await this.d.git.worktree(job.projectDir, job.id, about, below.branch!, how) : null
        if (below && wt) {
          this.d.store.updateJob(job.id, { stackedOn: below.id })
          this.d.log(`#${job.id}: builds on #${below.id}'s branch (${below.branch})`)
        }
        wt ??= await this.d.git.worktree(job.projectDir, job.id, about, undefined, how)
        if (wt) {
          workDir = wt.dir
          // Looking for ideas leaves nothing to commit: the chain keeps the branch for what it builds.
          branch = job.source === SCOUT ? null : wt.branch
        } else {
          this.d.log(`#${job.id}: ${job.projectDir} isn't a git repo with a commit; running in place`)
        }
      }
    }
    const cwd = workDir ?? job.projectDir
    if (!isNew && !job.fork) this.d.resuming?.(sessionId)
    if (!existsSync(cwd)) {
      this.d.store.updateJob(job.id, { status: 'failed', finishedAt: now, error: `folder not found: ${cwd}` })
      this.d.notify({ type: 'failed', job: this.d.store.getJob(job.id)!, reason: `folder not found: ${cwd}` })
      return
    }

    const settingsPath = join(this.d.jobsDir, `${job.id}.settings.json`)
    const extraDirs = job.attachments?.length && this.d.uploadsDir ? [this.d.uploadsDir] : []
    this.d.writeFile(settingsPath, JSON.stringify(sessionSettings(job, config, this.d.scripts, extraDirs), null, 2))
    // Plan with one model (and effort), work with another: after the plan, every run is the work's.
    const working = job.planApproved
    const model = working && job.workModel ? job.workModel : job.model
    const effort = working && job.workEffort ? job.workEffort : job.effort
    const argv = claudeArgv({ ...job, model, effort }, {
      claudePath: this.d.claudePath,
      settingsPath,
      sessionArgs,
      // Attachments are named in the first prompt only; a restart says "continue".
      prompt: promptOverride ?? (job.launches === 0 ? withAttachments(job.prompt, job.attachments) : job.prompt),
      // With a label, a chat needs a name for it to be on: Claude Code gives it no other then.
      name: isNew ? ((config.naming.label ? labelled(config.naming.label, job.name ?? oneLine(taskTitle(job), 60)) : job.name) ?? undefined) : undefined,
      remoteControl: config.remoteControl,
    })
    const startHead = job.launches === 0 ? await this.d.git.head(cwd) : job.startHead
    const startTree = job.launches === 0 ? await this.d.git.snapshot(cwd) : job.startTree
    if (this.ended(job.id)) return
    const updated = this.d.store.updateJob(job.id, {
      status: 'running',
      phase: 'launching',
      holdReason: null,
      stalledAt: null,
      stallReason: null,
      sessionId,
      fork: false,
      workDir,
      branch,
      launches: job.launches + 1,
      launchSpec: { cwd, argv },
      ...(tookEntry ? { tookFrom: tookEntry } : {}),
      startedAt: job.startedAt ?? now,
      startHead,
      startTree,
      lastEventAt: now,
    })
    // "Continue the last chat" stays yours: a chain reaction's tasks aren't it.
    if (!inChain(job)) this.d.store.setThread(job.projectDir, sessionId, now, workDir)

    const window = windowName(job.id)
    // Started again: a menu in its old window went with it.
    this.closePrompt(job.id)
    this.runtimes.set(job.id, { window, launchedAt: now, sessionStarted: false, lastActivity: now })
    await this.d.tmux.killWindow(window)
    try {
      await this.d.tmux.spawnWindow(
        window,
        cwd,
        {
          CQ_JOB_ID: String(job.id),
          CQ_PORT: String(this.d.port),
          CQ_HOME: this.d.home,
          // tmux still has the environment it was first started with: a token that's gone since must not win there.
          ...(process.env[TOKEN] ? {} : { [TOKEN]: '' }),
        },
        [...this.d.selfCommand, 'launch', String(job.id)],
      )
    } catch (err) {
      if (this.ended(job.id)) return
      const reason = `couldn't start tmux: ${err instanceof Error ? err.message : err}`
      this.d.store.updateJob(job.id, { status: 'failed', phase: null, finishedAt: now, error: reason })
      this.d.notify({ type: 'failed', job: updated, reason })
      return
    }
    // Killed while its window was opening: close it again.
    if (this.ended(job.id)) {
      await this.d.tmux.killWindow(window)
      return
    }
    // Without the prompt or the session name (which quotes it), so the log stays free of prompts.
    const shown = argv.slice(1, -1).filter((arg, i, all) => arg !== '--name' && all[i - 1] !== '--name')
    this.d.log(`launched #${job.id}: ${shown.join(' ')}`)
    if (job.launches === 0) this.d.notify({ type: 'started', job: updated })
  }

  /** Kills the job's window, waits for its Claude process to let go of the session, and starts it again. */
  private async relaunch(job: Job, prompt?: string): Promise<void> {
    await this.d.tmux.killWindow(windowName(job.id))
    if (job.sessionId) {
      for (let i = 0; i < 20 && this.d.sessionHolders(job.sessionId).length > 0; i++) await Bun.sleep(250)
      for (const h of this.d.sessionHolders(job.sessionId)) {
        if (h.entrypoint === 'cli') this.d.killPid(h.pid)
      }
    }
    await this.launch(this.d.store.getJob(job.id)!, prompt, { skipConflictCheck: true })
  }

  /**
   * Asks the Claude processes holding a conversation to exit (SIGTERM, never SIGKILL) and waits for
   * them to let go. Returns whoever still holds it, including a window that opened it again.
   */
  private async release(sessionId: string, holders: LiveSession[]): Promise<LiveSession[]> {
    const sleep = this.d.sleep ?? Bun.sleep
    for (const h of holders) this.d.killPid(h.pid)
    for (let waited = 0; waited < RELEASE_WAIT_MS && this.d.sessionHolders(sessionId).length > 0; waited += 250) await sleep(250)
    if (this.d.sessionHolders(sessionId).length === 0) await sleep(RELEASE_SETTLE_MS)
    return this.d.sessionHolders(sessionId)
  }

  private hold(job: Job, reason: string, screen?: string, kind: 'held' | 'failed' = 'held', o: { quiet?: boolean } = {}): void {
    if (this.ended(job.id)) return
    const updated = this.d.store.updateJob(job.id, { status: 'held', holdReason: reason, error: kind === 'failed' ? reason : job.error })
    if (!o.quiet) this.d.notify({ type: kind, job: updated, reason, screen })
  }

  /**
   * It hasn't moved for too long: marked stalled, and you're told once, with the last lines its
   * terminal printed (Claude's errors show there). It clears when the task moves again.
   */
  private stall(job: Job, reason: string, screen: string): Job {
    if (job.stalledAt !== null) return job
    const now = this.d.now()
    const updated = this.d.store.updateJob(job.id, { stalledAt: now, stallReason: reason })
    this.d.log(`#${job.id}: stalled: ${reason}`)
    this.d.notify({ type: 'stalled', job: updated, reason, since: now, lines: stallLines(screen) })
    return updated
  }

  /** It moved: not stalled any more. */
  private unstall(job: Job): Job {
    if (job.stalledAt === null) return job
    this.d.log(`#${job.id}: moving again after a stall`)
    return this.d.store.updateJob(job.id, { stalledAt: null, stallReason: null })
  }

  private async typeLine(window: string, text: string): Promise<void> {
    await this.d.tmux.sendText(window, text.replace(/\s*\n\s*/g, ' '))
    await this.d.tmux.sendKeys(window, 'Enter')
  }

  // --- supervision (every tick, for the active job) ------------------------------

  private async supervise(job: Job): Promise<void> {
    if (job.holdReason === 'conflict') {
      // Waiting for another Claude window to let go of the conversation: start as soon as it does,
      // or, once you've asked to take it over, as soon as that window is idle.
      if (job.sessionId) {
        const holders = this.d.sessionHolders(job.sessionId)
        if (holders.length === 0 || canTakeOver(job, holders)) await this.launch(job)
      }
      return
    }
    const now = this.d.now()
    const config = this.d.config()
    const rt = this.runtime(job)
    const pane = await this.d.tmux.pane(rt.window)

    if (!pane || pane.dead) {
      this.closePrompt(job.id)
      if (rt.finishing) return this.finish(job)
      if (job.status === 'held') return
      // The window is gone entirely (the Mac restarted, or tmux was stopped), not Claude exiting
      // in it: start the conversation again once, rather than failing the task.
      if (!pane && job.sessionId && rt.sessionStarted && now - (this.recoveredAt.get(job.id) ?? 0) > 10 * 60_000) {
        this.recoveredAt.set(job.id, now)
        this.d.log(`#${job.id}: its window is gone; starting the conversation again`)
        await this.relaunch(job, 'continue')
        this.d.notify({ type: 'recovered', job: this.d.store.getJob(job.id)! })
        return
      }
      const screen = pane ? tail(await this.d.tmux.capture(rt.window, 80), 12) : undefined
      const reason = pane ? `Claude exited (code ${pane.deadStatus ?? '?'})` : 'its tmux window is gone'
      return this.hold(job, reason, screen, 'failed')
    }
    if (job.status === 'held') {
      // Paused at a screen that needs you: your answer still works, and so does answering it on the machine.
      if (rt.trust?.code && this.d.store.getApproval(rt.trust.code)?.status !== 'expired') {
        const screen = await this.d.tmux.capture(rt.window, 60)
        if (trustDialog(screen).present) return this.handleTrust(job, rt, screen)
      }
      if (this.promptRequest(job.id) || rt.menu?.pick || (!rt.sessionStarted && job.holdReason !== STOPPED)) await this.handlePrompt(job, rt, await this.d.tmux.capture(rt.window, 60))
      return
    }
    if (rt.finishing) return this.continueFinishing(job, rt)

    // Until Claude takes the prompt (it can open, then sit on a screen before it): watched for dialogs and the launch limit.
    if (!rt.sessionStarted || (job.phase === 'launching' && !rt.moved)) {
      const screen = await this.d.tmux.capture(rt.window, 60)
      this.noteResets(screen)
      if (trustDialog(screen).present) return this.handleTrust(job, rt, screen)
      // Trusted (or not) on the machine itself: nothing left to ask.
      if (rt.trust?.code && !rt.trust.approved && this.d.store.getApproval(rt.trust.code)?.status === 'pending') {
        this.d.store.resolveApproval(rt.trust.code, 'expired', null, now)
        rt.trust = undefined
        rt.launchedAt = now
      }
      if (this.ourAddDir(screen)) return this.handleAddDir(job, rt, screen)
      if (themeDialog(screen)) {
        await this.d.tmux.sendKeys(rt.window, 'Enter')
        rt.launchedAt = now
        this.d.log(`#${job.id}: Claude Code asked for a theme; kept the one selected`)
        return
      }
      if (await this.handlePrompt(job, rt, screen)) return
      if (now - rt.launchedAt > config.timeouts.launchSec * 1000) {
        const reason = `Claude didn't start within ${config.timeouts.launchSec}s`
        const stalled = this.stall(job, reason, screen)
        // The stalled notice says it all, with Retry, Kill and View log.
        this.hold(stalled, reason, tail(screen, 15), 'held', { quiet: true })
      }
      return
    }

    if (rt.retry && now >= rt.retry.at) {
      await this.typeLine(rt.window, 'continue')
      rt.retry = undefined
      rt.lastActivity = now
    }

    // Work time, usage-limit waits aside; a task with a time limit stops when it's used up.
    if (job.phase !== 'limited') {
      rt.unsaved = (rt.unsaved ?? 0) + Math.max(0, Math.min(now - (rt.countedAt ?? now), 60_000))
      const worked = job.activeMs + rt.unsaved
      const over = job.maxMinutes !== null && worked >= job.maxMinutes * 60_000
      if (rt.unsaved >= 15_000 || over) {
        job = this.d.store.updateJob(job.id, { activeMs: worked })
        rt.unsaved = 0
      }
      if (over) {
        rt.countedAt = now
        await this.d.tmux.sendKeys(rt.window, 'Escape')
        return this.hold(job, `it worked ${job.maxMinutes} minute${job.maxMinutes === 1 ? '' : 's'}, its time limit`)
      }
    }
    rt.countedAt = now

    if (job.phase === 'limited') return this.handleLimit(job, rt)
    // rt.plan alone: Claude entered plan mode by itself in a non-plan job.
    if ((job.plan && !job.planApproved) || rt.plan) await this.handlePlan(job, rt)

    // Only while it waits: once Claude is at work again, its next answer decides.
    const waiting = rt.background
    if (waiting && this.d.store.getJob(job.id)?.waitingSince && (await this.waitedEnough(job, waiting))) {
      // Claude may have taken another turn while the commands were looked at.
      if (rt.background !== waiting || !this.d.store.getJob(job.id)?.waitingSince) return
      rt.background = undefined
      this.beginFinish(job, rt)
      return
    }

    if (await this.lookForPrompt(job, rt)) return

    if (rt.promptSeenAt && now - rt.promptSeenAt > 20_000) {
      rt.promptSeenAt = undefined
      const elicitation = rt.elicitation
      rt.elicitation = undefined
      const screen = await this.d.tmux.capture(rt.window, 40)
      const waitingOnUs = this.d.store.pendingApprovals(job.id).length > 0 || planDialog(screen).present
      if (!waitingOnUs && (elicitation || /Do you want|❯\s*1\./.test(screen))) {
        return this.hold(job, elicitation ?? `Claude is waiting at a prompt ${BRAND.name} can't answer`, tail(screen, 15))
      }
    }

    const quietFor = now - rt.lastActivity
    // Quiet for a while: you're told (with its terminal's last lines), but it keeps going (a long npm install is quiet too).
    if (
      job.stalledAt === null &&
      job.status === 'running' &&
      quietFor > config.timeouts.stallSec * 1000 &&
      !rt.finishing &&
      !(rt.background && this.d.store.getJob(job.id)?.waitingSince) &&
      this.d.store.pendingApprovals(job.id).length === 0
    ) {
      const last = rt.lastTool ? ` (last step: ${rt.lastTool})` : ''
      job = this.stall(job, `no events for ${duration(quietFor)}${last}`, await this.d.tmux.capture(rt.window, 60))
    }
    // Answered and waiting on its background work is quiet by design: the wait above decides, not this.
    if (quietFor > config.timeouts.stuckSec * 1000 && !(rt.background && this.d.store.getJob(job.id)?.waitingSince) && this.d.store.pendingApprovals(job.id).length === 0) {
      const busy = job.sessionId ? this.d.sessionHolders(job.sessionId).some(h => h.status === 'busy') : false
      if (busy) {
        rt.lastActivity = now // a long tool call; check again later
        return
      }
      const screen = tail(await this.d.tmux.capture(rt.window, 60), 15)
      this.hold(job, `no activity for ${duration(quietFor)}`, screen)
    }
  }

  private async handleTrust(job: Job, rt: Runtime, screen: string): Promise<void> {
    const now = this.d.now()
    const config = this.d.config()
    rt.trust ??= { since: now }
    const trusted = config.trustedDirs.some(d => within(d, job.projectDir))
    if (!trusted && !rt.trust.approved) {
      if (!rt.trust.code) {
        rt.trust.code = this.newCode()
        this.d.store.addApproval(rt.trust.code, job.id, 'trust', { dir: job.projectDir }, now)
        this.d.notify({ type: 'trust', job, code: rt.trust.code })
        return
      }
      const approval = this.d.store.getApproval(rt.trust.code)
      if (approval?.status === 'allowed') {
        rt.trust.approved = true
        if (job.status === 'held') job = this.d.store.updateJob(job.id, { status: 'running', holdReason: null })
        if (!config.trustedDirs.includes(job.projectDir)) {
          config.trustedDirs.push(job.projectDir)
          this.d.saveConfig(config)
        }
      } else if (approval?.status === 'denied') {
        await this.d.tmux.killWindow(rt.window)
        this.d.store.updateJob(job.id, { status: 'cancelled', phase: null, finishedAt: now, holdReason: null })
        this.runtimes.delete(job.id)
        return
      } else {
        // Never trusted for you: the task pauses, and the request stays open for when you're back.
        if (approval && now - rt.trust.since > config.timeouts.approvalSec * 1000 && job.status !== 'held') this.hold(job, UNTRUSTED)
        return
      }
    }
    // "No, exit" has focus: move to "Yes, I trust this folder", confirm it's selected, then Enter.
    if (!trustDialog(screen).yesFocused) {
      await this.d.tmux.sendKeys(rt.window, 'Down')
      return
    }
    await this.d.tmux.sendKeys(rt.window, 'Enter')
    rt.launchedAt = now
    this.d.log(`#${job.id}: accepted Claude's folder trust prompt for ${job.projectDir}`)
  }

  /** Claude asks to add the uploads folder: ours (the task's attachments), so it's accepted for you. */
  private ourAddDir(screen: string): boolean {
    const dir = addDirDialog(screen).dir
    return Boolean(dir && this.d.uploadsDir && samePath(realOf(dir), realOf(this.d.uploadsDir)))
  }

  /**
   * Claude asks before adding a folder to the session ("Adding a new directory"), with "No, exit"
   * selected. Only for the uploads folder: any other is yours to decide, so it's asked like any
   * other menu (handlePrompt).
   */
  private async handleAddDir(job: Job, rt: Runtime, screen: string): Promise<void> {
    const dialog = addDirDialog(screen)
    if (!dialog.yesFocused) {
      await this.d.tmux.sendKeys(rt.window, 'Down')
      return
    }
    await this.d.tmux.sendKeys(rt.window, 'Enter')
    rt.launchedAt = this.d.now()
    this.d.log(`#${job.id}: accepted Claude's add-folder prompt for ${dialog.dir}`)
  }

  // --- menus in Claude's terminal ---------------------------------------------------------------

  /** The open request for the menu in a task's terminal. */
  private promptRequest(jobId: number): Approval | null {
    return this.d.store.pendingApprovals(jobId).find(a => promptOf(a)) ?? null
  }

  /** The menu's window is gone, and with it the question. */
  private closePrompt(jobId: number): void {
    const open = this.promptRequest(jobId)
    if (open) this.d.store.resolveApproval(open.code, 'expired', null, this.d.now())
  }

  /** Once it's working: a task gone quiet, with nothing else asked, may be sitting at a menu. */
  private async lookForPrompt(job: Job, rt: Runtime): Promise<boolean> {
    const now = this.d.now()
    const open = this.promptRequest(job.id) !== null || rt.menu?.pick !== undefined || (rt.menu?.seen ?? 0) > 0
    if (!open) {
      if (rt.plan || this.d.store.pendingApprovals(job.id).length > 0) return false
      if (now - rt.lastActivity < PROMPT_QUIET_MS && !rt.promptSeenAt) return false
      if (now - (rt.menu?.lookedAt ?? 0) < PROMPT_LOOK_MS) return false
    }
    rt.menu = { seen: 0, gone: 0, ...rt.menu, lookedAt: now }
    return this.handlePrompt(job, rt, await this.d.tmux.capture(rt.window, 60))
  }

  /**
   * A menu Claude's terminal waits at, whatever it asks: sent to you as a question with its options
   * as buttons, and your pick pressed with the arrows and Enter. True while there's one (or one is
   * being answered): nothing else is to be done with the screen meanwhile.
   */
  private async handlePrompt(job: Job, rt: Runtime, screen: string): Promise<boolean> {
    const now = this.d.now()
    const menu = (rt.menu ??= { seen: 0, gone: 0 })
    const dialog = planDialog(screen).present ? null : menuDialog(screen)
    const open = this.promptRequest(job.id)

    if (!dialog) {
      menu.key = undefined
      menu.seen = 0
      if (!open && !menu.pick) return false
      // Twice in a row: once can be the screen halfway through being drawn.
      if (++menu.gone < 2) return true
      menu.pick = undefined
      menu.gone = 0
      if (open) {
        this.d.store.resolveApproval(open.code, 'expired', null, now)
        this.d.log(`#${job.id}: its terminal's menu was answered on the machine`)
      }
      this.promptOver(job, rt)
      return true
    }
    menu.gone = 0

    if (menu.pick) {
      const pick = menu.pick
      menu.pick = undefined
      const how = pick.key === dialog.key ? await this.pickOption(rt.window, dialog, pick.label) : 'changed'
      if (how === 'picked') {
        this.d.log(`#${job.id}: picked "${pick.label}" in Claude's terminal ("${dialog.title}")`)
        menu.pressed = { key: dialog.key, at: this.d.now() }
        menu.failed = 0
        menu.seen = 0
        this.promptOver(job, rt)
        return true
      }
      this.d.log(`#${job.id}: didn't pick "${pick.label}": the menu ${how === 'changed' ? 'changed first' : "didn't move"}`)
      menu.failed = (menu.failed ?? 0) + 1
      menu.seen = 0
      if (menu.failed >= 3) {
        this.hold(job, "couldn't press your answer in Claude's terminal: open its screen and press the keys there", tail(screen, 15))
      }
      return true
    }

    // Just pressed: it takes a moment to close.
    if (menu.pressed?.key === dialog.key && now - menu.pressed.at < PROMPT_CLOSE_MS) return true
    if ((menu.failed ?? 0) >= 3) return true

    if (open) {
      const asked = promptOf(open)!
      if (asked.key !== dialog.key) {
        // Another menu in its place: the old question is over. Asked about once it's been seen twice.
        this.d.store.resolveApproval(open.code, 'expired', null, now)
        menu.key = dialog.key
        menu.seen = 1
        return true
      }
      const config = this.d.config()
      if (job.status !== 'running' || now - open.createdAt <= config.timeouts.questionSec * 1000) return true
      if (!asked.fallback) {
        this.hold(job, `Claude's terminal is waiting for your answer: ${asked.title}`, undefined, 'held')
        return true
      }
      this.d.store.resolveApproval(open.code, 'expired', null, now)
      menu.pick = { key: dialog.key, label: asked.fallback }
      this.d.log(`#${job.id}: nobody answered "${asked.title}" in ${duration(config.timeouts.questionSec * 1000)}; picking "${asked.fallback}"`)
      this.d.notify({ type: 'prompt_default', job, title: asked.title, picked: asked.fallback })
      return true
    }

    menu.seen = menu.key === dialog.key ? menu.seen + 1 : 1
    menu.key = dialog.key
    if (menu.seen < 2) return true
    const code = this.newCode()
    const prompt: TerminalPrompt = { title: dialog.title, lines: dialog.body, fallback: dialog.fallback }
    const questions: Question[] = [
      {
        question: [dialog.title, ...dialog.body].join('\n').slice(0, 1200),
        header: 'Claude’s terminal',
        options: dialog.options.map(o => ({ label: o.label, ...(o.description ? { description: o.description } : {}) })),
      },
    ]
    this.d.store.addApproval(code, job.id, 'question', { questions, prompt: { ...prompt, key: dialog.key } }, now)
    this.d.log(`#${job.id}: Claude's terminal asks "${dialog.title}" (${dialog.options.map(o => o.label).join(' / ')}); asking you`)
    this.d.notify({ type: 'question', job, code, questions, minutes: Math.round(this.d.config().timeouts.questionSec / 60), prompt })
    return true
  }

  /** The menu is answered: the task carries on, and its launch and quiet clocks start over. */
  private promptOver(job: Job, rt: Runtime): void {
    const now = this.d.now()
    rt.launchedAt = rt.lastActivity = now
    rt.promptSeenAt = undefined
    rt.elicitation = undefined
    if (this.ended(job.id)) return
    const current = this.unstall(this.d.store.getJob(job.id) ?? job)
    if (current.status === 'held' && current.holdReason !== STOPPED) this.d.store.updateJob(job.id, { status: 'running', holdReason: null })
  }

  /**
   * Moves to an option one arrow at a time, reading the screen after each, and presses Enter only
   * once it's the one highlighted, and still is a moment later.
   */
  private async pickOption(window: string, asked: PromptDialog, label: string): Promise<'picked' | 'changed' | 'stuck'> {
    const sleep = this.d.sleep ?? Bun.sleep
    let was = -1
    let same = 0
    let moved = false
    for (let i = 0; i < 80; i++) {
      const now = menuDialog(await this.d.tmux.capture(window, 60))
      if (!now || now.key !== asked.key) return 'changed'
      const want = now.options.findIndex(o => o.label === label)
      const at = now.options.findIndex(o => o.focused)
      if (want < 0 || at < 0) return 'changed'
      same = at === was ? same + 1 : 0
      was = at
      if (at === want) {
        if (!moved || same > 0) {
          await this.d.tmux.sendKeys(window, 'Enter')
          return 'picked'
        }
      } else if (!moved || same === 0 || same % 6 === 0) {
        // Moved as told (or not at all for a second: the key was lost): the next step.
        await this.d.tmux.sendKeys(window, at < want ? 'Down' : 'Up')
        moved = true
      }
      await sleep(150)
    }
    return 'stuck'
  }

  private async handlePlan(job: Job, rt: Runtime): Promise<void> {
    const now = this.d.now()
    const config = this.d.config()
    const screen = await this.d.tmux.capture(rt.window, 80)
    const dialog = planDialog(screen)

    if (!dialog.present) {
      const p = rt.plan
      if (p?.sentAt && !p.feedbackStage) this.markPlanApproved(job, rt) // we pressed approve and it closed
      else if (p?.feedbackStage === 'typed') rt.plan = undefined // Claude is revising; a new dialog follows
      return
    }

    rt.plan ??= { since: now, attempts: 0 }
    const p = rt.plan
    if (!job.planText) {
      const text = planFromScreen(screen)
      if (text) job = this.d.store.updateJob(job.id, { planText: text })
    }

    // An ask task wants an answer, not a plan: send it back to answering.
    if (job.execMode === 'plan' && !job.plan) return this.sendPlanFeedback(job, rt, dialog.options, ASK_FEEDBACK)

    if (job.review) {
      if (!p.reviewCode) {
        p.reviewCode = this.newCode()
        this.d.store.addApproval(p.reviewCode, job.id, 'review', {}, now)
        this.d.notify({ type: 'plan_review', job, code: p.reviewCode })
        return
      }
      const approval = this.d.store.getApproval(p.reviewCode)
      if (approval?.status === 'pending') {
        if (now - approval.createdAt <= config.timeouts.reviewSec * 1000) return
        // No answer in time: the plan is approved as if review were off, like a question nobody
        // answers. A task that waits on you all night holds up everything queued behind it.
        this.d.store.resolveApproval(p.reviewCode, 'allowed', null, now)
        p.choice = `not reviewed in ${duration(config.timeouts.reviewSec * 1000)}, so approved automatically`
        this.d.log(`#${job.id}: its plan wasn't reviewed in time; approving it`)
      }
      if (approval?.status === 'denied') return this.sendPlanFeedback(job, rt, dialog.options, approval.answer)
    }

    if (p.sentAt && now - p.sentAt < 4000) return
    if (p.attempts >= 3) return this.hold(job, "couldn't approve the plan dialog", tail(screen, 20))
    const choice = choosePlanOption(dialog.options, job.execMode)
    if (!choice) return this.hold(job, "didn't recognize the plan dialog's options", tail(screen, 20))
    if (differentWork(job)) return this.handOver(job, rt, p.choice ?? choice.option.label)
    await this.d.tmux.sendKeys(rt.window, String(choice.option.n))
    p.sentAt = now
    p.attempts++
    // An approval nobody gave keeps saying so.
    p.choice ??= choice.option.label
    p.switchAfter = choice.switchAfter
    this.d.log(`#${job.id}: answered plan dialog with "${choice.option.label}"`)
  }

  /**
   * Plan with one model or effort, work with another: the plan is approved, so rather than
   * answering the dialog, the planner's window closes and the same conversation resumes on the work
   * model and effort, in the task's own mode, told to carry the plan out.
   */
  private async handOver(job: Job, rt: Runtime, choice: string): Promise<void> {
    job = this.d.store.updateJob(job.id, { planApproved: true, phase: 'working', nudges: 0 })
    rt.plan = undefined
    const carrier = workLabel(job)
    this.d.log(`#${job.id}: plan approved; ${carrier} carries it out`)
    await this.relaunch(job, HANDOFF_PROMPT)
    if (this.ended(job.id)) return
    this.d.notify({ type: 'plan_approved', job: this.d.store.getJob(job.id)!, choice: `${choice.replace(/\.$/, '')}; ${carrier} carries it out` })
  }

  private markPlanApproved(job: Job, rt: Runtime): Job {
    const p = rt.plan
    const approved = this.d.store.updateJob(job.id, { planApproved: true, phase: 'working', nudges: 0 })
    if (p?.switchAfter) rt.switchAfter = p.switchAfter
    rt.plan = undefined
    this.d.notify({ type: 'plan_approved', job: approved, choice: p?.choice ?? 'approved' })
    return approved
  }

  private async sendPlanFeedback(job: Job, rt: Runtime, options: MenuOption[], feedback: string | null): Promise<void> {
    const p = rt.plan!
    if (!p.feedbackStage) {
      const option = feedbackOption(options)
      if (!option) return this.hold(job, "the plan dialog has no option for sending changes")
      await this.d.tmux.sendKeys(rt.window, String(option.n))
      p.feedbackStage = 'selected'
      return
    }
    if (p.feedbackStage === 'selected') {
      await this.typeLine(rt.window, feedback || 'Please revise the plan.')
      p.feedbackStage = 'typed'
      p.reviewCode = undefined
    }
  }

  private async handleLimit(job: Job, rt: Runtime): Promise<void> {
    const now = this.d.now()
    const config = this.d.config()
    const limit = (rt.limit ??= { at: this.limits().blockedUntil ?? null, since: now, stage: 0 })
    if (limit.switched) {
      // Moved to another model: Claude Code starts again on it, in the same conversation.
      this.d.log(`#${job.id}: continuing on ${job.planApproved && job.workModel ? job.workModel : job.model}`)
      await this.relaunch(job, 'continue')
      const fresh = this.runtimes.get(job.id)
      if (fresh) fresh.limit = undefined
      this.limitNotified.delete(job.id)
      return
    }
    // Its menu at the limit comes up a moment after the stop, and may name a limit reset you have.
    if (now - limit.since < 60_000 && now - (limit.lookedAt ?? limit.since) >= 4_000) {
      limit.lookedAt = now
      this.noteResets(tail(await this.d.tmux.capture(rt.window, 60), 25))
    }
    const due = (limit.at ?? limit.since + 15 * 60_000) + (limit.early ? EARLY_GRACE_MS : config.timeouts.limitGraceSec * 1000)
    if (!limit.force && now < due) return
    if (limit.stage === 0) {
      // Claude Code's own auto-continue should have fired at the reset. It didn't, so type it.
      // Esc first closes any limit menu; the pause stops the terminal reading Esc+"c" as Alt-c.
      this.d.log(`#${job.id}: ${limit.force ? 'continuing now as you asked' : `the limit ${limit.early ? 'was reset early' : 'has reset'} and Claude Code hasn't continued`}; typing continue`)
      await this.d.tmux.sendKeys(rt.window, 'Escape')
      await Bun.sleep(ESC_SETTLE_MS)
      await this.typeLine(rt.window, 'continue')
      limit.stage = 1
      limit.sentAt = now
      limit.force = false
      this.d.log(`#${job.id}: typed continue after the limit reset`)
      return
    }
    if (limit.stage === 1 && now - (limit.sentAt ?? now) > 60_000) {
      this.d.log(`#${job.id}: typing continue didn't take; restarting the session`)
      await this.relaunch(job, 'continue')
      const fresh = this.runtimes.get(job.id)
      if (fresh) fresh.limit = { ...limit, stage: 2, sentAt: this.d.now() }
      this.d.store.updateJob(job.id, { phase: 'limited' })
      return
    }
    if (limit.stage === 2 && now - (limit.sentAt ?? now) > 120_000) {
      this.d.log(`#${job.id}: the restarted session didn't continue either; holding it for you`)
      this.hold(job, "couldn't continue after the limit reset", tail(await this.d.tmux.capture(rt.window, 60), 15))
    }
  }

  /** The task runs again after a usage limit. `how` = who restarted it, for the notice and the log. */
  private limitCleared(job: Job, rt: Runtime, by?: 'claude'): void {
    const now = this.d.now()
    const how: 'claude' | 'afterhours' | 'you' =
      by ?? (rt.limit && rt.limit.stage > 0 ? 'afterhours' : rt.saidAt && now - rt.saidAt < 60_000 ? 'you' : 'claude')
    this.d.log(`#${job.id}: running again after the usage limit (restarted by ${how === 'claude' ? 'Claude Code' : how === 'afterhours' ? BRAND.name : 'you'})`)
    rt.limit = undefined
    this.limitNotified.delete(job.id)
    this.d.store.updateJob(job.id, { phase: job.plan && !job.planApproved ? 'planning' : 'working' })
    this.saveLimits({ ...this.limits(), blockedUntil: null })
    this.d.notify({ type: 'resumed', job, how })
  }

  /**
   * A task that took its conversation from VS Code opens it there again, so VS Code is up to date.
   * Not a very long one: VS Code loads all of it at once and can hang on it, so you reopen it there
   * when you want it.
   */
  private giveBackToVsCode(job: Job): void {
    if (job.tookFrom !== 'claude-vscode' || !job.sessionId || !this.d.config().reopenInVsCode) return
    let size = 0
    try {
      size = job.transcriptPath ? statSync(job.transcriptPath).size : 0
    } catch {
      // No transcript to measure: open it.
    }
    if (size > REOPEN_MAX_BYTES) {
      this.d.log(`#${job.id}: not opening chat ${job.sessionId} in VS Code again (${Math.round(size / 1_048_576)} MB, too long to open by itself); open it there when you want it`)
      return
    }
    this.d.reopenInVsCode?.(job.sessionId, findSessions(job.sessionId)[0]?.cwd ?? job.workDir ?? job.projectDir)
  }

  /** Whether a task that has answered has waited long enough for the background commands it started. */
  private async waitedEnough(job: Job, bg: Background): Promise<boolean> {
    const now = this.d.now()
    if (bg.outputs && now - (bg.lookedAt ?? 0) >= COMMANDS_LOOK_MS) {
      bg.lookedAt = now
      const state = await (this.d.commands ?? lookAtCommands)(bg.outputs)
      if (!state) bg.last = undefined
      else {
        const servers = state.every(c => c.listening)
        if (!bg.last || worked(bg.last.state, state) || servers !== bg.last.state.every(c => c.listening)) bg.last = { at: now, state }
        if (servers && now - bg.last.at >= COMMANDS_QUIET_MS) {
          this.d.log(`#${job.id}: only servers still running (${(job.waitingFor ?? []).join(', ')}), and they're idle; the job is done`)
          return true
        }
      }
    }
    if (now <= bg.until) return false
    // A build that's still at work isn't stopped halfway; a server would be waited on for nothing.
    const busy = bg.last && !bg.last.state.every(c => c.listening) && bg.last.at > bg.since && now - bg.last.at < COMMANDS_QUIET_MS
    if (busy && !bg.extended) {
      bg.extended = true
      bg.until = bg.since + this.d.config().timeouts.backgroundSec * 1000 * UNBOUNDED_WAIT
      this.d.store.updateJob(job.id, { waitingUntil: bg.until })
      this.d.log(`#${job.id}: background commands still at work after ${duration(now - bg.since)}; waiting longer`)
      return false
    }
    this.d.log(`#${job.id}: background commands still running after ${duration(now - bg.since)}; calling the job done`)
    return true
  }

  /** Claude is at work again (or done waiting): the task isn't waiting on background commands now. */
  private notWaiting(job: Job): void {
    if ((this.d.store.getJob(job.id) ?? job).waitingSince !== null) this.d.store.updateJob(job.id, { waitingSince: null, waitingFor: null, waitingUntil: null })
  }

  /**
   * Finish now: a task whose answer is in but which waits on background commands it started ends as
   * done (its commands stop with it), instead of being killed. Refused while Claude is still working.
   */
  finishNow(id: number, by?: string): { ok: boolean; text: string } {
    const job = this.d.store.getJob(id)
    const rt = this.runtimes.get(id)
    if (!job || job.status !== 'running' || !rt) return { ok: false, text: `#${id} isn't running.` }
    if (rt.finishing) return { ok: true, text: `#${id} is finishing.` }
    if (job.waitingSince === null) return { ok: false, text: `Claude is still working on #${id}: use Stop or Kill.` }
    this.d.log(`#${id}: finished now${by ? ` by ${by}` : ''}, leaving the background commands`)
    rt.background = undefined
    this.beginFinish(job, rt)
    return { ok: true, text: `#${id} is done; its background commands stop with it.` }
  }

  private beginFinish(job: Job, rt: Runtime): void {
    this.notWaiting(job)
    rt.finishing = { since: this.d.now() }
    this.d.store.updateJob(job.id, { phase: 'finishing' })
  }

  private async continueFinishing(job: Job, rt: Runtime): Promise<void> {
    const now = this.d.now()
    const f = rt.finishing!
    if (!f.exitSentAt) {
      // Let the user's own Stop hooks finish first (up to 20s).
      const busy = job.sessionId ? this.d.sessionHolders(job.sessionId).some(h => h.status === 'busy') : false
      if (busy && now - f.since < 20_000) return
      if (now - f.since < 1500) return
      await this.typeLine(rt.window, '/exit')
      f.exitSentAt = now
      return
    }
    if (now - f.exitSentAt > 15_000) {
      await this.d.tmux.killWindow(rt.window)
      await this.finish(job)
    }
  }

  private async finish(job: Job): Promise<void> {
    const now = this.d.now()
    // On its own branch, the work is committed there so the branch can be reviewed and merged.
    if (job.branch && job.workDir) {
      const { naming } = this.d.config()
      const subject = commitSubject(naming, job.id, oneLine(taskTitle(job), 72))
      await this.d.git.commitAll(job.workDir, naming.label ? subject : signed(subject, this.d.attribution?.(job.workDir) ?? ''))
    }
    const diff = await this.d.git.diffStat(job.workDir ?? job.projectDir, job.startHead)
    await this.d.tmux.killWindow(windowName(job.id))
    const ending = await this.endState(job)
    if (this.ended(job.id)) return
    const done = this.d.store.updateJob(job.id, { status: 'done', phase: null, finishedAt: now, summary: diff, ...ending })
    this.runtimes.delete(job.id)
    // Taken from VS Code: open it there again (unless more is queued for it), so VS Code is up to date.
    if (!job.sessionId || !this.d.store.pendingForSession(job.sessionId)) this.giveBackToVsCode(job)
    const queued = this.d.store.queued()
    const waits = this.waits()
    const next = this.paused ? null : (queued.find(j => !waits.has(j.id) && !this.resting(j, now)) ?? null)
    this.d.notify({ type: 'done', job: done, diff, next, queued: queued.length })
    this.scheduleRepeat(done)
  }

  // --- hooks ------------------------------------------------------------------------

  async onHook(event: string, jobId: number, payload: HookPayload): Promise<HookResponse> {
    let job = this.d.store.getJob(jobId)
    if (!job || (job.status !== 'running' && job.status !== 'held')) return {}
    const now = this.d.now()
    const rt = this.runtime(job)
    this.d.store.logEvent(job.id, event, summarizePayload(payload), now)
    job = this.d.store.updateJob(job.id, { lastEventAt: now })
    if (event !== 'Notification' && event !== 'StopFailure' && event !== 'SessionEnd') {
      rt.lastActivity = now
      // Anything past opening (the prompt, a tool, a request) means Claude took the prompt.
      if (event !== 'SessionStart') rt.moved = true
      if (job.stalledAt !== null && event !== 'SessionStart') job = this.unstall(job)
    }

    // A tool call or an end needs an answer from Claude first.
    if (this.d.signIn?.out && (event === 'PostToolUse' || event === 'Stop')) this.d.signIn.works(rt.launchedAt)
    if (ACTIVITY_EVENTS.has(event) && job.phase === 'limited') {
      this.limitCleared(job, rt)
      job = this.d.store.getJob(job.id)!
    }
    // Out of plan mode: either our keypress landed before the next tick noticed, or it was approved by hand.
    if (job.plan && !job.planApproved && rt.sessionStarted && payload.permission_mode && payload.permission_mode !== 'plan' && ACTIVITY_EVENTS.has(event)) {
      if (rt.plan?.sentAt) job = this.markPlanApproved(job, rt)
      else {
        job = this.d.store.updateJob(job.id, { planApproved: true })
        rt.plan = undefined
      }
    }

    switch (event) {
      case 'SessionStart': {
        rt.sessionStarted = true
        const patch: Partial<Job> = {}
        if (payload.transcript_path) patch.transcriptPath = payload.transcript_path
        if (payload.session_id && payload.session_id !== job.sessionId) {
          patch.sessionId = payload.session_id
          if (!inChain(job)) this.d.store.setThread(job.projectDir, payload.session_id, now, job.workDir)
        }
        this.d.store.updateJob(job.id, patch)
        return {}
      }
      case 'UserPromptSubmit': {
        rt.sessionStarted = true
        this.notWaiting(job)
        // Said from a phone just as its turn ended: it goes on with that, and ends after it.
        if (rt.finishing && !rt.finishing.exitSentAt && rt.saidAt && now - rt.saidAt < 2 * 60_000) rt.finishing = undefined
        // An ask task runs in plan mode too, but it's answering, not planning.
        const patch: Partial<Job> = { phase: payload.permission_mode === 'plan' && job.plan ? 'planning' : 'working' }
        if (payload.transcript_path) patch.transcriptPath = payload.transcript_path
        if (job.status === 'held' && job.holdReason !== 'conflict') Object.assign(patch, { status: 'running', holdReason: null })
        if (!rt.finishing) this.d.store.updateJob(job.id, patch)
        return {}
      }
      case 'ToolStart':
        this.notWaiting(job)
        this.toolActivity(job, 'start', payload)
        return {}
      case 'PostToolUse':
        rt.lastTool = `${payload.tool_name ?? 'tool'} ${excerpt(permissionDetail(String(payload.tool_name), payload.tool_input), 80)}`
        if (job.status === 'held' && job.holdReason !== 'conflict') this.d.store.updateJob(job.id, { status: 'running', holdReason: null })
        this.toolActivity(job, 'end', payload)
        return {}
      case 'PermissionRequest':
        return this.onPermissionRequest(job, rt, payload)
      case 'PreToolUse':
        return payload.tool_name === 'AskUserQuestion' ? this.onQuestion(job, rt, payload) : {}
      case 'Stop':
        return this.onStop(job, rt, payload)
      case 'StopFailure':
        return this.onStopFailure(job, rt, payload)
      case 'Notification':
        return this.onNotification(job, rt, payload)
      default:
        return {}
    }
  }

  private toolActivity(job: Job, phase: 'start' | 'end', payload: HookPayload): void {
    if (!this.d.activity || typeof payload.tool_name !== 'string') return
    const cwd = typeof payload.cwd === 'string' ? payload.cwd : (job.launchSpec?.cwd ?? job.projectDir)
    this.d.activity({ job: job.id, at: this.d.now(), phase, tool: toolName(payload.tool_name), detail: toolSummary(payload.tool_name, payload.tool_input, cwd) })
  }

  private async onPermissionRequest(job: Job, rt: Runtime, payload: HookPayload): Promise<HookResponse> {
    const tool = String(payload.tool_name ?? 'a tool')
    if (tool === 'ExitPlanMode') {
      // Claude Code doesn't let hooks approve a plan; handlePlan answers the dialog with keystrokes.
      const plan = payload.tool_input?.plan
      if (typeof plan === 'string') {
        // A revised plan: the one before stays, for comparing (the last five).
        const versions = job.planText && job.planText !== plan ? [...(job.planVersions ?? []), { at: this.d.now(), text: job.planText }].slice(-5) : job.planVersions
        this.d.store.updateJob(job.id, { planText: plan, planVersions: versions })
      }
      rt.plan ??= { since: this.d.now(), attempts: 0 }
      return {}
    }
    // Still planning: a change can't happen yet, and asking about each one (over a bad connection,
    // from a phone) only delays the plan. Claude is told to present it; reading is fine in a mode
    // that wouldn't have asked.
    if (job.plan && !job.planApproved && payload.permission_mode === 'plan') {
      if (isChange(tool)) {
        this.d.log(`#${job.id}: ${tool} while planning; told Claude to present the plan`)
        return permissionDecision({ behavior: 'deny', message: planFirstReason(job.review) })
      }
    }
    // A task in a mode that doesn't ask doesn't ask about reading: Claude Code still does for a file
    // outside the folder it runs in, and each ask went to the phone. Reading changes nothing, so a
    // file in the folders apps may use, its own folder or its attachments is allowed here, and logged.
    if (job.execMode === 'auto' || job.execMode === 'bypassPermissions') {
      if (READ_WEB.has(tool)) {
        this.d.log(`#${job.id}: allowed ${tool} (a read of the web, in ${job.execMode} mode)`)
        return permissionDecision({ behavior: 'allow' })
      }
      if (READ_FILES.has(tool)) {
        const cwd = job.launchSpec?.cwd ?? job.workDir ?? job.projectDir
        const path = realOf(resolve(cwd, readPath(payload.tool_input) ?? '.'))
        const fine = inside(path, cwd) || Boolean(this.d.uploadsDir && inside(path, this.d.uploadsDir)) || (this.d.allowedDir?.(path) ?? false)
        if (fine) {
          this.d.log(`#${job.id}: allowed ${tool} of ${path} (a read, in ${job.execMode} mode, inside your folders)`)
          return permissionDecision({ behavior: 'allow' })
        }
      }
    }
    if (rt.switchAfter) {
      const mode = rt.switchAfter
      rt.switchAfter = undefined
      return permissionDecision({
        behavior: 'allow',
        updatedPermissions: [{ type: 'setMode', mode, destination: 'session' }],
      })
    }
    const config = this.d.config()
    const code = this.newCode()
    const suggestions = usableSuggestions(payload.permission_suggestions, dir => this.d.allowedDir?.(dir) ?? false)
    this.d.store.addApproval(code, job.id, 'permission', { tool, input: payload.tool_input, ...(suggestions.length > 0 ? { suggestions } : {}) }, this.d.now())
    const detail = permissionDetail(tool, payload.tool_input)
    this.d.notify({
      type: 'permission',
      job,
      code,
      tool,
      detail,
      minutes: Math.round(config.timeouts.approvalSec / 60),
      ...(suggestions.length > 0 ? { suggestions: suggestions.map(s => suggestionLabel(s, job.launchSpec?.cwd ?? job.projectDir)) } : {}),
      allowedBefore: this.d.store.countAllowed(tool, detail, permissionDetail),
    })
    const r = await this.wait(code, config.timeouts.approvalSec)
    rt.lastActivity = this.d.now()
    const rule = r.rule !== undefined ? suggestions[r.rule] : undefined
    if (r.status === 'allowed' && rule) {
      this.d.log(`#${job.id}: ${code} allowed with a rule: ${suggestionLabel(rule)}`)
      return permissionDecision({ behavior: 'allow', updatedPermissions: [rule] })
    }
    if (r.status === 'allowed') return permissionDecision({ behavior: 'allow' })
    const message =
      r.status === 'denied'
        ? `The user denied this${r.here ? '' : ' from their phone'}.${r.answer ? ` Their note: ${r.answer}` : ''} Don't retry it; take another approach.`
        : "The user is away and didn't approve this in time. Don't retry it; find another way, or skip this step and say so in your final summary."
    return permissionDecision({ behavior: 'deny', message })
  }

  private async onQuestion(job: Job, rt: Runtime, payload: HookPayload): Promise<HookResponse> {
    const config = this.d.config()
    const questions = (Array.isArray(payload.tool_input?.questions) ? payload.tool_input.questions : []) as Question[]
    const code = this.newCode()
    this.d.store.addApproval(code, job.id, 'question', { questions }, this.d.now())
    this.d.notify({ type: 'question', job, code, questions, minutes: Math.round(config.timeouts.questionSec / 60) })
    const r = await this.wait(code, config.timeouts.questionSec)
    rt.lastActivity = this.d.now()
    const reason =
      r.status === 'answered' && r.answer
        ? `The user ${r.here ? '' : 'is away from the keyboard and '}answered${r.here ? '' : ' from their phone'}: ${expandAnswer(r.answer, questions)}`
        : "The user is away and didn't answer. Proceed with your best judgment, pick sensible defaults, and list your assumptions in your final summary."
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }
  }

  private onStop(job: Job, rt: Runtime, payload: HookPayload): HookResponse {
    if (payload.last_assistant_message) this.d.store.updateJob(job.id, { lastMessage: payload.last_assistant_message })
    if (rt.finishing) return {}
    if (job.status === 'held') {
      // Stopped by you: leave it alone. Held for looking stuck: it evidently wasn't.
      if (job.holdReason === STOPPED || job.holdReason === 'conflict') return {}
      job = this.d.store.updateJob(job.id, { status: 'running', holdReason: null })
    }
    rt.retry = undefined

    // Out of usage partway: it ends like a finished turn, but the task goes on after the reset.
    const toldAt = job.transcriptPath ? wrappedUpAt(job.transcriptPath, taskStart(job)) : null
    if (toldAt !== null && !(rt.wrapUp?.toldAt === toldAt && this.d.now() >= rt.wrapUp.until)) {
      const pick = pickWrapUpReset(this.d.store.kvGet<LimitState>('limits') ?? {}, toldAt, this.d.now())
      rt.wrapUp = { toldAt, until: pick.at ?? this.d.now() + UNKNOWN_RESET_MS }
      rt.background = undefined
      this.notWaiting(job)
      this.d.log(`#${job.id}: Claude stopped partway because the usage limit was reached; the task isn't done`)
      this.waitForReset(job, rt, pick)
      return {}
    }

    if (job.plan && !job.planApproved && payload.permission_mode === 'plan') {
      if (rt.plan) return {}
      const said = payload.last_assistant_message?.trim() ?? ''
      if (job.nudges > 0 && said.toLowerCase().startsWith(NOTHING_TO_PLAN.toLowerCase())) {
        // Asked for a plan, it says there's nothing to plan (the work was done, or it was only a
        // question): the task ends with what it said before, rather than with a plan about nothing.
        const answer = rt.beforeNudge || said.slice(NOTHING_TO_PLAN.length).trim() || said
        job = this.d.store.updateJob(job.id, { lastMessage: answer })
        this.d.log(`#${job.id}: nothing to plan; ending the task with its answer`)
      } else {
        if (job.nudges < 2) {
          if (job.nudges === 0) rt.beforeNudge = said || undefined
          this.d.store.updateJob(job.id, { nudges: job.nudges + 1 })
          return { decision: 'block', reason: NUDGE }
        }
        this.hold(job, 'Claude stopped in plan mode without presenting a plan')
        return {}
      }
    }
    const tasks = this.ownBackground(job, payload.background_tasks ?? [])
    if (tasks.length > 0) {
      // Claude is told when they finish and takes another turn; the next Stop decides.
      const ids = tasks.flatMap(t => (t.id ? [t.id] : []))
      // Only commands, which may run forever; subagents and workflows end.
      const bounded = !tasks.some(t => FINITE_TASKS.has(String(t.type)))
      const before = rt.background
      // One it started since gets the whole wait, too.
      const since = before && !ids.some(id => !before.ids.includes(id)) ? before.since : this.d.now()
      rt.background = {
        since,
        until: since + this.d.config().timeouts.backgroundSec * 1000 * (bounded ? 1 : UNBOUNDED_WAIT),
        ids,
        outputs: bounded && ids.length === tasks.length && job.transcriptPath ? (outputFiles(job.transcriptPath, ids) ?? undefined) : undefined,
      }
      // Said on the phone, so a task that looks done but stays open says why (and can be finished).
      this.d.store.updateJob(job.id, { waitingSince: this.d.now(), waitingFor: tasks.map(backgroundLabel), waitingUntil: rt.background.until })
      return {}
    }
    rt.background = undefined
    this.notWaiting(job)
    this.beginFinish(job, rt)
    return {}
  }

  /**
   * The background work this task is waiting on. A conversation it continues can carry commands and
   * monitors started before it (a dev server, a watch left running): they'd hold it open until the
   * background timeout, so only the ones it started count. Subagents and workflows always finish.
   */
  private ownBackground(job: Job, tasks: NonNullable<HookPayload['background_tasks']>): NonNullable<HookPayload['background_tasks']> {
    const unsure = tasks.filter(t => !FINITE_TASKS.has(String(t.type)) && t.id)
    if (unsure.length === 0 || !job.transcriptPath) return tasks
    const ours = mentionedSince(job.transcriptPath, taskStart(job), unsure.map(t => t.id!))
    const older = unsure.filter(t => !ours.has(t.id!))
    if (older.length === 0) return tasks
    this.d.log(`#${job.id}: not waiting on ${older.length} background command${older.length === 1 ? '' : 's'} started before it`)
    return tasks.filter(t => !older.includes(t))
  }

  /** Stopped by a usage limit: the task waits for the reset, and nothing new starts before it. */
  private waitForReset(job: Job, rt: Runtime, pick: ResetPick): void {
    const now = this.d.now()
    rt.limit = { at: pick.at, window: pick.window, since: now, stage: 0 }
    const due = (pick.at ?? now + UNKNOWN_RESET_MS) + this.d.config().timeouts.limitGraceSec * 1000
    this.d.log(
      `#${job.id}: usage limit (${pick.window ?? 'window unknown'}), resets ${pick.at ? new Date(pick.at).toISOString() : 'at an unknown time'} ` +
        `(from the ${pick.source}); ${BRAND.name} types continue at ${new Date(due).toISOString()} unless Claude Code continues first`,
    )
    this.d.store.updateJob(job.id, { phase: 'limited' })
    this.saveLimits({ ...this.limits(), blockedUntil: pick.at ?? now + UNKNOWN_RESET_MS, blockedAt: now })
    if (!this.limitNotified.has(job.id)) {
      this.limitNotified.add(job.id)
      this.d.notify({ type: 'limit', job, at: pick.at, window: pick.window })
    }
  }

  private onStopFailure(job: Job, rt: Runtime, payload: HookPayload): HookResponse {
    const now = this.d.now()
    const error = String(payload.error ?? 'unknown')
    const text = [payload.error_details, payload.last_assistant_message].filter(Boolean).join(' · ')
    if (error === 'rate_limit') {
      const pick = pickResetTime(this.limits(), text, now)
      // One model's own limit (the account's other models still work): carry on with another model.
      if (pick.window?.startsWith('model:')) {
        const family = pick.window.slice('model:'.length)
        const until = pick.at ?? now + 60 * 60_000
        const l = this.limits()
        this.saveLimits({ ...l, models: { ...(l.models ?? {}), [family]: until } })
        this.d.log(`#${job.id}: ${family} hit its own limit, resets ${pick.at ? new Date(pick.at).toISOString() : 'at an unknown time'} (from the ${pick.source})`)
        if (this.moveOffModel(job, family)) {
          this.d.store.updateJob(job.id, { phase: 'limited' })
          rt.limit = { at: until, window: pick.window, since: now, stage: 0, switched: true }
          return {}
        }
        // Every model is at its limit: it waits for the reset like any usage limit.
      }
      this.waitForReset(job, rt, pick)
      return {}
    }
    if (['overloaded', 'server_error', 'unknown', 'max_output_tokens'].includes(error)) {
      const count = (rt.retry?.count ?? 0) + 1
      if (count > 3) {
        this.hold(job, `Claude keeps stopping with "${error}" errors${text ? `: ${excerpt(text, 200)}` : ''}`)
      } else {
        rt.retry = { at: now + 60_000 * 2 ** (count - 1), count }
      }
      return {}
    }
    if (error === 'authentication_failed' && this.d.signIn) {
      // Every task would end the same way: said once for the machine, not for each of them.
      this.hold(job, SIGNED_OUT, undefined, 'held', { quiet: true })
      this.d.signIn.refused(job.id)
      return {}
    }
    this.hold(job, `Claude stopped with "${error}"${text ? `: ${excerpt(text, 200)}` : ''}`)
    return {}
  }

  /** Someone signed in again: the tasks that waited for it go on in their conversations. Returns those. */
  async signedIn(): Promise<number[]> {
    const waiting = this.d.store.running().filter(waitsForSignIn)
    if (waiting.length > 0) this.d.log(`${waiting.map(j => `#${j.id}`).join(', ')}: going on after the sign-in`)
    for (const job of waiting) await this.relaunch(job, job.transcriptPath ? 'continue' : undefined)
    return waiting.map(j => j.id)
  }

  private onNotification(job: Job, rt: Runtime, payload: HookPayload): HookResponse {
    const now = this.d.now()
    switch (payload.notification_type) {
      case 'quota_auto_resume_fired':
        if (job.phase === 'limited') this.limitCleared(job, rt, 'claude')
        break
      case 'quota_auto_resume_stale':
      case 'quota_auto_resume_disabled':
        // Claude Code won't continue by itself. Act at the reset (or now, if it already passed).
        if (rt.limit && (rt.limit.at === null || now >= rt.limit.at)) rt.limit.force = true
        break
      case 'permission_prompt':
        rt.promptSeenAt = now
        break
      case 'elicitation_dialog':
      case 'elicitation_url_dialog':
        // Its menu, if it is one, comes to you as buttons; otherwise the task pauses with this.
        rt.promptSeenAt = now
        rt.elicitation = `an MCP server is asking for input: ${excerpt(payload.message, 200)}`
        break
    }
    return {}
  }

  onStatusline(jobId: number, payload: { rate_limits?: unknown; context_window?: unknown; cost?: unknown }): string {
    const now = this.d.now()
    if (payload?.rate_limits) {
      const l = this.limits()
      const read = windowsFromStatusline(payload.rate_limits)
      // A session that hasn't asked Claude anything since an early reset still says what was true before it.
      const old = (w: LimitWindow | undefined, was: LimitWindow | undefined) => l.before !== undefined && now - l.before.at < 24 * 3600_000 && sameReading(w, was)
      this.saveLimits({
        ...l,
        fiveHour: old(read.fiveHour, l.before?.fiveHour) ? l.fiveHour : read.fiveHour,
        sevenDay: old(read.sevenDay, l.before?.sevenDay) ? l.sevenDay : read.sevenDay,
        updatedAt: now,
      })
      this.sampleLimits(now)
    }
    let job = this.d.store.getJob(jobId)
    if (job && (job.status === 'running' || job.status === 'held')) {
      const pct = (payload?.context_window as { used_percentage?: unknown } | undefined)?.used_percentage
      const cost = (payload?.cost as { total_cost_usd?: unknown } | undefined)?.total_cost_usd
      const patch: Partial<Job> = {}
      if (typeof pct === 'number' && Number.isFinite(pct) && Math.round(pct) !== (job.contextPct === null ? null : Math.round(job.contextPct))) patch.contextPct = pct
      if (typeof cost === 'number' && Number.isFinite(cost) && cost !== job.costUsd) patch.costUsd = cost
      if (Object.keys(patch).length > 0) job = this.d.store.updateJob(job.id, patch)
    }
    const five = this.limits().fiveHour?.usedPct
    return [`cq #${jobId}`, job ? modeLabel(job) : null, five !== null && five !== undefined ? `5h ${Math.round(five)}%` : null]
      .filter(Boolean)
      .join(' · ')
  }

  /** Keeps the limits over time (a point when they move a percent, or every 10 minutes), for forecasts. */
  private sampleLimits(now: number): void {
    const l = this.limits()
    const five = l.fiveHour?.usedPct ?? null
    const week = l.sevenDay?.usedPct ?? null
    const last = this.d.store.lastLimitSample()
    const moved = !last || Math.abs((five ?? 0) - (last.fiveHour ?? 0)) >= 1 || Math.abs((week ?? 0) - (last.sevenDay ?? 0)) >= 1
    if (moved || now - last.at >= 600_000) this.d.store.addLimitSample(now, five, week)
  }

  // --- approvals ------------------------------------------------------------------

  private newCode(): string {
    for (;;) {
      let code = ''
      for (let i = 0; i < 5; i++) code += CODE_LETTERS[randomInt(CODE_LETTERS.length)]
      if (!this.d.store.getApproval(code)) return code
    }
  }

  private wait(code: string, timeoutSec: number): Promise<Resolution> {
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        this.waiters.delete(code)
        this.d.store.resolveApproval(code, 'expired', null, this.d.now())
        resolve({ status: 'expired', answer: null })
      }, timeoutSec * 1000)
      this.waiters.set(code, r => {
        clearTimeout(timer)
        this.waiters.delete(code)
        resolve(r)
      })
    })
  }

  /**
   * Your reply to a 🔐/❓/📝 message. Returns the text to send back. `rule`: allow with that suggestion
   * applied. `mode`: approve a plan and work on in that mode. `here`: you're at this computer.
   */
  answer(code: string, decision: 'allow' | 'deny' | 'answer', text: string | null, o: { rule?: number; mode?: ExecMode; here?: boolean } = {}): string {
    const approval = this.d.store.getApproval(code.toLowerCase())
    if (!approval) return `No request with code ${code}.`
    if (approval.status !== 'pending') return `${code} was already ${approval.status}.`
    if (decision === 'answer' && approval.kind !== 'question') return `${code} needs y or n, not an answer.`
    if (decision !== 'answer' && approval.kind === 'question') return `${code} is a question: reply a ${code} <answer>.`
    const prompt = promptOf(approval)
    if (prompt) {
      const options = questionsIn(approval)[0]?.options ?? []
      const picked = matchOption(text ?? '', options)
      if (picked === null) return `That isn't one of its options. Pick one: ${options.map((o, i) => `${i + 1}. ${o.label}`).join(' · ')}`
      const job = this.d.store.getJob(approval.jobId)
      if (!job || this.ended(job.id)) return `#${approval.jobId} has ended.`
      const label = options[picked]!.label
      this.d.store.resolveApproval(approval.code, 'answered', label, this.d.now())
      const rt = this.runtime(job)
      rt.menu = { ...rt.menu, seen: 0, gone: 0, failed: 0, pick: { key: prompt.key, label } }
      return `Picking “${label}” in #${approval.jobId}.`
    }
    const status = decision === 'answer' ? 'answered' : decision === 'allow' ? 'allowed' : 'denied'
    if (status === 'allowed' && o.mode && approval.kind === 'review') this.d.store.updateJob(approval.jobId, { execMode: o.mode })
    this.d.store.resolveApproval(approval.code, status, text, this.d.now())
    this.waiters.get(approval.code)?.({ status, answer: text, here: o.here, ...(status === 'allowed' && o.rule !== undefined ? { rule: o.rule } : {}) })
    const verb = { permission: 'request', question: 'question', review: 'plan', trust: 'folder' }[approval.kind]
    if (status === 'answered') return `Sent your answer to #${approval.jobId}.`
    return `${status === 'allowed' ? '✅ Approved' : '❌ Declined'} #${approval.jobId}'s ${verb}.`
  }

  // --- your controls --------------------------------------------------------------

  /** Go: continue a paused task (the one named, else a paused one, else a limited one), or resume the queue. */
  async go(id?: number): Promise<string> {
    const job = this.target(id, j => j.status === 'held') ?? (id === undefined ? this.target(undefined, j => j.phase === 'limited') : null)
    if (id !== undefined && !job) return `#${id} isn't running.`
    if (job?.status === 'held') return this.resumeHeld(job)
    if (job?.phase === 'limited') return this.continueNow()
    if (this.paused) {
      this.setPaused(false)
      return job ? 'Queue resumed.' : 'Queue resumed; starting the next job.'
    }
    if (job) return `#${job.id} is already running.`
    return this.d.store.queued().length > 0 ? 'Starting the next job.' : 'Nothing queued.'
  }

  private async resumeHeld(job: Job): Promise<string> {
    // You chose to let it go on past its time limit: the limit is lifted.
    if (job.maxMinutes !== null && job.holdReason?.endsWith('its time limit')) job = this.d.store.updateJob(job.id, { maxMinutes: null })
    if (waitsForSignIn(job)) {
      // Not typed into its window: Claude there may still hold the login that was turned down.
      await this.relaunch(job, job.transcriptPath ? 'continue' : undefined)
      return this.d.signIn?.out ? `Trying #${job.id} again. Claude looks signed out on this machine: if it still is, #${job.id} pauses until you sign in.` : `Restarted #${job.id}.`
    }
    const rt = this.runtime(job)
    const pane = await this.d.tmux.pane(rt.window)
    const alive = pane !== null && !pane.dead
    const asked = alive ? this.promptRequest(job.id) : null
    if (asked) return `#${job.id} is waiting for your answer: ${promptOf(asked)!.title}. Pick an option (a ${asked.code} <number>), or press keys on its screen.`
    if (job.holdReason === 'conflict') {
      await this.launch({ ...job, status: 'queued' })
      return `Retrying #${job.id}.`
    }
    // A pending plan review: treat "go" as approval.
    const review = this.d.store.pendingApprovals(job.id).find(a => a.kind === 'review')
    if (review) this.d.store.resolveApproval(review.code, 'allowed', null, this.d.now())
    if (alive && rt.sessionStarted) {
      this.d.store.updateJob(job.id, { status: 'running', holdReason: null })
      rt.lastActivity = this.d.now()
      if (rt.plan) {
        rt.plan.attempts = 0
        rt.plan.sentAt = undefined
        if (review) return `Approving #${job.id}'s plan.`
      }
      const busy = job.sessionId ? this.d.sessionHolders(job.sessionId).some(h => h.status === 'busy') : false
      if (!busy && !planDialog(await this.d.tmux.capture(rt.window, 60)).present) {
        await this.typeLine(rt.window, 'continue')
        return `Told #${job.id} to continue.`
      }
      return `Watching #${job.id} again.`
    }
    await this.relaunch(job, job.transcriptPath ? 'continue' : undefined)
    return `Restarted #${job.id}.`
  }

  /**
   * ▶️ Continue now on a usage-limit stop: try right away instead of waiting for the reset
   * (extra usage bought, or a reset time that was wrong). If it's still limited, the wait starts again.
   */
  async continueNow(): Promise<string> {
    const limited = this.d.store.running().filter(j => j.phase === 'limited' && j.status === 'running')
    if (limited.length > 0) {
      for (const job of limited) {
        const rt = this.runtime(job)
        rt.limit ??= { at: this.limits().blockedUntil ?? null, since: this.d.now(), stage: 0 }
        rt.limit.force = true
        if (rt.limit.stage > 0) rt.limit.stage = 0
        this.d.log(`#${job.id}: asked to continue now`)
      }
      return `Trying ${limited.map(j => `#${j.id}`).join(' and ')} again now.`
    }
    const until = this.limits().blockedUntil
    if (until && until > this.d.now()) {
      this.saveLimits({ ...this.limits(), blockedUntil: null })
      return "The queue won't wait for the reset any more; the next task starts now."
    }
    return 'Nothing is waiting for a usage limit.'
  }

  /**
   * Retry: a paused task goes on (as go does); a failed one that has ended runs again, next in the
   * queue, continuing its conversation when it had one.
   */
  async retry(id: number, source = 'remote'): Promise<{ ok: boolean; text: string; job?: Job }> {
    const job = this.d.store.getJob(id)
    if (!job) return { ok: false, text: `No task #${id}.` }
    if (this.d.store.running().some(j => j.id === id)) {
      // Running but stalled: Claude Code starts again in the same conversation, told to continue.
      if (job.status === 'running' && job.stalledAt !== null) {
        this.d.log(`#${id}: restarting after a stall (from ${source})`)
        await this.relaunch(job, 'continue')
        return { ok: true, text: `#${id} starts again and continues.` }
      }
      return { ok: true, text: await this.go(id) }
    }
    if (job.status !== 'failed' && !(job.status === 'cancelled' && job.error)) return { ok: false, text: `#${id} didn't fail, so there's nothing to retry.` }
    const again = this.enqueue({
      projectDir: job.projectDir,
      prompt: job.prompt,
      plan: job.plan,
      review: job.review,
      execMode: job.execMode,
      model: job.model,
      effort: job.effort,
      ...(job.workModel ? { workModel: job.workModel } : {}),
      ...(job.workEffort ? { workEffort: job.workEffort } : {}),
      sessionPolicy: job.sessionId ? 'session' : job.sessionPolicy,
      ...(job.sessionId ? { sessionId: job.sessionId } : {}),
      isolate: job.isolate,
      attachments: job.attachments,
      front: true,
      source,
    })
    this.d.log(`#${id}: retried as #${again.id} (from ${source})`)
    return { ok: true, text: `#${id} runs again as #${again.id}, next.`, job: again }
  }

  async stop(id?: number): Promise<string> {
    const job = this.target(id, j => j.status === 'running')
    if (!job) return id === undefined ? 'Nothing is running.' : `#${id} isn't running.`
    if (job.status === 'running') {
      await this.d.tmux.sendKeys(windowName(job.id), 'Escape')
      this.d.store.updateJob(job.id, { status: 'held', holdReason: STOPPED })
    }
    return `Stopped #${job.id}. Reply go to continue it or skip to drop it.`
  }

  /** Skip: the running task ends now (a kill), and the queue moves on. */
  async skip(by?: string, id?: number): Promise<string> {
    const job = this.target(id)
    if (!job) return id === undefined ? 'Nothing is running.' : `#${id} isn't running.`
    return this.kill(job.id, { by })
  }

  /**
   * Ends a task now, whatever it's doing: running, paused, waiting for a chat that's open
   * elsewhere, at a usage limit, starting or finishing. Claude and everything it started stop,
   * whatever it waited on from you is settled, and the queue moves on unless `pause`. A queued task
   * just comes off the queue.
   */
  async kill(id: number, o: { by?: string; pause?: boolean } = {}): Promise<string> {
    const job = this.d.store.getJob(id)
    if (!job) return `No task #${id}.`
    if (o.pause) this.setPaused(true)
    const paused = o.pause ? ' The queue is paused.' : ''
    if (job.status === 'queued') {
      this.d.store.updateJob(id, { status: 'cancelled', finishedAt: this.d.now(), error: o.by ? `Removed by ${o.by}` : null })
      return `Removed #${id} from the queue.${paused}`
    }
    if (job.status !== 'running' && job.status !== 'held') return `#${id} has already ${job.status === 'done' ? 'finished' : job.status === 'failed' ? 'failed' : 'ended'}.`
    this.killing.add(id)
    try {
      return await this.end(job, o.by, paused)
    } finally {
      this.killing.delete(id)
    }
  }

  /** Whether a killed task is still being taken down: its processes, and the record of where it left the files. */
  goingDown(id: number): boolean {
    return this.killing.has(id)
  }

  private async end(job: Job, by: string | undefined, paused: string): Promise<string> {
    const id = job.id
    // The record first: anything still working on this task (a launch, a supervision pass) sees
    // it ended and leaves it alone.
    this.d.store.updateJob(id, { status: 'cancelled', phase: null, holdReason: null, finishedAt: this.d.now(), error: by ? `Killed by ${by}` : 'Killed' })
    for (const a of this.d.store.pendingApprovals(id)) {
      this.d.store.resolveApproval(a.code, 'expired', null, this.d.now())
      this.waiters.get(a.code)?.({ status: 'expired', answer: null })
    }
    const window = windowName(id)
    const procs = this.d.procs ?? systemProcs
    const pane = await this.d.tmux.pane(window).catch(() => null)
    // Never this engine itself, or init.
    const pids = (pane?.pid ? await procs.tree(pane.pid).catch(() => [pane.pid!]) : []).filter(pid => pid > 1 && pid !== process.pid)
    await this.d.tmux.killWindow(window)
    const forced = await endProcesses(pids, { procs, sleep: this.d.sleep })
    this.d.log(`#${id}: killed${by ? ` by ${by}` : ''} (${pids.length} process${pids.length === 1 ? '' : 'es'}${forced.length ? `, ${forced.length} needed SIGKILL` : ''})`)
    // Where it left the files and what it used, if that comes quickly.
    const ending = job.launches > 0 ? await Promise.race([this.endState(job), (this.d.sleep ?? Bun.sleep)(3000).then(() => ({}))]) : {}
    const killed = this.d.store.updateJob(id, ending)
    this.runtimes.delete(id)
    this.limitNotified.delete(id)
    // Taken from VS Code: it gets its conversation back.
    this.giveBackToVsCode(job)
    this.d.notify({ type: 'killed', job: killed, by: by ?? null })
    this.scheduleRepeat(killed)
    const next = this.paused ? null : this.d.store.queued()[0]
    return `Killed #${id}.${paused || (next ? ` Next up: #${next.id}.` : ' Queue empty.')}`
  }

  /** Where the task left the files, and the tokens its conversation used: kept when it ends. */
  private async endState(job: Job): Promise<Partial<Pick<Job, 'endTree' | 'usage' | 'costUsd'>>> {
    const dir = job.launchSpec?.cwd ?? job.workDir ?? job.projectDir
    const ending: Partial<Pick<Job, 'endTree' | 'usage' | 'costUsd'>> = { endTree: job.startTree ? await this.d.git.snapshot(dir) : null }
    if (job.transcriptPath) {
      try {
        const t = readTranscript(job.transcriptPath)
        const since = taskStart(job)
        ending.usage = usageOf(t, since)
        const cost = costOf(t, since)
        if (cost) ending.costUsd = cost.usd
      } catch {
        // The transcript is gone; the task just has no count.
      }
    }
    return ending
  }

  async remove(id: number, by?: string): Promise<string> {
    const job = this.d.store.getJob(id)
    if (!job) return `No job #${id}.`
    if (job.status === 'queued') {
      this.d.store.updateJob(id, { status: 'cancelled', finishedAt: this.d.now() })
      return `Removed #${id}.`
    }
    if (job.status === 'running' || job.status === 'held') return this.kill(id, { by })
    return `#${id} is already ${job.status}.`
  }

  /** Keeps a queued task in its place without starting it (`on`), or lets it start again. */
  holdQueued(id: number, on: boolean): string {
    const job = this.d.store.getJob(id)
    if (!job || job.status !== 'queued') return `#${id} isn't waiting in the queue.`
    this.d.store.updateJob(id, { onHold: on })
    return on ? `#${id} is on hold: it keeps its place and doesn't start.` : `#${id} can start again.`
  }

  /**
   * Someone is changing a waiting task: it doesn't start until they save or cancel (`on` false),
   * or for EDIT_LOCK_MS, renewed by calling this again. Null when it isn't waiting any more.
   */
  lockForEdit(id: number, on: boolean): Job | null {
    const job = this.d.store.getJob(id)
    if (!job || job.status !== 'queued') return null
    return this.d.store.updateJob(id, { editingUntil: on ? this.d.now() + EDIT_LOCK_MS : null })
  }

  /** The newest finished task in the same repo whose branch is still open, to build on; null if none. */
  private async stackBase(job: Job): Promise<Job | null> {
    const open = this.d.store.openBranches().filter(j => j.id !== job.id)
    if (open.length === 0) return null
    const top = this.d.git.top ? await this.d.git.top(job.projectDir) : null
    for (const j of open) {
      if (samePath(j.projectDir, job.projectDir)) return j
      if (top && this.d.git.top && samePath((await this.d.git.top(j.projectDir)) ?? '', top)) return j
    }
    return null
  }

  /** Puts a task removed in the last ten minutes (that never started) back in its place in the queue. */
  restore(id: number): string {
    const job = this.d.store.getJob(id)
    if (!job) return `No task #${id}.`
    if (job.status === 'queued') return `#${id} is already in the queue.`
    const recent = job.finishedAt !== null && this.d.now() - job.finishedAt <= RESTORE_MS
    if (job.status !== 'cancelled' || job.launches > 0 || !recent) return `#${id} can't go back in the queue: put it in again as a new task.`
    this.d.store.updateJob(id, { status: 'queued', finishedAt: null, error: null })
    return `#${id} is back in the queue.`
  }

  /** Takes every task off the queue (the running one goes on); returns them, so they can be put back. */
  clear(): number[] {
    const now = this.d.now()
    const removed = this.d.store.queued().map(j => j.id)
    for (const id of removed) this.d.store.updateJob(id, { status: 'cancelled', finishedAt: now })
    return removed
  }

  top(id: number): string {
    const job = this.d.store.getJob(id)
    if (!job || job.status !== 'queued') return `#${id} isn't waiting in the queue.`
    this.d.store.moveToFront(id)
    return `#${id} is next.`
  }

  async fork(id?: number): Promise<string> {
    const job = this.target(id, j => j.holdReason === 'conflict')
    if (!job || job.holdReason !== 'conflict') return 'Nothing is waiting on a busy conversation.'
    this.d.store.updateJob(job.id, { fork: true })
    await this.launch({ ...this.d.store.getJob(job.id)!, status: 'queued' })
    return `#${job.id} continues in a copy of the conversation.`
  }

  /** Takes the conversation the current job waits on over from the window that has it open. */
  async takeover(id?: number): Promise<string> {
    const job = this.target(id, j => j.holdReason === 'conflict')
    if (!job || job.holdReason !== 'conflict' || !job.sessionId) return 'Nothing is waiting on a conversation that is open somewhere else.'
    const asked = this.d.store.updateJob(job.id, { takeoverAt: this.d.now() })
    const holders = this.d.sessionHolders(job.sessionId)
    const h = holders[0]
    if (h && !canTakeOver(asked, holders)) {
      if (h.status === 'busy') return `#${job.id} takes the conversation over as soon as ${whereLabel(h)} finishes its turn.`
      return `#${job.id} can't close the conversation in ${whereLabel(h)}; close it there, or reply fork to continue in a copy.`
    }
    await this.launch({ ...asked, status: 'queued' })
    const after = this.d.store.getJob(job.id)!
    if (after.status === 'running') return `#${job.id} took the conversation over${h ? ` from ${whereLabel(h)}` : ''}.`
    return `#${job.id} couldn't take the conversation over: it's still open${h ? ` in ${whereLabel(h)}` : ''}.`
  }

  async say(text: string, id?: number): Promise<string> {
    const job = this.target(id, j => j.status === 'running')
    if (!job) return id === undefined ? 'Nothing is running.' : `#${id} isn't running.`
    const pane = await this.d.tmux.pane(windowName(job.id))
    if (!pane || pane.dead) return `#${job.id} has no live session; reply go to restart it.`
    // At a menu, a message can only be your pick: typed in, its Enter would take whatever is highlighted.
    const asked = this.promptRequest(job.id)
    if (asked) return this.answer(asked.code, 'answer', text)
    await this.typeLine(windowName(job.id), text)
    if (job.status === 'held' && job.holdReason !== 'conflict') this.d.store.updateJob(job.id, { status: 'running', holdReason: null })
    const rt = this.runtime(job)
    rt.lastActivity = rt.saidAt = this.d.now()
    return `Typed into #${job.id}.`
  }

  /**
   * Types a message into the running task's chat if it's in the middle of ordinary work: Claude
   * Code queues it until its current step ends. Not while a dialog is up (Enter would pick an
   * option) or while a plan, a limit or the end of the task is being handled. Returns the job id.
   */
  async typeIfFree(sessionId: string, text: string): Promise<number | null> {
    const job = this.d.store.running().find(j => j.sessionId === sessionId)
    if (!job || job.sessionId !== sessionId || job.status !== 'running' || job.phase !== 'working') return null
    if (this.d.store.pendingApprovals(job.id).length > 0) return null
    const rt = this.runtimes.get(job.id)
    if (!rt?.sessionStarted || rt.plan || rt.finishing || rt.limit) return null
    const screen = await this.d.tmux.capture(rt.window, 40)
    if (planDialog(screen).present || trustDialog(screen).present || menuDialog(screen) || /Do you want|❯\s*1\./.test(screen)) return null
    await this.typeLine(rt.window, text)
    rt.lastActivity = rt.saidAt = this.d.now()
    return job.id
  }

  async keys(keys: string[], id?: number, by?: string): Promise<string> {
    const job = this.target(id, j => j.status === 'running')
    if (!job) return id === undefined ? 'Nothing is running.' : `#${id} isn't running.`
    const window = windowName(job.id)
    const pane = await this.d.tmux.pane(window)
    if (!pane || pane.dead) return `#${job.id} has no live session.`
    const names = keys.map(tmuxKeyName)
    const pressed: string[] = []
    for (const key of names) {
      // Enter on a dialog with "No, exit" selected ends Claude, and the task with it: a slip on
      // a phone keypad shouldn't do that. Esc still cancels, and Kill still ends a task.
      if (key === 'Enter' && exitSelected(await this.d.tmux.capture(window, 40))) {
        this.d.log(`#${job.id}: pressed ${[...pressed, '(not Enter: "No, exit" is selected)'].join(' ')}${by ? ` (from ${by})` : ''}`)
        const done = pressed.length ? `Pressed ${pressed.join(' ')}, but not ` : 'Didn\'t press '
        return `${done}Enter in #${job.id}: "No, exit" is selected, and Enter would end Claude. Press Down to pick the other option first.`
      }
      await this.d.tmux.sendKeys(window, key)
      pressed.push(key)
      if (key === 'Escape') await Bun.sleep(ESC_SETTLE_MS)
    }
    this.d.log(`#${job.id}: pressed ${names.join(' ')}${by ? ` (from ${by})` : ''}`)
    this.runtime(job).saidAt = this.d.now()
    return `Pressed ${names.join(' ')} in #${job.id}.`
  }

  /** The last `lines` of the running job's screen; `escapes` keeps its colours. */
  async screen(lines: number, escapes = false, id?: number): Promise<{ jobId: number; text: string } | null> {
    const job = this.target(id, j => j.status === 'running')
    if (!job) return null
    return { jobId: job.id, text: tail(await this.d.tmux.capture(windowName(job.id), Math.max(lines, 40) + 20, escapes), lines) }
  }

  /** What task `id`'s terminal shows now, its last `lines` lines; null when it has no window. */
  async screenOf(id: number, lines: number): Promise<string | null> {
    const s = await this.screen(lines, false, id)
    return s ? s.text : null
  }

  async peek(lines: number, id?: number): Promise<string> {
    const s = await this.screen(lines, false, id)
    if (!s) return id === undefined ? 'Nothing is running.' : `#${id} isn't running.`
    return s.text ? `#${s.jobId}:\n${s.text}` : `#${s.jobId} has nothing on screen.`
  }
}

const KEY_NAMES: Record<string, string> = {
  esc: 'Escape',
  escape: 'Escape',
  enter: 'Enter',
  return: 'Enter',
  up: 'Up',
  down: 'Down',
  left: 'Left',
  right: 'Right',
  tab: 'Tab',
  'shift-tab': 'BTab',
  btab: 'BTab',
  space: 'Space',
  backspace: 'BSpace',
  'ctrl-c': 'C-c',
  '^c': 'C-c',
}

/** Phone-friendly key words ("esc", "down", "ctrl-c") to tmux key names; anything else is typed as is. */
export function tmuxKeyName(key: string): string {
  return KEY_NAMES[key.toLowerCase()] ?? key
}

function permissionDecision(decision: Record<string, unknown>): HookResponse {
  return { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } }
}

/** Plan text between "Here is Claude's plan:" and the question, for when the hook didn't carry it. */
export function planFromScreen(screen: string): string | null {
  const m = /Here is Claude's plan:\s*\n([\s\S]*?)\n[^\n]*Would you like to proceed\?/.exec(screen)
  if (!m?.[1]) return null
  const text = m[1]
    .split('\n')
    .filter(l => !/^[\s╌─]+$/.test(l))
    .map(l => l.trim())
    .join('\n')
    .trim()
  return text || null
}

/** Turns "1a 2b" style picks into the option labels Claude offered. Free text passes through. */
/**
 * "b" or "1a 1c 2b" (option letters, with question numbers when there are several; a
 * multi-select question takes several) → what you picked, in words. Anything else is your own answer.
 */
export function expandAnswer(answer: string, questions: Question[]): string {
  const picks = answer.trim().split(/[\s,]+/)
  if (!picks.every(p => /^\d*[a-z]$/i.test(p))) return answer.trim()
  const answers: { picks: number[] }[] = []
  for (const pick of picks) {
    const m = /^(\d*)([a-z])$/i.exec(pick)!
    const qi = m[1] ? Number(m[1]) - 1 : 0
    const oi = m[2]!.toLowerCase().charCodeAt(0) - 97
    if (!questions[qi]?.options?.[oi]) return answer.trim()
    answers[qi] ??= { picks: [] }
    if (!answers[qi]!.picks.includes(oi)) answers[qi]!.picks.push(oi)
  }
  return describeAnswers(questions, answers)
}

function summarizePayload(p: HookPayload): Record<string, unknown> {
  return {
    mode: p.permission_mode,
    tool: p.tool_name,
    type: p.notification_type,
    error: p.error,
    tasks: p.background_tasks?.length,
  }
}

/** The last lines a terminal printed, for a stall notice: no blank lines or box rules, each one short. */
export function stallLines(screen: string, max = 12): string[] {
  return screen
    .split('\n')
    .map(l => l.replace(/^[\s│┃]+|[\s│┃]+$/g, ''))
    .filter(l => l && !/^[─━╌═╭╮╰╯┌┐└┘\s]+$/.test(l))
    .slice(-max)
    .map(l => (l.length > 200 ? `${l.slice(0, 199)}…` : l))
}
