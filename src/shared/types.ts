/** How Claude works once it may act. `plan` = ask: it stays read-only and just answers (no plan to approve). */
export type ExecMode = 'auto' | 'acceptEdits' | 'bypassPermissions' | 'plan'
export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'
export type JobStatus = 'queued' | 'running' | 'held' | 'done' | 'failed' | 'cancelled'
export type Phase = 'launching' | 'planning' | 'working' | 'limited' | 'finishing'
export type SessionPolicy = 'continue' | 'new' | 'session'

export interface LaunchSpec {
  cwd: string
  argv: string[]
}

export interface Job {
  id: number
  position: number
  status: JobStatus
  phase: Phase | null
  holdReason: string | null
  projectDir: string
  prompt: string
  /** Start in plan mode; the plan is approved automatically unless `review` is set. */
  plan: boolean
  review: boolean
  execMode: ExecMode
  model: string
  effort: Effort
  sessionPolicy: SessionPolicy
  sessionId: string | null
  fork: boolean
  /**
   * When you asked to take the conversation over from another Claude window (VS Code, a terminal):
   * idle windows that opened it before then are closed so this job can continue it.
   */
  takeoverAt: number | null
  /** The kind of window it took the conversation from (claude-vscode, cli…), to give it back afterwards. */
  tookFrom: string | null
  /** Run on its own git branch in a worktree instead of in your checkout. */
  isolate: boolean
  /** Where Claude actually runs: the worktree (or its matching subfolder), else projectDir. */
  workDir: string | null
  branch: string | null
  launches: number
  launchSpec: LaunchSpec | null
  planText: string | null
  planApproved: boolean
  nudges: number
  startHead: string | null
  lastMessage: string | null
  summary: string | null
  error: string | null
  source: string
  createdAt: number
  startedAt: number | null
  finishedAt: number | null
  lastEventAt: number | null
  transcriptPath: string | null
  /**
   * The folder's files when the task first started and when it ended, as git trees (written to the
   * repo's object store, no ref or index touched), so its diff is exactly its own changes.
   */
  startTree: string | null
  endTree: string | null
  /** From Claude Code's status line: how full the context is (0-100), and the session's cost. */
  contextPct: number | null
  costUsd: number | null
  /** Tokens the conversation used, counted from its transcript when the task ended. */
  usage: Usage | null
  /** Waits in the queue until this time (ms). */
  notBefore: number | null
  /** Waits until that job is done; cancelled if it fails. */
  afterJob: number | null
  /** Queued again every day at this time: minutes after midnight, this machine's time. */
  repeatDaily: number | null
  /** Held when it has worked this long (minutes). */
  maxMinutes: number | null
  /** How long it has worked so far, usage-limit waits aside (ms). */
  activeMs: number
  /** Earlier versions of the plan, oldest first, when Claude revised it. */
  planVersions: { at: number; text: string }[] | null
  /** What became of its own branch: "Merged into main", "Discarded", a pull request's link. */
  branchNote: string | null
  /** Files uploaded for it (paths under the uploads folder); Claude is told to read them. */
  attachments: string[] | null
  /** Tasks queued together to compare. */
  group: string | null
  /** Kept in its place in the queue, but not started until it's released. */
  onHold: boolean
  /** Its own branch started from this earlier task's branch, so their work stacks instead of conflicting. */
  stackedOn: number | null
  /**
   * Claude has answered, but background commands it started still run, so the task stays open
   * (Claude takes another turn when they finish): since when, and what they are. Null otherwise.
   */
  waitingSince: number | null
  waitingFor: string[] | null
  /** When it ends by itself if they're still running then. */
  waitingUntil: number | null
  /**
   * Someone is changing it (the bot's Change card, the app's Edit): it doesn't start before this
   * time, so it never starts with the settings being replaced. Saving or cancelling clears it.
   */
  editingUntil: number | null
  /** It hasn't moved for too long (didn't start, or no events): since when, and why. Cleared when it moves. */
  stalledAt: number | null
  stallReason: string | null
  /**
   * Plan with one model, work with another: `model` plans, and once the plan is approved this
   * model carries it out (the same conversation, resumed). Null: `model` does both.
   */
  workModel: string | null
  /**
   * With a plan: the effort the work runs at, when it isn't `effort` (plan as Opus max, work as
   * Sonnet medium). Null: `effort` for both.
   */
  workEffort: Effort | null
  /** What you called the chat it starts. Null: Claude names it. */
  name: string | null
}

export interface Usage {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

export interface JobSpec {
  projectDir: string
  prompt: string
  plan: boolean
  review: boolean
  execMode: ExecMode
  model: string
  effort: Effort
  sessionPolicy: SessionPolicy
  sessionId?: string
  isolate?: boolean
  /** Take the conversation over from another Claude window that has it open. */
  takeover?: boolean
  front?: boolean
  source: string
  notBefore?: number | null
  afterJob?: number | null
  repeatDaily?: number | null
  maxMinutes?: number | null
  attachments?: string[] | null
  group?: string | null
  /** The model that carries out the approved plan, when it isn't `model`. */
  workModel?: string | null
  /** The effort that carries out the approved plan, when it isn't `effort`. */
  workEffort?: Effort | null
  /** What to call the chat, if it starts one. */
  name?: string | null
  /**
   * Where it runs, its branch and the task it builds on, when that's settled before it starts: a
   * chain reaction builds feature after feature in one worktree.
   */
  workDir?: string | null
  branch?: string | null
  stackedOn?: number | null
}

/** `source` of the tasks a chain reaction queues: the ones that build its features, and the ones that look for ideas. */
export const CHAIN = 'chain'
export const SCOUT = 'scout'

/** Whether a chain reaction queued this task: then the chain speaks for it. */
export const inChain = (job: Pick<Job, 'source'>): boolean => job.source === CHAIN || job.source === SCOUT

export type ApprovalKind = 'permission' | 'question' | 'review' | 'trust'
export type ApprovalStatus = 'pending' | 'allowed' | 'denied' | 'answered' | 'expired'

export interface Approval {
  code: string
  jobId: number
  kind: ApprovalKind
  payload: unknown
  status: ApprovalStatus
  answer: string | null
  createdAt: number
  resolvedAt: number | null
}

/** Plan-limit windows reported by Claude Code's status line (times in ms). */
export interface LimitWindow {
  usedPct: number | null
  resetsAt: number | null
}

/** A limit reset the account can still use (claude.ai → Settings → Usage), as Claude Code's own screen named it. */
export interface HeldReset {
  /** "weekly", "5-hour", or a model's name ("Fable"); "" when it doesn't say. */
  kind: string
  left: number
  /** Until when: as it's written ("Jan 5"), and as a time where that can be read. */
  until: string | null
  untilAt: number | null
}

export interface LimitState {
  fiveHour?: LimitWindow
  sevenDay?: LimitWindow
  updatedAt?: number
  /** Set while a job is stopped by a usage limit: no new job starts before this time. */
  blockedUntil?: number | null
  /** When the stop behind `blockedUntil` was. */
  blockedAt?: number
  /** When a limit something waited for was free again before its time. */
  freedAt?: number
  /** What was read of a limit until it was reset early (at `at`): a session that's idle goes on saying it. */
  before?: { at: number; fiveHour?: LimitWindow; sevenDay?: LimitWindow }
  /** Limit resets the account can still use, the last time Claude Code named them. */
  resets?: HeldReset[]
  /** Models at their own limit (lower-case family → when it resets): other models carry on meanwhile. */
  models?: Record<string, number>
}
