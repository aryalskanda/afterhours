import { BRAND } from '../shared/brand'
import { inChain, type Approval, type HeldReset, type Job } from '../shared/types'
import { chainText, type ChainNews } from './chain-text'
import { duration, excerpt, jobLine, oneLine, projectLabel, taskTitle } from './format'
import { formatClock, heldText, modelLabel, RESET_URL, windowLabel } from './limits'
import type { Conversation } from './sessions'
import type { Digest } from '@afterhours/protocol'
import { digestText } from './digest'
import type { Outcome } from './updates'

export interface QuestionOption {
  label: string
  description?: string
}

export interface Question {
  question: string
  header?: string
  options?: QuestionOption[]
  multiSelect?: boolean
}

/** A menu in Claude's terminal, asked as a question (its options are the question's). */
export interface TerminalPrompt {
  title: string
  /** What it says between the title and the options. */
  lines: string[]
  /** What's picked if nobody answers; null: the task pauses until you do. */
  fallback: string | null
}

// One wording for answers, shared with the apps.
export { describeAnswers, type QuestionAnswer } from '@afterhours/protocol'

export type Notice =
  | { type: 'started'; job: Job }
  | { type: 'plan_approved'; job: Job; choice: string }
  | { type: 'plan_review'; job: Job; code: string }
  | {
      type: 'permission'
      job: Job
      code: string
      tool: string
      detail: string
      minutes: number
      /** Claude Code's ways to stop asking, in words; the app may apply one. */
      suggestions?: string[]
      /** How many times this same request was allowed before. */
      allowedBefore?: number
    }
  | { type: 'question'; job: Job; code: string; questions: Question[]; minutes: number; /** A menu in Claude's terminal rather than Claude's own question. */ prompt?: TerminalPrompt }
  /** Nobody answered a menu in Claude's terminal: the option it had highlighted was picked. */
  | { type: 'prompt_default'; job: Job; title: string; picked: string }
  | { type: 'trust'; job: Job; code: string }
  | { type: 'limit'; job: Job; at: number | null; window?: string }
  /**
   * A usage limit has started over: the weekly one when it was due, or any before its time (`early`:
   * a limit reset was used). `left`: how much of the week is there now, in percent. `jobs` and
   * `chats` waited for it and go on.
   */
  | { type: 'limit_reset'; window: 'five_hour' | 'seven_day'; early: boolean; left: number | null; resetsAt: number | null; jobs: number[]; chats: number }
  /** The account has limit resets nobody has used (claude.ai → Settings → Usage). `last`: they're gone within a day. */
  | { type: 'reset_offer'; resets: HeldReset[]; last: boolean }
  /** Running again after a usage limit; `how` = who restarted it. */
  | { type: 'resumed'; job: Job; how: 'claude' | 'afterhours' | 'you' }
  /** Its model (`from`, a family such as "fable") hit its own limit, so it carries on with `to`. */
  | { type: 'model_switched'; job: Job; from: string; to: string; until: number | null }
  | { type: 'done'; job: Job; diff: string | null; /** What starts now. */ next: Job | null; /** How many are in the queue. */ queued?: number }
  | { type: 'held'; job: Job; reason: string; screen?: string }
  | { type: 'failed'; job: Job; reason: string; screen?: string }
  /**
   * The job's conversation is open in another Claude window. `open`: it waits for you to close it
   * (or take it over); `waiting`: you asked to take it over, once that window finishes its turn;
   * `stuck`: it was asked to close and didn't.
   */
  | { type: 'conflict'; job: Job; holder: string; where: string; busy: boolean; state: 'open' | 'waiting' | 'stuck' }
  | { type: 'took_over'; job: Job; where: string }
  /** One of your other chats (VS Code, a terminal) stopped on a usage limit; `autoAt` = when it's continued. */
  | { type: 'session_limit'; chat: Conversation; where: string; at: number | null; window?: string; autoAt?: number | null }
  /**
   * That chat was continued at the reset: `inbox` = continue posted into the open chat; `takeover` =
   * it didn't restart, so job `jobId` continues it here; `resume` = it was closed, so a job resumes it.
   */
  | { type: 'chat_continue'; chat: Conversation; where: string; how: 'inbox' | 'takeover' | 'resume'; jobId?: number }
  /** The task's window was gone (the Mac restarted, or tmux stopped), so it was started again. */
  | { type: 'recovered'; job: Job }
  /** You ended a task (Kill, Skip): Claude and everything it started stopped. `by`: which device. */
  | { type: 'killed'; job: Job; by: string | null }
  /** Claude is signed out on this machine: these tasks wait, and nothing new starts until someone signs in. */
  | { type: 'signed_out'; jobs: number[] }
  /** The Claude login ends by itself soon: signing in before then keeps everything going. */
  | { type: 'sign_in_ending'; endsAt: number }
  /** Something in the setup needs you (shown once a day at most). */
  | { type: 'setup_warning'; message: string }
  /** The Mac is going to sleep (after quitting `quit`); `failed`: it was meant to and couldn't. */
  | { type: 'sleeping'; by: string | null; quit: string[]; failed?: string }
  | { type: 'empty' }
  /** It stopped moving (didn't start, or no events for a while): why, since when, its terminal's last lines. */
  | { type: 'stalled'; job: Job; reason: string; since: number; lines: string[] }
  /** The daily "Today" digest. */
  | { type: 'digest'; digest: Digest }
  /** A chain reaction has ideas, moved on to the next one, or is over. */
  | ({ type: 'chain' } & ChainNews)
  /** An update went in, or didn't. Sent whatever the notify level: someone asked for it, or it restarted by itself. */
  | ({ type: 'update' } & Outcome)

