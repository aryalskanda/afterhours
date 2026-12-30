// The messages inside an encrypted session. Apps send requests; machines answer with results and
// push events. Both sides validate everything they receive.

import { z } from 'zod'
import { MAX_LABEL, MAX_PATTERN } from './naming'

export const PROTOCOL = 1

const PeerId = z.string().regex(/^[A-Za-z0-9_-]{43}$/)
const RequestId = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/)
const Text = (max: number) => z.string().max(max)
/** The longest a chain reaction's words get: a few pages, dictated ones too. */
export const MAX_WORDS = 20_000

export const Role = z.enum(['owner', 'operator', 'viewer'])
export type Role = z.infer<typeof Role>

export const ExecMode = z.enum(['auto', 'acceptEdits', 'bypassPermissions', 'plan'])
export type ExecMode = z.infer<typeof ExecMode>
export const Effort = z.enum(['low', 'medium', 'high', 'xhigh', 'max'])
export type Effort = z.infer<typeof Effort>

export const MachineInfo = z.object({
  id: PeerId,
  name: Text(80),
  os: Text(40),
  arch: Text(20),
  version: Text(40),
  protocol: z.number().int(),
})
export type MachineInfo = z.infer<typeof MachineInfo>

export const DeviceInfo = z.object({
  id: PeerId,
  name: Text(80),
  platform: Text(40),
  role: Role,
  addedAt: z.number(),
  lastSeen: z.number().nullable(),
})
export type DeviceInfo = z.infer<typeof DeviceInfo>

// --- handshake payloads ---------------------------------------------------------------------

/** App → machine, inside the first handshake message. */
export const Hello = z.object({
  v: z.literal(PROTOCOL),
  /** The app and its version, e.g. "afterhours-app/0.1.0". */
  app: Text(100),
  /** What people call this device, e.g. "Skanda's iPhone". */
  name: z.string().min(1).max(80),
  platform: Text(40),
})
export type Hello = z.infer<typeof Hello>

/** Machine → app, inside the second handshake message. */
export const Welcome = z.object({
  v: z.literal(PROTOCOL),
  ok: z.boolean(),
  /** Why the machine refused: `not-paired` (removed, or never paired), `expired`, `used`… */
  error: Text(200).optional(),
  machine: MachineInfo.optional(),
  role: Role.optional(),
})
export type Welcome = z.infer<typeof Welcome>

// --- what a machine reports -----------------------------------------------------------------

/** Tokens a conversation used: what Claude read (new, from cache, written to cache) and wrote. */
export const Usage = z.object({ input: z.number(), output: z.number(), cacheRead: z.number(), cacheWrite: z.number() })
export type Usage = z.infer<typeof Usage>

export const JobInfo = z.object({
  id: z.number().int(),
  status: z.enum(['queued', 'running', 'held', 'done', 'failed', 'cancelled']),
  phase: z.enum(['launching', 'planning', 'working', 'limited', 'finishing']).nullable(),
  holdReason: z.string().nullable(),
  folder: z.string(),
  workDir: z.string().nullable(),
  prompt: z.string(),
  plan: z.boolean(),
  review: z.boolean(),
  mode: ExecMode,
  model: z.string(),
  effort: Effort,
  session: z.string().nullable(),
  branch: z.string().nullable(),
  isolate: z.boolean(),
  summary: z.string().nullable(),
  error: z.string().nullable(),
  source: z.string(),
  position: z.number(),
  createdAt: z.number(),
  startedAt: z.number().nullable(),
  finishedAt: z.number().nullable(),
  /** How full the conversation's context is (0-100), from Claude Code's status line. */
  contextPct: z.number().nullable().optional(),
  /** What Claude Code reported the session cost, when it reports one. */
  costUsd: z.number().nullable().optional(),
  /** Tokens the task's conversation used, counted from its transcript when it finished. */
  usage: Usage.nullable().optional(),
  /** Waits in the queue until then. */
  notBefore: z.number().nullable().optional(),
  /** Waits until that task has finished well. */
  afterJob: z.number().int().nullable().optional(),
  /**
   * Queued, and the task it waits for: the one it was told to follow, else the last one before it
   * in its project. Null when it starts as soon as it may. Missing from older machines.
   */
  waitsFor: z.number().int().nullable().optional(),
  /** Queued again each day at this time (minutes after midnight, the machine's time). */
  repeatDaily: z.number().int().nullable().optional(),
  /** Stopped when it has worked this long. */
  maxMinutes: z.number().int().nullable().optional(),
  /** How long it has worked, waits for a usage limit aside. */
  activeMs: z.number().nullable().optional(),
  /** What became of its own branch: merged, discarded, a pull request's link. */
  branchNote: z.string().nullable().optional(),
  /** The names of files attached to it. */
  attachments: z.array(z.string()).nullable().optional(),
  /** Tasks queued together to compare. */
  group: z.string().nullable().optional(),
  /** Kept in its place in the queue, but not started until it's released. */
  onHold: z.boolean().optional(),
  /**
   * Running, and Claude has answered, but background commands it started still run, so it stays
   * open (Claude takes another turn when they finish): since when, what they are, and when it ends
   * by itself at the latest.
   */
  waiting: z.object({ since: z.number(), commands: z.array(z.string()), endsAt: z.number().nullable() }).nullable().optional(),
  /** Someone is changing it right now: it doesn't start until they save or cancel. */
  editing: z.boolean().optional(),
  /** It hasn't moved for too long: it didn't start, or no events came (since when, and why). Null once it moves. */
  stalled: z.object({ since: z.number(), reason: z.string() }).nullable().optional(),
  /** Its own branch started from this earlier task's branch: merging it brings that work in too. */
  stackedOn: z.number().nullable().optional(),
  /** Plan with `model`, work with this one: it carries out the approved plan. Null: `model` does both. */
  workModel: z.string().nullable().optional(),
  /** Plan with `effort`, work with this one: it carries out the approved plan. Null: `effort` for both. */
  workEffort: Effort.nullable().optional(),
  /** What the chat it starts will be called; null when Claude names it (or it goes on with a chat). */
  name: z.string().nullable().optional(),
  /** What its chat is called now; before it starts one, the name that will have. Missing: it has none yet. */
  chatTitle: z.string().optional(),
})
export type JobInfo = z.infer<typeof JobInfo>

export const ChatInfo = z.object({
  session: z.string(),
  folder: z.string().nullable(),
  title: z.string(),
  lastPrompt: z.string().nullable(),
  lastReply: z.string().nullable(),
  updatedAt: z.number(),
  model: z.string().nullable(),
  mode: z.string().nullable(),
  /** "VS Code", "a terminal"…: another Claude window has it open. */
  where: z.string().nullable(),
  busy: z.boolean(),
  running: z.boolean(),
  limited: z.boolean(),
  /** On a task's own branch, `folder` is a copy inside this project: a task that goes on with it is the project's. */
  project: z.string().optional(),
})
export type ChatInfo = z.infer<typeof ChatInfo>

/**
 * The answer to a `chats` request. `last`, for a folder: the chat a task there goes on with unless
 * it's told otherwise (feature `chat.name`). `lastJob`: a task still waiting there starts a new one
 * first, so it goes on with that. Both null: it starts a new one.
 */
export const ChatList = z.object({
  chats: z.array(ChatInfo),
  more: z.boolean(),
  last: ChatInfo.nullable().optional(),
  lastJob: z.object({ id: z.number().int(), name: z.string().nullable() }).nullable().optional(),
})
export type ChatList = z.infer<typeof ChatList>

/** A folder and what happened in it lately: tasks (the last 30 days) and recent conversations. */
export const ProjectInfo = z.object({
  path: z.string(),
  name: z.string(),
  /** When a task or a conversation there last moved. */
  lastAt: z.number(),
  tasks: z.number().int(),
  chats: z.number().int(),
})
export type ProjectInfo = z.infer<typeof ProjectInfo>

