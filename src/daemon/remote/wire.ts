// The daemon's jobs, chats and notices as the plain data apps receive (packages/protocol).

import type { ApprovalInfo, ChainInfo, ChatInfo, JobInfo, LimitsInfo, Notice as WireNotice } from '@afterhours/protocol'
import type { Config } from '../../shared/config'
import type { Approval, Job, LimitState } from '../../shared/types'
import type { Chat, ChatSource } from '../chats'
import { permissionDetail, promptOf, type Notice, type Question, type TerminalPrompt } from '../notify'
import { suggestionLabel, type PermissionUpdate } from '../rules'
import type { Wait } from '../runner'
import type { Conversation } from '../sessions'

/** Says what a task's chat is called. */
export type ChatNames = Pick<ChatSource, 'nameOf'>

/** `brief`: prompts cut to 500 characters, for the lists sent on every change. */
export function jobInfo(job: Job, o: { chats: ChatNames; brief?: boolean; waits?: Map<number, Wait> }): JobInfo {
  const chatTitle = o.chats.nameOf(job)
  return {
    id: job.id,
    status: job.status,
    phase: job.phase,
    holdReason: job.holdReason,
    folder: job.projectDir,
    workDir: job.workDir,
    prompt: o.brief && job.prompt.length > 500 ? `${job.prompt.slice(0, 499)}…` : job.prompt,
    plan: job.plan,
    review: job.review,
    mode: job.execMode,
    model: job.model,
    effort: job.effort,
    session: job.sessionId,
    branch: job.branch,
    isolate: job.isolate,
    summary: job.summary,
    error: job.error,
    source: job.source,
    position: job.position,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    contextPct: job.contextPct,
    costUsd: job.costUsd,
    usage: job.usage,
    notBefore: job.notBefore,
    afterJob: job.afterJob,
    ...(o.waits ? { waitsFor: o.waits.get(job.id)?.job ?? null } : {}),
    repeatDaily: job.repeatDaily,
    maxMinutes: job.maxMinutes,
    activeMs: job.activeMs,
    branchNote: job.branchNote,
    attachments: job.attachments?.map(p => p.slice(Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\')) + 1)) ?? null,
    group: job.group,
    onHold: job.onHold,
    waiting: job.waitingSince !== null ? { since: job.waitingSince, commands: job.waitingFor ?? [], endsAt: job.waitingUntil } : null,
    editing: job.editingUntil !== null && job.editingUntil > Date.now(),
    stalled: job.stalledAt !== null ? { since: job.stalledAt, reason: job.stallReason ?? 'it stopped moving' } : null,
    stackedOn: job.stackedOn,
    workModel: job.workModel,
    workEffort: job.workEffort,
    name: job.name,
    ...(chatTitle ? { chatTitle: chatTitle.slice(0, 200) } : {}),
  }
}

/** `worktrees`: the folders that are a task's own copy of a project, and which one. */
export function chatInfo(c: Conversation & Partial<Pick<Chat, 'where' | 'busy' | 'running'>>, worktrees?: Map<string, string>): ChatInfo {
  const project = c.cwd ? worktrees?.get(c.cwd) : undefined
  return {
    session: c.sessionId,
    folder: c.cwd,
    title: c.title,
    lastPrompt: c.lastPrompt,
    lastReply: c.lastReply,
    updatedAt: c.updatedAt,
    model: c.model,
    mode: c.permissionMode,
    where: c.where ?? null,
    busy: c.busy ?? false,
    running: c.running ?? false,
    limited: c.limit !== null,
    ...(project ? { project } : {}),
  }
}

/** A pending request with what an app needs to show it, and when it's settled without you. */
export function approvalInfo(a: Approval, o: { job: Job | null; timeouts: Config['timeouts']; allowedBefore?: number; screens?: boolean }): ApprovalInfo {
  const payload = (a.payload ?? {}) as { tool?: string; input?: unknown; questions?: Question[]; dir?: string; suggestions?: PermissionUpdate[] }
  const seconds = { permission: o.timeouts.approvalSec, question: o.timeouts.questionSec, review: o.timeouts.reviewSec, trust: o.timeouts.approvalSec }[a.kind]
  const info: ApprovalInfo = { code: a.code, job: a.jobId, kind: a.kind, payload: a.payload, createdAt: a.createdAt, expiresAt: a.createdAt + seconds * 1000 }
  if (a.kind === 'permission' && payload.tool) {
    info.tool = payload.tool
    info.detail = permissionDetail(payload.tool, payload.input)
    if (payload.suggestions?.length) info.suggestions = payload.suggestions.map(s => ({ label: suggestionLabel(s, o.job?.launchSpec?.cwd ?? o.job?.projectDir ?? null) }))
    if (o.allowedBefore !== undefined) info.allowedBefore = o.allowedBefore
  }
  if (a.kind === 'question') {
    info.questions = payload.questions ?? []
    const prompt = promptOf(a)
    if (prompt) Object.assign(info, shownPrompt(info.questions, prompt, o.screens ?? true), { payload: null })
    // Its time is up and the task paused at it: it waits for an answer, however long.
    if (prompt && o.job?.status === 'held') delete info.expiresAt
  }
  if (a.kind === 'review') {
    info.plan = o.job?.planText ?? null
    info.previousPlan = o.job?.planVersions?.at(-1)?.text ?? null
  }
  if (a.kind === 'trust') {
    info.folder = payload.dir ?? o.job?.projectDir
    if (o.job?.status === 'held') delete info.expiresAt
  }
  return info
}

/** A terminal menu as apps get it; without what's written on it where the machine doesn't share its screen. */
function shownPrompt(questions: Question[], p: TerminalPrompt, screens: boolean): { questions: Question[]; prompt: TerminalPrompt } {
  const prompt = { title: p.title, lines: screens ? p.lines : [], fallback: p.fallback }
  return { questions: screens ? questions : questions.map(q => ({ ...q, question: p.title })), prompt }
}

export function limitsInfo(l: LimitState): LimitsInfo {
  return {
    fiveHour: l.fiveHour,
    sevenDay: l.sevenDay,
    blockedUntil: l.blockedUntil ?? null,
    updatedAt: l.updatedAt,
    ...(l.models && Object.keys(l.models).length ? { models: l.models } : {}),
    ...(l.resets?.length ? { resets: l.resets } : {}),
  }
}

/** A chain reaction for the live state, which goes out on every change: its longest words only begin there. */
export function chainInfo(c: ChainInfo): ChainInfo {
  const short = (s: string) => (s.length > STATE_WORDS ? `${s.slice(0, STATE_WORDS - 1)}…` : s)
  return { ...c, direction: short(c.direction), ...(c.notes ? { notes: c.notes.map(n => ({ ...n, text: short(n.text) })) } : {}) }
}

/** What older apps, which take the state's words for all of them, let you write. */
const STATE_WORDS = 2000

export function wireNotice(n: Notice, o: { chats: ChatNames; screens?: boolean }): WireNotice {
  const { chats } = o
  switch (n.type) {
    case 'question':
      return { type: n.type, job: jobInfo(n.job, { chats }), code: n.code, minutes: n.minutes, questions: n.questions, ...(n.prompt ? shownPrompt(n.questions, n.prompt, o.screens ?? true) : {}) }
    case 'plan_review':
      return { type: n.type, job: jobInfo(n.job, { chats }), code: n.code, plan: n.job.planText, previousPlan: n.job.planVersions?.at(-1)?.text ?? null }
    case 'done':
      return { type: n.type, job: jobInfo(n.job, { chats }), diff: n.diff, next: n.next ? jobInfo(n.next, { chats, brief: true }) : null }
    case 'session_limit':
      return { type: n.type, chat: chatInfo(n.chat), where: n.where, at: n.at, window: n.window, autoAt: n.autoAt }
    case 'chat_continue':
      return { type: n.type, chat: chatInfo(n.chat), where: n.where, how: n.how, jobId: n.jobId }
    case 'setup_warning':
      return { type: n.type, message: n.message }
    case 'sleeping':
      return { type: n.type, by: n.by, quit: n.quit, ...(n.failed ? { failed: n.failed } : {}) }
    case 'empty':
      return { type: n.type }
    case 'digest':
      return { type: n.type, digest: n.digest }
    case 'update':
      return { type: n.type, from: n.from, to: n.to, notes: n.notes, error: n.error }
    case 'limit_reset':
    case 'reset_offer':
    case 'signed_out':
    case 'sign_in_ending':
      return { ...n }
    case 'chain': {
      // Every event is kept for apps that were away: what to build is in the live state, not in each one.
      const chain = { ...chainInfo(n.chain), ideas: n.chain.ideas.map(i => ({ ...i, what: '' })) }
      return { type: n.type, event: n.event, chain, last: n.last && { ...n.last, what: '' }, waited: n.waited }
    }
    default:
      // Every other notice is a job plus fields that are already plain data.
      return { ...n, job: jobInfo(n.job, { chats }) } as WireNotice
  }
}