/**
 * News of a task that its chain reaction tells instead: one message a feature, not one for every
 * start and end. What needs you (a request, a paused task, a usage limit) still comes from the task.
 */
export function toldByChain(n: Notice): boolean {
  if (!('job' in n) || !inChain(n.job)) return false
  return n.type === 'started' || n.type === 'plan_approved' || n.type === 'done' || n.type === 'killed' || (n.type === 'failed' && n.job.status !== 'held')
}

const IMPORTANT = new Set<Notice['type']>([
  'digest',
  'chain',
  'stalled',
  'prompt_default',
  'plan_review',
  'permission',
  'question',
  'trust',
  'limit',
  'limit_reset',
  'reset_offer',
  'done',
  'held',
  'failed',
  'conflict',
  'took_over',
  'session_limit',
  'chat_continue',
  'recovered',
  'setup_warning',
  'signed_out',
  'sign_in_ending',
  'empty',
  'sleeping',
])

export type NotifyLevel = 'all' | 'important' | 'off'
/** Gets the plain-text version and the notice itself (Telegram draws its own buttons from it). */
export type Sink = (text: string, notice: Notice) => void | Promise<void>

export interface NotifierOptions {
  level: () => NotifyLevel
  aliases: () => Record<string, string>
  now: () => number
  log: (line: string) => void
}

export class Notifier {
  private sinks: { sink: Sink; unfiltered: boolean }[] = []

  constructor(private o: NotifierOptions) {}

  /** `unfiltered`: gets every notice whatever the notify level (the apps choose what to show). */
  addSink(sink: Sink, o: { unfiltered?: boolean } = {}): void {
    this.sinks.push({ sink, unfiltered: o.unfiltered ?? false })
  }

  send(notice: Notice): void {
    const text = formatNotice(notice, this.o.aliases(), this.o.now())
    this.o.log(`notice ${notice.type}: ${text.replace(/\n/g, ' ⏎ ')}`)
    const level = this.o.level()
    const filtered = notice.type !== 'update' && (level === 'off' || (level === 'important' && !IMPORTANT.has(notice.type)))
    for (const { sink, unfiltered } of this.sinks) {
      if (filtered && !unfiltered) continue
      Promise.resolve()
        .then(() => sink(text, notice))
        .catch(err => this.o.log(`notify sink failed: ${err}`))
    }
  }
}