/** The answer to a `projects` request. */
export const ProjectList = z.object({ projects: z.array(ProjectInfo) })
export type ProjectList = z.infer<typeof ProjectList>

/** A folder in a `folders` answer. */
export const FolderHit = z.object({
  path: z.string(),
  name: z.string(),
  isRepo: z.boolean().optional(),
  /** What it is besides a git repo: node, python, rust, go, swift or claude. */
  kind: z.string().nullable().optional(),
  /** Browsing: it has folders of its own inside. */
  hasChildren: z.boolean().optional(),
  /** Searching: where it is, from its project folder ("nacho/automate"). */
  rel: z.string().optional(),
  /** With nothing typed: `recent` (used lately) or `root` (a project folder). */
  group: z.enum(['recent', 'root']).optional(),
})
export type FolderHit = z.infer<typeof FolderHit>

/** The answer to `folders.roots` and `folders.roots.set`. */
export const FolderRoots = z.object({
  roots: z.array(z.object({ path: z.string(), name: z.string(), folders: z.number().int() })),
  /** When the folder map was last checked (ms). */
  scannedAt: z.number().nullable(),
  /** Folders that look like places for projects (several git repos inside), not yet added. */
  suggestions: z.array(z.object({ path: z.string(), name: z.string(), repos: z.number().int() })),
  home: z.string(),
  /** With `browse`: that folder's subfolders. */
  browse: z.array(FolderHit).optional(),
  /**
   * With `browse`: the folder looked at, how to show it, the folder above (null at the very top; on
   * Windows `:pc` is "This PC", the level that lists the drives), and whether it can be chosen
   * (a whole disk can't). Missing from machines that only browse inside the home folder.
   */
  browseInfo: z.object({ path: z.string(), label: z.string(), parent: z.string().nullable(), canChoose: z.boolean() }).optional(),
})
export type FolderRoots = z.infer<typeof FolderRoots>

const Question = z.object({
  question: z.string(),
  header: z.string().optional(),
  options: z.array(z.object({ label: z.string(), description: z.string().optional() })).optional(),
  multiSelect: z.boolean().optional(),
})

/** A menu in Claude's terminal (not a question Claude asks): the request's one question has its options. */
const TerminalPrompt = z.object({
  title: z.string(),
  /** What the menu says above its options; empty where the machine keeps its screen to itself. */
  lines: z.array(z.string()),
  /** What's picked if nobody answers in time; null: the task pauses until someone does. */
  fallback: z.string().nullable(),
})
export type TerminalPrompt = z.infer<typeof TerminalPrompt>

const LimitWindow = z.object({ usedPct: z.number().nullable(), resetsAt: z.number().nullable() })

/** A limit reset the account can still use, on claude.ai or in the Claude app (Settings → Usage). */
export const HeldReset = z.object({
  /** "weekly", "5-hour" or a model's name; "" when Claude Code doesn't say. */
  kind: z.string(),
  left: z.number().int(),
  /** Until when: as Claude Code writes it ("Jan 5"), and as a time where that can be read. */
  until: z.string().nullable(),
  untilAt: z.number().nullable(),
})
export type HeldReset = z.infer<typeof HeldReset>

export const LimitsInfo = z.object({
  fiveHour: LimitWindow.optional(),
  sevenDay: LimitWindow.optional(),
  /** No new task starts before this time (a usage limit stopped one). */
  blockedUntil: z.number().nullable().optional(),
  updatedAt: z.number().optional(),
  /** Models at their own limit (family, as in "fable" → when it resets); tasks use another model meanwhile. */
  models: z.record(z.string(), z.number()).optional(),
  /** Limit resets nobody has used yet, where Claude Code has named any. */
  resets: z.array(HeldReset).optional(),
})
export type LimitsInfo = z.infer<typeof LimitsInfo>

export const ApprovalInfo = z.object({
  code: z.string(),
  job: z.number().int(),
  kind: z.enum(['permission', 'question', 'review', 'trust']),
  payload: z.unknown(),
  createdAt: z.number(),
  /** When it's settled for you if nobody answers (denied, or Claude decides itself). */
  expiresAt: z.number().optional(),
  /** Permissions: the tool and what it wants to do, in words. */
  tool: z.string().optional(),
  detail: z.string().optional(),
  /** Questions: all of them, with their options. */
  questions: z.array(Question).optional(),
  /** Questions: it's a menu in Claude's terminal. */
  prompt: TerminalPrompt.optional(),
  /** Plan reviews: the plan. */
  plan: z.string().nullable().optional(),
  /** Plan reviews: the version Claude showed before this one, when it revised it. */
  previousPlan: z.string().nullable().optional(),
  /** Folder trust: the folder. */
  folder: z.string().optional(),
  /** Permissions: Claude Code's own ways to stop asking ("Always allow npm test in this project"). */
  suggestions: z.array(z.object({ label: z.string() })).optional(),
  /** Permissions: how many times this same request was allowed before. */
  allowedBefore: z.number().int().optional(),
  /** Permissions, for the page on the machine itself: what to look at twice. Apps work it out themselves (`permissionRisk`). */
  risk: z.object({ level: z.enum(['high', 'medium', 'low']), summary: z.string().nullable(), reasons: z.array(z.string()) }).optional(),
})
export type ApprovalInfo = z.infer<typeof ApprovalInfo>

export const PolicyInfo = z.object({
  allowedRoots: z.array(z.string()),
  allowBypass: z.boolean(),
  allowScreens: z.boolean(),
  allowTyping: z.boolean(),
  /** Owners may quit apps and sleep the Mac (missing from machines before it). */
  allowMac: z.boolean().optional(),
  /**
   * Owners only: the switches other devices go by. An owner's own flags above are always on, as
   * the owner's chat is; these are what an owner changes (`settings.remote`).
   */
  other: z.object({ allowBypass: z.boolean(), allowScreens: z.boolean(), allowTyping: z.boolean(), allowMac: z.boolean() }).optional(),
})
export type PolicyInfo = z.infer<typeof PolicyInfo>

/** One task in the daily digest: `detail` is why it failed or what it waits on. */
export const DigestTask = z.object({
  job: z.number().int(),
  folder: z.string(),
  prompt: z.string(),
  detail: z.string().nullable(),
  /** Waiting on a request you answer (its code), not just paused. */
  code: z.string().optional(),
})
export type DigestTask = z.infer<typeof DigestTask>

/** An open pull request one of the tasks opened. */
export const DigestPr = z.object({ url: z.string(), repo: z.string(), number: z.number().int(), title: z.string(), draft: z.boolean() })
export type DigestPr = z.infer<typeof DigestPr>

const LimitLeft = z.object({ left: z.number().nullable(), resetsAt: z.number().nullable() }).nullable()

/**
 * The daily "Today" digest: what finished and failed since `since`, what waits on you, open pull
 * requests and the usage left. Lists hold the first few; `counts` are the totals.
 */
export const Digest = z.object({
  at: z.number(),
  since: z.number(),
  counts: z.object({ done: z.number().int(), failed: z.number().int(), waiting: z.number().int(), prs: z.number().int() }),
  failed: z.array(DigestTask),
  waiting: z.array(DigestTask),
  prs: z.array(DigestPr),
  done: z.array(DigestTask),
  /** `resets`: limit resets nobody has used, where Claude Code has named any. */
  limits: z.object({ fiveHour: LimitLeft, sevenDay: LimitLeft, resets: z.array(HeldReset).optional() }),
  /** Why open pull requests couldn't be listed (no gh, say); null when they were. */
  prsNote: z.string().nullable(),
})
export type Digest = z.infer<typeof Digest>

/** One step of a playbook: its own folder, prompt, model and effort. */
export const PlaybookStep = z.object({
  folder: z.string().max(4096),
  prompt: z.string().min(1).max(20_000),
  plan: z.boolean(),
  review: z.boolean(),
  mode: ExecMode,
  model: z.string().max(80),
  effort: Effort,
  workModel: z.string().max(80).nullable().optional(),
  workEffort: Effort.nullable().optional(),
  isolate: z.boolean().optional(),
  /** A new conversation instead of continuing the folder's last one. */
  fresh: z.boolean().optional(),
})
export type PlaybookStep = z.infer<typeof PlaybookStep>

/** Prompts saved under a name and queued together, each after the one before has finished well. */
export const Playbook = z.object({ id: z.string(), name: z.string(), steps: z.array(PlaybookStep), updatedAt: z.number() })
export type Playbook = z.infer<typeof Playbook>

/** What a chain reaction looks for. */
export const ChainFocus = z.enum(['any', 'ui', 'features', 'bugs', 'speed'])
export type ChainFocus = z.infer<typeof ChainFocus>

/** `controlled`: one list, then it's over. `uncontrolled`: new lists again and again, until it's stopped. */
export const ChainKind = z.enum(['controlled', 'uncontrolled'])
export type ChainKind = z.infer<typeof ChainKind>

/** One feature a chain reaction came up with, and what became of it. */
export const ChainIdea = z.object({
  round: z.number().int(),
  /** Its number in its round's list, from 1. */
  n: z.number().int(),
  title: z.string(),
  why: z.string(),
  what: z.string(),
  /** `idea`: nobody has decided yet. `picked`: built when its turn comes. `skipped`: left out. */
  state: z.enum(['idea', 'picked', 'building', 'done', 'failed', 'skipped']),
  /** The task that builds (or built) it. */
  job: z.number().int().nullable(),
  /** What it changed, or why it failed or was left out. */
  note: z.string().nullable(),
})
export type ChainIdea = z.infer<typeof ChainIdea>

/** What a chain reaction asks: which ideas to build (`pick`), or whether the next one (`n`) goes ahead (`next`). */
export const ChainAsk = z.object({
  kind: z.enum(['pick', 'next']),
  n: z.number().int().nullable(),
  /** When it goes ahead without an answer; null while the queue is paused, which stops the clock… */
  until: z.number().nullable(),
  /** …with this much left (ms). */
  left: z.number().nullable(),
})
export type ChainAsk = z.infer<typeof ChainAsk>

/** A chain reaction: Claude finds features to add, you pick (or it goes ahead), and they're built one after another on one branch. */
export const ChainInfo = z.object({
  id: z.number().int(),
  kind: ChainKind,
  folder: z.string(),
  focus: ChainFocus,
  /** What to look for, in the user's own words; empty for none. The live state has its beginning, `chains` all of it. */
  direction: z.string(),
  /**
   * What the user has said since it started, for what comes next, the newest last. `used`: a list of
   * ideas has taken it in. Missing from older machines.
   */
  notes: z.array(z.object({ text: z.string(), at: z.number(), used: z.boolean() })).optional(),
  /** The names of the files it goes by, if it was given any. */
  attachments: z.array(z.string()).optional(),
  stage: z.enum(['finding', 'asking', 'building', 'ended']),
  /** It stops once the feature being built is done. */
  stopping: z.boolean(),
  round: z.number().int(),
  /** The task at work for it now: looking for ideas, or building one. */
  job: z.number().int().nullable(),
  /** The task that looked for this round's ideas. */
  scout: z.number().int().nullable(),
  /** This round's list. */
  ideas: z.array(ChainIdea),
  /** Earlier rounds' (the newest last), where the whole chain is asked for (`chains`). */
  earlier: z.array(ChainIdea).optional(),
  ask: ChainAsk.nullable(),
  built: z.number().int(),
  failed: z.number().int(),
  skipped: z.number().int(),
  startedAt: z.number(),
  endedAt: z.number().nullable(),
  /** Why it ended, in a sentence. */
  ending: z.string().nullable(),
  branch: z.string().nullable(),
  /** The finished task that stands for the work not merged yet: `branch` merges it or opens a pull request with it. */
  settle: z.number().int().nullable(),
  /** How many finished features that is. */
  open: z.number().int(),
  /** What became of the last of its work: "Merged … into main", or the pull request's link. */
  outcome: z.string().nullable(),
})
export type ChainInfo = z.infer<typeof ChainInfo>

/** Null: the machine's defaults for tasks. */
const ChainModel = z.object({ model: z.string().max(80).nullable(), effort: Effort.nullable() })

/** What a machine has its tasks' chats, branches, commits and pull requests called (naming.ts), and what that looks like. */
export const NamingInfo = z.object({
  label: z.string().nullable(),
  branches: z.string().nullable(),
  /** One task's chat, branch and commit with these. */
  example: z.object({ chat: z.string(), branch: z.string(), commit: z.string() }),
})
export type NamingInfo = z.infer<typeof NamingInfo>

/** One set of settings for every chain reaction on the machine. */
export const ChainSettings = z.object({
  /** Minutes it waits for an answer before it goes ahead; 0: it doesn't ask. */
  wait: z.number().int().min(0).max(24 * 60),
  /** Each feature plans first (approved by itself), or goes straight to work. */
  build: z.enum(['plan', 'auto']),
  /** Looking for ideas only reads the project, or may also run it and try it out. */
  scout: z.enum(['plan', 'auto']),
  ideas: ChainModel,
  features: ChainModel,
  /** At most this many ideas a round; 0: as many as it finds worth it. */
  count: z.number().int().min(0).max(12),
  /** An uncontrolled one ends once only this much of the weekly limit is left, in percent; 0: it goes on. Missing from older machines. */
  keepWeekly: z.number().int().min(0).max(95).optional(),
})
export type ChainSettings = z.infer<typeof ChainSettings>

/** The answer to `log`: `screen` is null where screens aren't allowed. */
export const TaskLog = z.object({ job: z.number().int(), lines: z.array(z.string()), screen: z.array(z.string()).nullable() })
export type TaskLog = z.infer<typeof TaskLog>