/** Who restarted a task after a usage limit, in words. */
export function resumedBy(how: 'claude' | 'afterhours' | 'you'): string {
  return how === 'claude' ? 'Claude Code continued it' : how === 'afterhours' ? `${BRAND.name} typed continue` : 'you typed into it'
}

/** What's new, and what it means for you; the bot shows the first part in bold. */
type News = [news: string, more: string]

/** "Your weekly limit was reset early", ": 100% of it is there. #12 goes on." */
export function limitResetNews(n: Extract<Notice, { type: 'limit_reset' }>, now: number): News {
  const weekly = n.window === 'seven_day'
  const who = [...n.jobs.map(id => `#${id}`), ...(n.chats > 0 ? [n.chats === 1 ? 'your other chat' : `${n.chats} other chats`] : [])]
  const list = who.length > 1 ? `${who.slice(0, -1).join(', ')} and ${who.at(-1)}` : (who[0] ?? '')
  return [
    `Your ${weekly ? 'weekly' : '5-hour'} limit ${n.early ? 'was reset early' : 'has reset'}`,
    [
      weekly && n.left !== null ? `: ${n.left}% of it is there.` : '.',
      list ? `${list[0]!.toUpperCase()}${list.slice(1)} ${who.length > 1 || n.chats > 1 ? 'go' : 'goes'} on.` : '',
      weekly && !n.early && n.resetsAt ? `The next reset is ${formatClock(n.resetsAt, now)}.` : '',
    ]
      .filter(Boolean)
      .join(' '),
  ]
}

/** "You have 1 weekly limit reset (use it by Jan 5)", ". It gives you the limit back right away." */
export function resetOfferNews(n: Extract<Notice, { type: 'reset_offer' }>): News {
  const many = n.resets.length > 1 || (n.resets[0]?.left ?? 0) > 1
  const held = heldText(n.resets)
  return n.last ? [`Gone within a day: ${held}`, `. Nobody has used ${many ? 'them' : 'it'} yet.`] : [`You have ${held}`, `. ${many ? 'Each gives' : 'It gives'} you the limit back right away.`]
}

/** "Claude is signed out on this machine", ". #13 waits, and nothing new starts until you sign in." */
export function signedOutNews(n: Extract<Notice, { type: 'signed_out' }>): News {
  const ids = n.jobs.map(id => `#${id}`)
  const who = ids.length > 1 ? `${ids.slice(0, -1).join(', ')} and ${ids.at(-1)} wait` : ids.length === 1 ? `${ids[0]} waits` : null
  return ['Claude is signed out on this machine', who ? `. ${who}, and nothing new starts until you sign in.` : '. Nothing starts until you sign in.']
}

export function signInEndingNews(n: Extract<Notice, { type: 'sign_in_ending' }>, now: number): News {
  return [`Claude’s sign-in on this machine ends ${formatClock(n.endsAt, now)}`, '. Sign in again before then and no task stops.']
}

export function permissionDetail(tool: string, input: unknown): string {
  const i = (input ?? {}) as Record<string, unknown>
  if (tool === 'Bash' && typeof i.command === 'string') {
    return typeof i.description === 'string' ? `${i.command}\n(${i.description})` : i.command
  }
  if (typeof i.file_path === 'string') return i.file_path
  if (typeof i.url === 'string') return i.url
  return JSON.stringify(i)
}

function formatQuestions(questions: Question[]): string {
  return questions
    .map((q, qi) => {
      const opts = (q.options ?? []).map((o, oi) => `${String.fromCharCode(97 + oi)}) ${o.label}`).join('  ')
      return `${qi + 1}. ${q.question}${opts ? `\n   ${opts}` : ''}`
    })
    .join('\n')
}