/** Mirrors the daemon's notices (src/daemon/notify.ts), with jobs and chats as plain data. */
export const Notice = z.discriminatedUnion('type', [
  z.object({ type: z.literal('started'), job: JobInfo }),
  z.object({ type: z.literal('plan_approved'), job: JobInfo, choice: z.string() }),
  z.object({ type: z.literal('plan_review'), job: JobInfo, code: z.string(), plan: z.string().nullable(), previousPlan: z.string().nullable().optional() }),
  z.object({
    type: z.literal('permission'),
    job: JobInfo,
    code: z.string(),
    tool: z.string(),
    detail: z.string(),
    minutes: z.number(),
    suggestions: z.array(z.string()).optional(),
    allowedBefore: z.number().int().optional(),
  }),
  z.object({ type: z.literal('question'), job: JobInfo, code: z.string(), questions: z.array(Question), minutes: z.number(), prompt: TerminalPrompt.optional() }),
  /** Nobody answered a menu in Claude's terminal: the option it had highlighted was picked. */
  z.object({ type: z.literal('prompt_default'), job: JobInfo, title: z.string(), picked: z.string() }),
  z.object({ type: z.literal('trust'), job: JobInfo, code: z.string() }),
  z.object({ type: z.literal('limit'), job: JobInfo, at: z.number().nullable(), window: z.string().optional() }),
  /**
   * A usage limit started over: the weekly one when it was due, or any before its time (`early`: a
   * limit reset was used). `left`: how much of the week is there now, in percent. The tasks `jobs`
   * and `chats` other chats waited for it, and go on.
   */
  z.object({
    type: z.literal('limit_reset'),
    window: z.enum(['five_hour', 'seven_day']),
    early: z.boolean(),
    left: z.number().nullable(),
    resetsAt: z.number().nullable(),
    jobs: z.array(z.number().int()),
    chats: z.number().int(),
  }),
  /** The account has limit resets nobody has used. `last`: they're gone within a day. */
  z.object({ type: z.literal('reset_offer'), resets: z.array(HeldReset), last: z.boolean() }),
  z.object({ type: z.literal('resumed'), job: JobInfo, how: z.enum(['claude', 'afterhours', 'you']) }),
  /** Its model (`from`) hit its own limit, so it carries on with `to`; `until` = when that model resets. */
  z.object({ type: z.literal('model_switched'), job: JobInfo, from: z.string(), to: z.string(), until: z.number().nullable() }),
  z.object({ type: z.literal('done'), job: JobInfo, diff: z.string().nullable(), next: JobInfo.nullable() }),
  z.object({ type: z.literal('held'), job: JobInfo, reason: z.string(), screen: z.string().optional() }),
  z.object({ type: z.literal('failed'), job: JobInfo, reason: z.string(), screen: z.string().optional() }),
  z.object({
    type: z.literal('conflict'),
    job: JobInfo,
    holder: z.string(),
    where: z.string(),
    busy: z.boolean(),
    state: z.enum(['open', 'waiting', 'stuck']),
  }),
  z.object({ type: z.literal('took_over'), job: JobInfo, where: z.string() }),
  z.object({
    type: z.literal('session_limit'),
    chat: ChatInfo,
    where: z.string(),
    at: z.number().nullable(),
    window: z.string().optional(),
    autoAt: z.number().nullable().optional(),
  }),
  z.object({
    type: z.literal('chat_continue'),
    chat: ChatInfo,
    where: z.string(),
    how: z.enum(['inbox', 'takeover', 'resume']),
    jobId: z.number().optional(),
  }),
  z.object({ type: z.literal('recovered'), job: JobInfo }),
  /** A task you ended (Kill): Claude and everything it started stopped. `by`: the device. */
  z.object({ type: z.literal('killed'), job: JobInfo, by: z.string().nullable() }),
  z.object({ type: z.literal('setup_warning'), message: z.string() }),
  /** Claude is signed out on the machine: these tasks wait, and nothing new starts until someone signs in. */
  z.object({ type: z.literal('signed_out'), jobs: z.array(z.number().int()) }),
  /** The Claude login on the machine ends by itself soon. */
  z.object({ type: z.literal('sign_in_ending'), endsAt: z.number() }),
  z.object({ type: z.literal('empty') }),
  /**
   * A task stopped moving: it didn't start, or nothing happened for a while. `lines`: the last
   * lines its terminal printed (errors show there).
   */
  z.object({ type: z.literal('stalled'), job: JobInfo, reason: z.string(), since: z.number(), lines: z.array(z.string()) }),
  /** The daily digest, at the time the owner set (`settings.digest`). */
  z.object({ type: z.literal('digest'), digest: Digest }),
  /**
   * A chain reaction moved on: it has ideas and asks which to build (`ideas`), a feature ended or
   * the next one began (`step`), or it's over (`ended`). `last`: the feature that just ended.
   * `waited`: nobody answered in time, so it went ahead by itself.
   */
  z.object({ type: z.literal('chain'), event: z.enum(['ideas', 'step', 'ended']), chain: ChainInfo, last: ChainIdea.nullable(), waited: z.boolean() }),
  /** The Mac is going to sleep, after quitting `quit`; `failed`: it was meant to and couldn't, and why. */
  z.object({ type: z.literal('sleeping'), by: z.string().nullable(), quit: z.array(z.string()), failed: z.string().optional() }),
  /**
   * The machine is done updating: `to` runs now, and `notes` (Markdown) says what's new in it. Or it didn't go
   * in: `error` says why, and `from` goes on.
   */
  z.object({ type: z.literal('update'), from: z.string(), to: z.string(), notes: z.string().nullable(), error: z.string().nullable() }),
  /** The machine moves to another relay: save its address (as with the snapshot's `relay`) and follow. */
  z.object({ type: z.literal('relay'), url: z.string().max(2048) }),
  /** A pending approval was answered (from any app, Telegram or the terminal), or expired. */
  z.object({
    type: z.literal('resolved'),
    code: z.string(),
    job: z.number().int(),
    status: z.enum(['allowed', 'denied', 'answered', 'expired']),
    by: z.string().nullable(),
  }),
])
export type Notice = z.infer<typeof Notice>

// --- app → machine --------------------------------------------------------------------------

export const QueueOptions = z.object({
  /** Plan first. The plan is approved for you unless `review` is set. */
  plan: z.boolean().optional(),
  review: z.boolean().optional(),
  mode: ExecMode.optional(),
  model: z.string().max(40).optional(),
  /** With a plan: the model that carries it out once it's approved (`model` writes it). */
  workModel: z.string().max(40).optional(),
  /** With a plan: the effort that carries it out (`effort` writes the plan). */
  workEffort: Effort.optional(),
  effort: Effort.optional(),
  /** `continue` the folder's last conversation, start a `new` one, or continue `session`. */
  policy: z.enum(['continue', 'new', 'session']).optional(),
  session: z.string().max(64).optional(),
  /** What to call the chat it starts (feature `chat.name`). Without one Claude names it; a chat it goes on with keeps its own. */
  name: z.string().trim().max(120).optional(),
  /** Run on its own git branch. */
  isolate: z.boolean().optional(),
  takeover: z.boolean().optional(),
  front: z.boolean().optional(),
  /** Not before this time (ms). */
  notBefore: z.number().optional(),
  /** When the 5-hour limit resets (the machine knows when). */
  atReset: z.boolean().optional(),
  /** Only after this task has finished well. */
  afterJob: z.number().int().optional(),
  /** Again every day at this time: minutes after midnight, the machine's time. */
  repeatDaily: z.number().int().min(0).max(1439).optional(),
  /** Stop it after this many minutes of work. */
  maxMinutes: z.number().int().min(1).max(1440).optional(),
  /** Changing a waiting task: when it starts and its time limit are exactly what's given here (none given: right away, no limit). */
  schedule: z.boolean().optional(),
  /** Files uploaded for it (the paths `upload` gave back); Claude is told to read them. */
  attachments: z.array(z.string().max(4096)).max(10).optional(),
  /** Tasks queued together to compare, e.g. the same prompt three ways. */
  group: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/).optional(),
})
export type QueueOptions = z.infer<typeof QueueOptions>

/**
 * What a device wants pushed to it. Pushes leave the end-to-end encryption (Expo, then Apple or
 * Google carry them), so `details` says whether they hold the request itself or only that a task
 * needs you.
 */
export const PushPrefs = z.object({
  /** Requests (permissions, questions, plans, folder trust); finished tasks; failed or stuck ones; usage limits. */
  events: z.object({ requests: z.boolean(), done: z.boolean(), failed: z.boolean(), limits: z.boolean() }),
  /** No pushes from `start` until `end` (minutes after midnight) in the device's time zone. */
  quiet: z.object({ start: z.number().int().min(0).max(1439), end: z.number().int().min(0).max(1439), tz: z.string().min(1).max(64) }).nullable(),
  details: z.boolean(),
})
export type PushPrefs = z.infer<typeof PushPrefs>

const withId = <T extends z.ZodRawShape>(shape: T) => z.object({ id: RequestId, ...shape })

export const Request = z.discriminatedUnion('type', [
  /** Start receiving events: first the ones after `since`, then a snapshot. */
  withId({ type: z.literal('sync'), since: z.number().int().min(0).optional() }),
  withId({ type: z.literal('snapshot') }),
  withId({ type: z.literal('queue'), folder: z.string().min(1).max(4096), prompt: z.string().min(1).max(100_000), options: QueueOptions.optional() }),
  /**
   * `rule`: allow, and apply that one of the request's `suggestions` so Claude Code stops asking.
   * `mode`: approve a plan and work on in this mode.
   */
  withId({
    type: z.literal('answer'),
    code: z.string().min(1).max(32),
    decision: z.enum(['allow', 'deny', 'answer']),
    text: Text(20_000).nullable().optional(),
    rule: z.number().int().min(0).max(9).optional(),
    mode: ExecMode.optional(),
  }),
  /** Acts on the running task; `job` makes sure it's still the one you meant. */
  /**
   * The queue and the running task. `kill`: end task `job` now, whatever it's doing (a queued one
   * comes off the queue); `pause` also pauses the queue. `finish`: task `job` has answered and only
   * waits on background commands it started (its `waiting`): it ends as done (feature `finish`). `clear`: take every task off the queue
   * (the result's data says which, `{ removed }`, to put them back).
   */
  withId({
    type: z.literal('control'),
    /** `retry`: a paused task goes on; a failed one that has ended runs again (feature `digest`). */
    action: z.enum(['go', 'pause', 'stop', 'skip', 'continue', 'fork', 'takeover', 'kill', 'clear', 'finish', 'retry']),
    job: z.number().int().optional(),
    pause: z.boolean().optional(),
  }),
  /**
   * A queued task: remove it, run it next, change it (`prompt`, `options`), move it to place `to`
   * (0 = next), `hold` it in its place without starting it, or `release` it. `restore` puts a task
   * removed in the last ten minutes back in its place. `lock`: you're changing it, so it doesn't
   * start (15 minutes, renewed by locking again); `unlock` (or `edit`) lets it start again.
   */
  withId({
    type: z.literal('job'),
    action: z.enum(['remove', 'top', 'edit', 'move', 'hold', 'release', 'restore', 'lock', 'unlock']),
    job: z.number().int(),
    prompt: z.string().min(1).max(100_000).optional(),
    options: QueueOptions.optional(),
    to: z.number().int().min(0).optional(),
  }),
  /**
   * The queue and finished tasks, newest first; `more` says older ones match too. `before` (a task
   * id) pages back; `status` and `query` (words in the prompt or the answer) narrow them.
   */
  withId({
    type: z.literal('jobs'),
    recent: z.number().int().min(0).max(100).optional(),
    before: z.number().int().optional(),
    status: z.enum(['done', 'failed', 'cancelled']).optional(),
    query: z.string().max(200).optional(),
    /** Only the tasks that ran in this folder. */
    folder: z.string().max(4096).optional(),
  }),
  /** One task in full: its plan and Claude's final answer. */
  withId({ type: z.literal('task'), job: z.number().int() }),
  /** `ansi`: the screen with its colour codes (newer machines). */
  withId({ type: z.literal('peek'), lines: z.number().int().min(5).max(200).optional(), job: z.number().int().optional(), ansi: z.boolean().optional() }),
  withId({ type: z.literal('say'), text: z.string().min(1).max(20_000), job: z.number().int().optional() }),
  withId({ type: z.literal('keys'), keys: z.array(z.string().min(1).max(20)).min(1).max(20), job: z.number().int().optional() }),
  /** Your conversations, newest first: a folder's, or all. `query`: only those whose title, folder or last messages have these words. */
  withId({
    type: z.literal('chats'),
    folder: z.string().max(4096).optional(),
    page: z.number().int().min(0).max(1000).optional(),
    limit: z.number().int().min(1).max(50).optional(),
    query: z.string().max(200).optional(),
  }),
  withId({ type: z.literal('chat.write'), session: z.string().min(1).max(64), text: z.string().min(1).max(100_000) }),
  /** Names a conversation, as Claude Code's /rename does (it shows there too). */
  withId({ type: z.literal('chat.rename'), session: z.string().min(1).max(64), title: z.string().trim().min(1).max(120) }),
  /** The folders tasks and chats were in lately, most recent first (ProjectList). */
  withId({ type: z.literal('projects'), limit: z.number().int().min(1).max(100).optional() }),
  /**
   * Folders for a task: `query` searches the project folders (nothing typed: what you used lately,
   * then the project folders); `parent` lists that folder's subfolders (browsing, always current);
   * `rescan` looks at the disk again first. The answer is a FolderHit list.
   */
  withId({ type: z.literal('folders'), query: z.string().max(200), parent: z.string().max(4096).optional(), rescan: z.boolean().optional() }),
  /** The project folders (FolderRoots), and with `browse` (owners) the folders in that folder of your home. */
  withId({ type: z.literal('folders.roots'), browse: z.string().max(4096).optional() }),
  /** When the daily digest comes ("21:00", local time on the machine); null turns it off. */
  withId({ type: z.literal('settings.digest'), at: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).nullable() }),
  /**
   * Owners: what the machine has its work called (feature `naming`; what's left out stays, null turns it
   * off). `label`: in front of chats, commits and branches; `branches`: the form of a branch's name, like
   * "feature/{words}". `dry`: nothing is saved. The answer's data: NamingInfo, as it would be.
   */
  withId({
    type: z.literal('settings.naming'),
    label: z.string().trim().max(MAX_LABEL).nullable().optional(),
    branches: z.string().trim().max(MAX_PATTERN).nullable().optional(),
    dry: z.boolean().optional(),
  }),
  /** A task's log: the engine's lines about it, and (with screens allowed) its terminal's last lines (data: TaskLog). */
  withId({ type: z.literal('log'), job: z.number().int() }),
  /** The machine's playbooks (data: { playbooks: Playbook[] }). */
  withId({ type: z.literal('playbooks') }),
  /** Creates a playbook, or replaces the one with this id (`playbook`) or name. */
  withId({ type: z.literal('playbook.save'), playbook: z.string().max(64).optional(), name: z.string().min(1).max(60), steps: z.array(PlaybookStep).min(1).max(20) }),
  withId({ type: z.literal('playbook.remove'), playbook: z.string().max(64) }),
  /** Queues every step at once, each after the one before (data: { jobs: number[] }). */
  withId({ type: z.literal('playbook.run'), playbook: z.string().max(64) }),
  /** The machine's chain reactions, the newest first, with their earlier rounds (data: { chains: ChainInfo[] }). */
  withId({ type: z.literal('chains') }),
  /** Starts a chain reaction in a folder (data: { chain: ChainInfo }). One at a time in a folder. */
  withId({
    type: z.literal('chain.start'),
    folder: z.string().max(4096),
    kind: ChainKind,
    focus: ChainFocus.optional(),
    direction: Text(MAX_WORDS).optional(),
    /** Files uploaded for it (the paths `upload` gave back): every task of it is told to read them. */
    attachments: z.array(z.string().max(4096)).max(10).optional(),
  }),
  /**
   * What to build of this round's list (data: { chain: ChainInfo }). `pick`: these `ideas`, and
   * the others are left out; `all`: every one; `go`: number `n` as soon as it can; `skip`: `n` is
   * left out; `more`: none of the rest, look for other ideas. Whatever has started stays.
   */
  withId({
    type: z.literal('chain.answer'),
    chain: z.number().int(),
    round: z.number().int(),
    answer: z.enum(['pick', 'all', 'go', 'skip', 'more']),
    ideas: z.array(z.number().int()).max(12).optional(),
    n: z.number().int().optional(),
  }),
  /**
   * Another focus or direction for a running chain, from its next list on (data: { chain: ChainInfo }).
   * `note`: something to keep in mind besides, without changing either; a controlled one looks for
   * another list with it, after this one. `unnote`: the note given at this time is taken back.
   */
  withId({
    type: z.literal('chain.direct'),
    chain: z.number().int(),
    focus: ChainFocus.optional(),
    direction: Text(MAX_WORDS).optional(),
    note: Text(MAX_WORDS).optional(),
    unnote: z.number().optional(),
    /** Files uploaded with the note. */
    attachments: z.array(z.string().max(4096)).max(10).optional(),
  }),
  /** Stops a chain: once the feature being built is done, or `now`, which drops its unfinished changes (data: { chain: ChainInfo }). */
  withId({ type: z.literal('chain.stop'), chain: z.number().int(), now: z.boolean() }),
  /** Owners: what every chain reaction on the machine goes by (what's left out stays). */
  withId({
    type: z.literal('settings.chain'),
    wait: ChainSettings.shape.wait.optional(),
    build: ChainSettings.shape.build.optional(),
    scout: ChainSettings.shape.scout.optional(),
    ideas: ChainModel.partial().optional(),
    features: ChainModel.partial().optional(),
    count: ChainSettings.shape.count.optional(),
    keepWeekly: ChainSettings.shape.keepWeekly,
  }),
  /** Today's digest, built now (data: Digest). */
  withId({ type: z.literal('digest') }),
  /** Merges an open pull request a task opened (one the digest lists). */
  withId({ type: z.literal('pr.merge'), url: z.string().max(300) }),
  /** Owners: what other devices (operators and viewers) may do: skip permission prompts, see screens, type, quit apps and sleep. */
  withId({
    type: z.literal('settings.remote'),
    bypass: z.boolean().optional(),
    screens: z.boolean().optional(),
    typing: z.boolean().optional(),
    mac: z.boolean().optional(),
  }),
  /**
   * Owners: add or remove a project folder, or `set` it (this folder replaces the others). Anywhere
   * on the machine but the top of a disk (feature `folders.set`; older machines: inside the home folder).
   */
  withId({ type: z.literal('folders.roots.set'), action: z.enum(['add', 'remove', 'set']), path: z.string().min(1).max(4096) }),
  withId({ type: z.literal('devices') }),
  /**
   * Owners: the Claude account Claude Code uses on the machine (`account`), and switching it: `switch`
   * starts (it waits for a running task), gives a sign-in `url`; `code` is what that page shows
   * after you sign in; `cancel` stops (the old account stays). Feature `account.switch`.
   */
  withId({ type: z.literal('account'), action: z.enum(['status', 'switch', 'code', 'cancel', 'signout']).optional(), code: z.string().min(1).max(500).optional() }),
  withId({ type: z.literal('devices.remove'), device: PeerId }),
  withId({ type: z.literal('devices.rename'), device: PeerId, name: z.string().min(1).max(80) }),
  /** The text commands (`help` lists them). Owners only. */
  withId({ type: z.literal('command'), text: z.string().min(1).max(20_000) }),
  /**
   * A conversation, a page at a time: a task's (`job`) or any chat's (`session`). Without `before`
   * or `after`, the newest `limit` items; `before` pages back; `after` brings only what's new.
   */
  withId({
    type: z.literal('transcript'),
    job: z.number().int().optional(),
    session: z.string().max(64).optional(),
    before: z.number().int().min(0).optional(),
    after: z.number().int().min(-1).optional(),
    limit: z.number().int().min(1).max(500).optional(),
  }),
  /** What happened to a task, from the start: the notices about it. */
  withId({ type: z.literal('timeline'), job: z.number().int() }),
  /** The files a task changed; with `file`, that file's diff. */
  withId({ type: z.literal('diff'), job: z.number().int(), file: z.string().max(4096).optional() }),
  /** How the machine is: versions, uptime, disk, battery, load; for owners its last log lines. */
  withId({ type: z.literal('health') }),
  /** Owners: restart the engine (its service starts it again). */
  withId({ type: z.literal('restart') }),
  /**
   * Owners: the engine's version and a newer one (feature `update`; the result's data: UpdateInfo). `install`
   * puts the newest release in. It answers once that has begun; then the engine restarts, tasks keep going,
   * and an `update` notice says how it went. `auto` (`on`): by itself, when nothing runs or waits.
   */
  withId({ type: z.literal('update'), action: z.enum(['status', 'install', 'auto']), on: z.boolean().optional() }),
  /** Claude Code on the machine: the account (owners), its MCP servers by name, and a folder's CLAUDE.md. */
  withId({ type: z.literal('claude'), folder: z.string().max(4096).optional() }),
  /** Replaces a folder's CLAUDE.md. */
  withId({ type: z.literal('claude.md'), folder: z.string().min(1).max(4096), text: z.string().max(200_000) }),
  /** The usage limits over the last week, as the machine sampled them. */
  withId({ type: z.literal('limits.history') }),
  /** Owners: what devices did here, newest first. */
  withId({ type: z.literal('audit'), limit: z.number().int().min(1).max(500).optional() }),
  /** Owners: a pairing link for another device, with its role (approved by asking for it). */
  withId({ type: z.literal('pair.offer'), role: Role }),
  /** This device's push token (an Expo push token) and what it wants pushed; `token: null` stops them. */
  withId({ type: z.literal('push.register'), token: z.string().min(10).max(200).nullable(), prefs: PushPrefs }),
  /** A problem with the app, written to the machine's app-reports log for its owner. */
  withId({ type: z.literal('report'), text: z.string().min(1).max(20_000), app: z.string().max(80), platform: z.string().max(40) }),
  /** A photo or file for a task's prompt, base64 (up to about 5 MB). Gives back its path on the machine. */
  withId({ type: z.literal('upload'), name: z.string().min(1).max(200), data: z.string().min(1).max(7_000_000) }),
  /** The slash commands and skills a folder's tasks can use, the project's and yours. */
  withId({ type: z.literal('commands'), folder: z.string().min(1).max(4096) }),
  /**
   * A finished task's own branch: merge it into the checkout, throw it away, or open a pull request.
   * The features of a chain reaction share one: they're thrown away together, so that needs `all`.
   */
  withId({ type: z.literal('branch'), job: z.number().int(), action: z.enum(['merge', 'discard', 'pr']), all: z.boolean().optional() }),
  /** Opens a task's or a chat's conversation on the machine's screen, in VS Code. */
  withId({ type: z.literal('open'), job: z.number().int().optional(), session: z.string().max(64).optional() }),
  /**
   * This computer's power (the `mac` feature; macOS, Linux and Windows through WSL): `status` (the
   * result's data: MacInfo); `sleep` now; `sleepWhenDone` (`on`): sleep once the queue is done;
   * `lidClosed` (`on`): while tasks run, stay awake with the lid closed too; `keepAwake` (`on`):
   * stay awake while tasks run; `alwaysReachable` (`on`): stay awake whenever it's plugged in, tasks
   * or not (machines whose MacInfo has `reach`). `quit` (apps) is no longer done; `pid`, `force` and `quit` are ignored.
   */
  withId({
    type: z.literal('mac'),
    action: z.enum(['status', 'quit', 'sleep', 'sleepWhenDone', 'lidClosed', 'keepAwake', 'alwaysReachable']),
    pid: z.number().int().optional(),
    force: z.boolean().optional(),
    on: z.boolean().optional(),
    quit: z.array(z.number().int()).max(20).optional(),
  }),
  /**
   * A task's folder (`job`) or another folder (`folder`): `path` lists a folder or, with `read`,
   * reads a file; `query` searches file names.
   */
  withId({
    type: z.literal('files'),
    job: z.number().int().optional(),
    folder: z.string().max(4096).optional(),
    path: z.string().max(4096).optional(),
    query: z.string().max(200).optional(),
    read: z.boolean().optional(),
  }),
])
export type Request = z.infer<typeof Request>
export type RequestType = Request['type']