export function formatNotice(n: Notice, aliases: Record<string, string>, now: number): string {
  switch (n.type) {
    case 'started':
      return `▶️ ${jobLine(n.job, aliases)}\n“${oneLine(taskTitle(n.job), 140)}”`
    case 'plan_approved':
      return `📝 #${n.job.id} plan approved (${n.choice}):\n${excerpt(n.job.planText, 700)}`
    case 'plan_review':
      return (
        `📝 #${n.job.id} plan ready for review:\n${excerpt(n.job.planText, 1500)}\n\n` +
        `Reply y ${n.code} to approve, or n ${n.code} <what to change>`
      )
    case 'permission':
      return (
        `🔐 #${n.job.id} wants to use ${n.tool}:\n${excerpt(n.detail, 400)}\n` +
        `Reply y ${n.code} or n ${n.code} (denied automatically in ${n.minutes}m)`
      )
    case 'question':
      if (n.prompt) {
        return (
          `⌨️ #${n.job.id}: Claude's terminal needs an answer:\n${n.prompt.title}\n` +
          (n.questions[0]?.options ?? []).map((o, i) => `${i + 1}. ${o.label}`).join('\n') +
          `\nReply a ${n.code} <number> (${promptWait(n.prompt, n.minutes)})`
        )
      }
      return (
        `❓ #${n.job.id} asks:\n${formatQuestions(n.questions)}\n` +
        `Reply a ${n.code} <answer>, e.g. a ${n.code} 1a (Claude decides itself in ${n.minutes}m)`
      )
    case 'prompt_default':
      return `⌨️ #${n.job.id}: nobody answered “${n.title}”, so it picked “${n.picked}” and carried on.`
    case 'trust':
      return (
        `🔐 #${n.job.id} is the first Claude Code run in ${n.job.projectDir}.\n` +
        `Claude asks whether to trust this folder. Reply y ${n.code} to trust it, or n ${n.code} to cancel the job.`
      )
    case 'limit': {
      const when = n.at ? `resets ${formatClock(n.at, now)}` : 'reset time unknown, retrying every 15m'
      return `⏸ #${n.job.id} hit the ${windowLabel(n.window)} · ${when} · it will continue on its own (reply go to try now)`
    }
    case 'limit_reset':
      return `🔋 ${limitResetNews(n, now).join('')}`
    case 'reset_offer':
      return `🎟 ${resetOfferNews(n).join('')} ${RESET_URL}`
    case 'resumed':
      return `▶️ #${n.job.id} continued after the limit reset (${resumedBy(n.how)})`
    case 'model_switched':
      return `🔀 #${n.job.id}: ${modelLabel(n.from)} is at its limit${n.until ? ` until ${formatClock(n.until, now)}` : ''}, so it carries on with ${modelLabel(n.to)}`
    case 'done': {
      const took = n.job.startedAt ? ` in ${duration((n.job.finishedAt ?? now) - n.job.startedAt)}` : ''
      const diff = n.diff ? `\n${n.diff}` : ''
      const branch = n.job.branch ? `\n🌿 On branch ${n.job.branch} (git merge ${n.job.branch})` : ''
      const last = n.job.lastMessage ? `\n${excerpt(n.job.lastMessage, 500)}` : ''
      const next = n.next ? `\nNext: ${jobLine(n.next, aliases)}` : n.queued ? '' : '\nQueue empty.'
      return `✅ #${n.job.id} done${took} · ${projectLabel(n.job.projectDir, aliases)}${diff}${branch}${last}${next}`
    }
    case 'held':
      return (
        `⚠️ #${n.job.id} paused: ${n.reason}${n.screen ? `\n---\n${n.screen}\n---` : ''}\n` +
        `Reply go to retry, skip to drop it, peek to look, or keys <keys> to press keys.`
      )
    case 'failed':
      return `❌ #${n.job.id} failed: ${n.reason}${n.screen ? `\n---\n${n.screen}\n---` : ''}\nReply go to retry or skip to move on.`
    case 'conflict':
      if (n.state === 'waiting') {
        return `⏳ #${n.job.id} waits for its conversation to finish its turn in ${n.where} (${n.holder}), then takes it over.`
      }
      return (
        `⚠️ #${n.job.id} is waiting: its conversation is open in ${n.where} (${n.holder})` +
        `${n.state === 'stuck' ? " and didn't close when asked" : n.busy ? ' and working' : ''}.\n` +
        `It starts by itself once you close it there. Reply take to close it there and continue here, or fork to continue in a copy.`
      )
    case 'took_over':
      return `🤝 #${n.job.id} took its conversation over from ${n.where} (closed it there). Reopen it there later to see everything.`
    case 'session_limit': {
      const when = n.at ? ` · resets ${formatClock(n.at, now)}` : ''
      const where = n.chat.cwd ? ` (${projectLabel(n.chat.cwd, aliases)})` : ''
      const head = `⏸ Your chat “${oneLine(n.chat.title, 80)}”${where} in ${n.where} hit the ${windowLabel(n.window)}${when}.`
      if (n.autoAt) return `${head}\nI'll tell it to continue at ${formatClock(n.autoAt, now)}, so it carries on in ${n.where}.`
      return `${head}\nReply q @${n.chat.sessionId.slice(0, 8)} take: continue to continue it here after the reset.`
    }
    case 'chat_continue': {
      const name = `“${oneLine(n.chat.title, 80)}”`
      if (n.how === 'inbox') return `▶️ The usage limit reset: I told your chat ${name} in ${n.where} to continue.`
      if (n.how === 'takeover') return `🤝 Your chat ${name} didn't restart in ${n.where}, so #${n.jobId} continues it here (closing it there).`
      return `▶️ #${n.jobId} continues your chat ${name} after the usage limit (it was closed in ${n.where}).`
    }
    case 'recovered':
      return `🔁 #${n.job.id}'s window was gone (the ${process.platform === 'darwin' ? 'Mac' : process.platform === 'win32' ? 'PC' : 'computer'} restarted?), so it continues where it left off.`
    case 'killed':
      return `🛑 #${n.job.id} killed${n.by ? ` by ${n.by}` : ''} · ${projectLabel(n.job.projectDir, aliases)}`
    case 'setup_warning':
      return `⚠️ ${n.message}`
    case 'signed_out':
      return `🔑 ${signedOutNews(n).join('')}`
    case 'sign_in_ending':
      return `🔑 ${signInEndingNews(n, now).join('')}`
    case 'sleeping':
      if (n.failed) return `😴 It didn't go to sleep: ${n.failed}`
      return (
        `😴 Going to sleep${n.by ? ` (asked from ${n.by})` : ''}.\n` +
        "It can't be woken from your phone: open its lid or press a key."
      )
    case 'empty':
      return '🏁 Queue empty.'
    case 'digest':
      return digestText(n.digest, now)
    case 'chain':
      return chainText(n, aliases, now)
    case 'update':
      if (n.error) return `⚠️ Not updated to ${BRAND.name} ${n.to}: ${n.error}. This computer goes on with ${n.from}.`
      return `⬆️ Updated to ${BRAND.name} ${n.to} (from ${n.from}).${n.notes ? `\n\n${n.notes}` : ''}`
    case 'stalled':
      return `⚠️ #${n.job.id} stalled: ${n.reason}${n.lines.length ? `\n${n.lines.slice(-6).join('\n')}` : ''}\nReply go to retry, kill ${n.job.id} to end it.`
  }
}

/** What happens to a menu in Claude's terminal that nobody answers. */
export function promptWait(p: Pick<TerminalPrompt, 'fallback'>, minutes: number): string {
  return p.fallback ? `with no answer in ${minutes}m, it picks “${p.fallback}”` : `with no answer in ${minutes}m, the task pauses until you do`
}

/** The terminal menu a request is about; null for Claude's own questions and everything else. */
export function promptOf(a: Approval): (TerminalPrompt & { key: string }) | null {
  return a.kind === 'question' ? ((a.payload as { prompt?: TerminalPrompt & { key: string } } | null)?.prompt ?? null) : null
}