// --- machine → app --------------------------------------------------------------------------

export const Result = z.object({
  type: z.literal('result'),
  id: RequestId,
  ok: z.boolean(),
  /** A sentence for people, like the bot's replies. */
  text: z.string().optional(),
  data: z.unknown().optional(),
  error: z.string().optional(),
  /** `forbidden`, `policy`, `invalid`, `not-found`, `failed`. */
  code: z.string().optional(),
})
export type Result = z.infer<typeof Result>

export const Event = z.object({
  type: z.literal('event'),
  /** Increases by one per event on this machine; apps send the last one they saw when they reconnect. */
  seq: z.number().int(),
  at: z.number(),
  notice: Notice,
  /** The notice as a sentence, the way the Telegram bot words it. */
  text: z.string(),
})
export type Event = z.infer<typeof Event>

/**
 * Whether Claude is signed in on the machine (feature `account.state`). `signedIn`: null until it has
 * looked; false: tasks wait since then, until someone signs in. `endsAt`: when the login ends by itself.
 */
export const SignInInfo = z.object({ signedIn: z.boolean().nullable(), since: z.number().nullable(), endsAt: z.number().nullable() })
export type SignInInfo = z.infer<typeof SignInInfo>

/** The queue changed (not stored; a snapshot covers what an app missed). */
export const State = z.object({
  type: z.literal('state'),
  paused: z.boolean(),
  /** The oldest task running. */
  active: JobInfo.nullable(),
  /** Every task running, oldest first. Missing from older machines: `[active]`. */
  running: z.array(JobInfo).optional(),
  /** Only from machines before 0.9.0, which ran this many tasks at once at most. */
  parallel: z.number().int().optional(),
  queued: z.array(JobInfo),
  limits: LimitsInfo,
  /** The models offered now (Claude Code's own list), so a new one shows without reconnecting. */
  models: z.array(z.string()).optional(),
  /** What each is called ("claude-opus-5-6" → "Opus 5.6"). Missing from older machines. */
  modelNames: z.record(z.string(), z.string()).optional(),
  /** The chain reactions under way, and what every one goes by. Missing: the machine has none to offer. */
  chains: z.array(ChainInfo).optional(),
  chainSettings: ChainSettings.optional(),
  signIn: SignInInfo.optional(),
})
export type State = z.infer<typeof State>

/** What a new task starts with on this machine, unless the app picks otherwise. */
/** The machine's Claude account, and where a switch is. The email is sent to owners only. */
export const AccountInfo = z.object({
  loggedIn: z.boolean(),
  email: z.string().nullable(),
  plan: z.string().nullable(),
  /** When the login ends by itself; null where Claude Code doesn't say. */
  endsAt: z.number().nullable().optional(),
  switch: z.object({
    stage: z.enum(['idle', 'waiting', 'starting', 'link', 'checking', 'done', 'failed']),
    job: z.number().optional(),
    url: z.string().optional(),
    /** Why it failed; at `link`, why the last code didn't work. */
    reason: z.string().optional(),
  }),
})
export type AccountInfo = z.infer<typeof AccountInfo>

/** The answer to an `update` request. */
export const UpdateInfo = z.object({
  /** The version that runs. */
  version: z.string(),
  /** A newer one, as far as the machine knows: it looks a few times a day, and with `install`. */
  latest: z.string().nullable(),
  /** `failed`: the last try didn't go in, and `error` says why. */
  stage: z.enum(['idle', 'installing', 'restarting', 'failed']),
  error: z.string().nullable(),
  /** This machine can't update itself (Homebrew, built from the code, a container): what to do at it instead, and the command for that. */
  byHand: z.object({ say: z.string(), run: z.string().nullable() }).nullable(),
  /** It updates by itself, when nothing runs or waits. */
  auto: z.boolean(),
})
export type UpdateInfo = z.infer<typeof UpdateInfo>

export const Defaults = z.object({
  plan: z.boolean(),
  review: z.boolean(),
  mode: ExecMode,
  model: z.string(),
  /** With a plan, the model that carries it out (when it isn't `model`). */
  workModel: z.string().nullable().optional(),
  effort: Effort,
  /** With a plan, the effort that carries it out (when it isn't `effort`). */
  workEffort: Effort.nullable().optional(),
  /** New conversations on their own git branch. */
  isolate: z.boolean(),
})
export type Defaults = z.infer<typeof Defaults>

/** A tool call starting or ending in the running task (not stored; the transcript has them all). */
export const Activity = z.object({
  type: z.literal('activity'),
  job: z.number().int(),
  at: z.number(),
  phase: z.enum(['start', 'end']),
  tool: z.string(),
  detail: z.string(),
})
export type Activity = z.infer<typeof Activity>

export const Snapshot = z.object({
  type: z.literal('snapshot'),
  seq: z.number().int(),
  machine: MachineInfo,
  role: Role,
  paused: z.boolean(),
  active: JobInfo.nullable(),
  running: z.array(JobInfo).optional(),
  parallel: z.number().int().optional(),
  queued: z.array(JobInfo),
  recent: z.array(JobInfo),
  approvals: z.array(ApprovalInfo),
  limits: LimitsInfo,
  policy: PolicyInfo,
  defaults: Defaults.optional(),
  /** Models offered for new tasks: Claude Code's own list, versions included. */
  models: z.array(z.string()).optional(),
  /** What each is called ("opus" → "Opus 5.5", "claude-opus-5-6" → "Opus 5.6"). Missing from older machines. */
  modelNames: z.record(z.string(), z.string()).optional(),
  /** When the daily digest comes ("21:00"), or null when it's off. Missing: the machine has none. */
  digestAt: z.string().nullable().optional(),
  /** What the machine has its work called (`settings.naming`). Missing from older machines. */
  naming: NamingInfo.optional(),
  /** What the Telegram bot tells you about: everything, only what needs you and how tasks end, or nothing. Missing without a bot. */
  notify: z.enum(['all', 'important', 'off']).optional(),
  /** The chain reactions under way, and what every one goes by. Missing: the machine has none to offer. */
  chains: z.array(ChainInfo).optional(),
  chainSettings: ChainSettings.optional(),
  signIn: SignInInfo.optional(),
  /** What this machine can do beyond the first version: `transcript`, `diff`… Apps hide the rest. */
  features: z.array(z.string()).optional(),
  /** The relay address this machine gives apps now (wss://…): apps keep it, so a move doesn't need pairing again. */
  relay: z.string().max(300).optional(),
})
export type Snapshot = z.infer<typeof Snapshot>

/** The answer to a `task` request. */
export const TaskDetail = z.object({
  job: JobInfo,
  plan: z.string().nullable(),
  answer: z.string().nullable(),
  /** Earlier versions of the plan, oldest first, when Claude revised it. */
  plans: z.array(z.object({ at: z.number(), text: z.string() })).optional(),
})
export type TaskDetail = z.infer<typeof TaskDetail>

/** One entry of a conversation. `i` is its place in the whole conversation; it never changes. */
export const TranscriptItem = z.discriminatedUnion('kind', [
  /** What you (or a task's prompt) said. */
  z.object({ kind: z.literal('you'), i: z.number().int(), at: z.number().nullable(), text: z.string() }),
  /** What Claude said. */
  z.object({ kind: z.literal('claude'), i: z.number().int(), at: z.number().nullable(), text: z.string() }),
  /** A tool call: what it did in one line, and an excerpt of what came back. */
  z.object({
    kind: z.literal('tool'),
    i: z.number().int(),
    at: z.number().nullable(),
    id: z.string(),
    name: z.string(),
    detail: z.string(),
    result: z.string().nullable(),
    error: z.boolean(),
  }),
  /** Something that happened to the conversation: compacted, interrupted, an API error. */
  z.object({ kind: z.literal('note'), i: z.number().int(), at: z.number().nullable(), text: z.string() }),
])
export type TranscriptItem = z.infer<typeof TranscriptItem>

/** The answer to a `transcript` request. */
export const TranscriptPage = z.object({
  session: z.string(),
  items: z.array(TranscriptItem),
  /** The first item's `i`; ask with `before` set to it for the page before. Null at the start. */
  before: z.number().int().nullable(),
  /** How many items the whole conversation has so far. */
  total: z.number().int(),
  usage: Usage,
  /** Claude Code's own totals for the conversation, when it recorded them. */
  cost: z.object({ usd: z.number(), linesAdded: z.number(), linesRemoved: z.number() }).nullable().optional(),
  updatedAt: z.number(),
})
export type TranscriptPage = z.infer<typeof TranscriptPage>

export const DiffFile = z.object({
  path: z.string(),
  /** A renamed file's old path. */
  from: z.string().optional(),
  status: z.enum(['added', 'modified', 'deleted', 'renamed']),
  added: z.number().int().nullable(),
  removed: z.number().int().nullable(),
  binary: z.boolean(),
})
export type DiffFile = z.infer<typeof DiffFile>

/** The answer to a `diff` request without `file`. */
export const DiffSummary = z.object({
  /** Where the task ran. */
  dir: z.string(),
  branch: z.string().nullable(),
  /** `exact`: the task's own changes; `since-start`: everything since it started, yours too (older tasks). */
  basis: z.enum(['exact', 'since-start', 'none']),
  files: z.array(DiffFile),
  truncated: z.boolean(),
})
export type DiffSummary = z.infer<typeof DiffSummary>

/** The answer to a `diff` request with `file`: its unified diff. */
export const FilePatch = z.object({ path: z.string(), patch: z.string(), binary: z.boolean(), truncated: z.boolean() })
export type FilePatch = z.infer<typeof FilePatch>

export const FileEntry = z.object({
  name: z.string(),
  /** Relative to the root. */
  path: z.string(),
  kind: z.enum(['file', 'dir']),
  size: z.number().nullable(),
})
export type FileEntry = z.infer<typeof FileEntry>

export const FileContent = z.object({
  path: z.string(),
  kind: z.enum(['text', 'image', 'binary']),
  size: z.number(),
  text: z.string().optional(),
  /** Images: the bytes, base64. */
  base64: z.string().optional(),
  mime: z.string().optional(),
  truncated: z.boolean(),
})
export type FileContent = z.infer<typeof FileContent>

/** An app open on the Mac: a regular one, or one in the menu bar; `keepsAwake`: it holds the Mac awake. */
export const MacAppInfo = z.object({
  pid: z.number().int(),
  name: z.string(),
  bundleId: z.string().nullable(),
  kind: z.enum(['app', 'menu']),
  keepsAwake: z.boolean(),
})
export type MacAppInfo = z.infer<typeof MacAppInfo>

/** The answer to a `mac` status request. */
export const MacInfo = z.object({
  /** Which system: `mac`, `linux` or `wsl` (Windows). Missing from older machines (a Mac). */
  kind: z.enum(['mac', 'linux', 'wsl']).optional(),
  /** Always empty now: apps aren't listed or quit. */
  apps: z.array(MacAppInfo),
  /** Sleep is turned off for the whole machine by something else (macOS: pmset disablesleep). */
  sleepDisabled: z.boolean(),
  /** Always empty now. */
  quitFirst: z.array(z.number().int()),
  /** Stays awake while tasks run. Missing from older machines. */
  keepAwake: z.boolean().optional(),
  /** Sleep once the queue is done, and what it still waits for (`quit` is always empty now). */
  sleepWhenDone: z.object({ on: z.boolean(), quit: z.array(z.string()), waiting: z.string().nullable() }),
  /** Seconds since someone last used the keyboard or trackpad. */
  idleSeconds: z.number().nullable(),
  /** The task that pauses while the Mac sleeps. */
  running: z.number().int().nullable(),
  /**
   * Awake with the lid closed while tasks run: the setting, whether it's set up (it takes the Mac's
   * password once, at the Mac), and whether sleep is off for tasks now. `note`: why closing the lid
   * still sleeps a Linux computer and what to do, in a sentence; null when it doesn't. Older machines
   * don't have `note`: on Linux, those don't mind the battery either. Missing from still older ones.
   */
  lidClosed: z.object({ on: z.boolean(), ready: z.boolean(), holding: z.boolean(), note: z.string().nullable().optional() }).optional(),
  /** Staying awake for a while, tasks or not (`command` with "awake 2h"): until when, and for how many hours it was asked. */
  awake: z.object({ until: z.number(), hours: z.number() }).nullable().optional(),
  /**
   * Always reachable: awake whenever it's plugged in, tasks or not, lid closed or not. The setting,
   * whether it's plugged in (null: not known yet), whether it's kept awake by this now, and what
   * stands in the way or a closed lid still needs, in a sentence. Missing from older machines, and where it can't be done.
   */
  reach: z.object({ on: z.boolean(), plugged: z.boolean().nullable(), holding: z.boolean(), note: z.string().nullable() }).optional(),
})
export type MacInfo = z.infer<typeof MacInfo>

/** The answer to a `health` request. */
export const HealthInfo = z.object({
  version: z.string(),
  uptimeSec: z.number(),
  claudeVersion: z.string().nullable(),
  os: z.string(),
  diskFreeBytes: z.number().nullable(),
  diskTotalBytes: z.number().nullable(),
  battery: z.object({ pct: z.number(), charging: z.boolean() }).nullable(),
  /** The 1-minute load average per CPU (1 = busy). */
  load: z.number().nullable(),
  /** Owners: the engine's last log lines (prompts are never logged). */
  logs: z.array(z.string()).optional(),
})
export type HealthInfo = z.infer<typeof HealthInfo>

/** The answer to a `claude` request. */
export const ClaudeInfo = z.object({
  version: z.string().nullable(),
  /** Owners only. */
  account: z.object({ email: z.string().nullable(), organization: z.string().nullable() }).nullable().optional(),
  /** By name only: their commands, URLs and keys stay on the machine. */
  mcp: z.array(z.object({ name: z.string(), scope: z.enum(['user', 'project', 'local']), type: z.string() })),
  memory: z.object({ path: z.string(), exists: z.boolean(), text: z.string().optional() }).nullable(),
})
export type ClaudeInfo = z.infer<typeof ClaudeInfo>

export const LimitSample = z.object({ at: z.number(), fiveHour: z.number().nullable(), sevenDay: z.number().nullable() })
export type LimitSample = z.infer<typeof LimitSample>

export const AuditEntryInfo = z.object({ at: z.number(), device: z.string().nullable(), action: z.string(), detail: z.string().nullable(), ok: z.boolean() })
export type AuditEntryInfo = z.infer<typeof AuditEntryInfo>

/** One of the answers to a `commands` request. */
export const SlashCommand = z.object({
  /** Typed after the slash: `review`, `frontend:component`. */
  name: z.string(),
  description: z.string(),
  scope: z.enum(['project', 'user']),
  kind: z.enum(['command', 'skill']),
})
export type SlashCommand = z.infer<typeof SlashCommand>

/** The answer to a `files` request: a folder's entries, search hits, or a file. */
export const FilesResult = z.object({
  root: z.string(),
  path: z.string(),
  entries: z.array(FileEntry).optional(),
  file: FileContent.optional(),
})
export type FilesResult = z.infer<typeof FilesResult>

/** Pairing only: the machine's decision. */
export const PairResult = z.object({
  type: z.literal('pair.result'),
  ok: z.boolean(),
  error: Text(200).optional(),
  machine: MachineInfo.optional(),
  role: Role.optional(),
})
export type PairResult = z.infer<typeof PairResult>

export const MachineMessage = z.discriminatedUnion('type', [Result, Event, State, Snapshot, PairResult, Activity])
export type MachineMessage = z.infer<typeof MachineMessage>

/** Pairing only: the app proves it knows the secret by sending this over the new session. */
export const PairConfirm = z.object({ type: z.literal('pair.confirm') })
