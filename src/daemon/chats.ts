import { existsSync } from 'node:fs'
import { labelled, labelStart, USUAL_LABEL } from '@afterhours/protocol'
import { inChain, type Effort, type ExecMode, type Job, type JobSpec } from '../shared/types'
import { allConversations, conversationName, conversationsIn, findConversation, listConversations, listRecentConversations, renameConversation, whereLabel, type Conversation, type LiveSession } from './sessions'
import type { Store } from './store'

/** The prompt a hand-off continues a stopped conversation with (Claude Code's own wording). */
export const CONTINUE_PROMPT = 'Continue from where you left off.'

/**
 * What Afterhours posts into an open chat's inbox at the reset. Claude shows it as a message from
 * another session working on your behalf, so it says who sent it and why (not by name: it stays in the chat).
 */
export const CONTINUE_INBOX =
  'Your usage limit has reset. Please continue the task from where you left off. ' +
  '(Sent by a tool your user set up to continue their chats after usage limits.)'

/** A conversation plus where it's open right now. */
export interface Chat extends Conversation {
  /** "VS Code", "a terminal"…: another Claude window has it open. */
  where: string | null
  /** That window is in the middle of a turn. */
  busy: boolean
  /** It's the conversation the queue is running right now. */
  running: boolean
}

/** The conversations the bot and `chats` offer to continue. */
export interface ChatSource {
  /** Recent conversations in a folder, newest first, including its jobs' worktrees. */
  list(folder: string, limit: number): Chat[]
  /** Your recent chats across every project, a page at a time. */
  recent(page: number, perPage: number): { chats: Chat[]; more: boolean }
  /** All of them, or a folder's (its jobs' worktrees included), newest first: each is read as you get to it. */
  each(folder?: string): Iterable<Chat>
  get(sessionId: string): Chat | null
  /** What a task's chat is called: its name now, or the one it will start with. Null while it has none. */
  nameOf(job: Pick<Job, 'sessionId' | 'workDir' | 'projectDir' | 'name' | 'source'>): string | null
  /** Names it (Claude Code's custom title), open or not; false if it's gone. */
  rename(sessionId: string, title: string): boolean
  /** Before a task goes on with it: a name from before 0.11.0, "Afterhours: …", loses that in Claude Code too (unless chats have a label now). */
  dropOldName(sessionId: string): void
  /** The same for every chat a task was in, once and for all; how many had one. */
  dropOldNames(): number
  /**
   * The chat a task queued now in a folder goes on with, unless it's told otherwise. `job`: a task
   * still waiting there starts a new one first, so it's that one's. Both null: it starts a new one.
   */
  next(folder: string): { chat: Chat | null; job: Job | null }
  /** Call every half minute: names given to chats while they were open are written once more when they close. */
  settleNames(): void
}

/** Names given to chats while they were open: Claude Code writes the one it knows again as it goes. */
const NAMES = 'chat.names'
/** The old names are gone from every chat (dropOldNames). */
const CLEANED = 'chat.names.cleaned'

/** A window can say "busy" long after Claude finished (a stuck VS Code): a turn that ended, and quiet since, isn't work. */
const SETTLED_MS = 30_000

function settled(c: Conversation, now = Date.now()): boolean {
  return Boolean(c.turnEnded) && now - c.updatedAt > SETTLED_MS
}

export function chatSource(o: { store: Store; liveSessions: () => LiveSession[]; claudeDir?: string; /** What new chats are labelled with (Config.naming). */ label?: () => string | null }): ChatSource {
  const label = () => o.label?.() ?? null
  /** The conversations the queue is running right now (one for each task running). */
  const sessionsRunning = () => new Set(o.store.running().flatMap(j => (j.sessionId ? [j.sessionId] : [])))
  const names = () => o.store.kvGet<Record<string, string>>(NAMES) ?? {}
  // Read as from an older version, the usual label isn't in the title; while it's the label, it belongs there.
  const nameIn = (c: Conversation) => (c.oldName && label() === USUAL_LABEL ? labelled(USUAL_LABEL, c.title) : c.title)
  const get = (sessionId: string): Chat | null => {
    const c = findConversation(sessionId, o.claudeDir)
    return c ? withState(c, o.liveSessions(), sessionsRunning()) : null
  }
  const withState = (c: Conversation, live: LiveSession[], running: Set<string>): Chat => {
    const holder = running.has(c.sessionId) ? undefined : live.find(s => s.sessionId === c.sessionId)
    return { ...c, title: names()[c.sessionId] ?? nameIn(c), where: holder ? whereLabel(holder) : null, busy: holder?.status === 'busy' && !settled(c), running: running.has(c.sessionId) }
  }
  const dirsOf = (folder: string) => [folder, ...o.store.worktreeDirs(folder).filter(d => existsSync(d))]
  const rename = (sessionId: string, name: string): boolean => {
    // A chat with the label keeps it, whatever it's called.
    const start = label() && labelStart(label()!)
    const title = start && get(sessionId)?.title.startsWith(start) && !name.startsWith(start) ? start + name : name
    if (!renameConversation(sessionId, title, o.claudeDir)) return false
    const { [sessionId]: _, ...others } = names()
    const open = sessionsRunning().has(sessionId) || o.liveSessions().some(s => s.sessionId === sessionId)
    o.store.kvSet(NAMES, open ? { ...others, [sessionId]: title } : others)
    return true
  }
  const dropOldName = (sessionId: string): boolean => {
    if (label()) return false
    const c = findConversation(sessionId, o.claudeDir)
    return Boolean(c?.oldName) && !names()[sessionId] && rename(sessionId, c!.title)
  }
  return {
    list(folder, limit) {
      const dirs = dirsOf(folder)
      const live = o.liveSessions()
      const running = sessionsRunning()
      return listConversations(dirs, limit, o.claudeDir).map(c => withState(c, live, running))
    },
    recent(page, perPage) {
      const { chats, more } = listRecentConversations(page * perPage, perPage, o.claudeDir)
      const live = o.liveSessions()
      const running = sessionsRunning()
      return { chats: chats.map(c => withState(c, live, running)), more }
    },
    *each(folder) {
      const live = o.liveSessions()
      const running = sessionsRunning()
      for (const c of folder ? conversationsIn(dirsOf(folder), o.claudeDir) : allConversations(o.claudeDir)) yield withState(c, live, running)
    },
    get,
    nameOf(job) {
      if (inChain(job)) return null
      if (!job.sessionId) return job.name
      return names()[job.sessionId] ?? conversationName(job.sessionId, job.workDir ?? job.projectDir, o.claudeDir, nameIn) ?? job.name
    },
    rename,
    dropOldName,
    dropOldNames() {
      if (label() || o.store.kvGet<boolean>(CLEANED)) return 0
      const n = o.store.sessions().filter(dropOldName).length
      o.store.kvSet(CLEANED, true)
      return n
    },
    next(folder) {
      const thread = o.store.getThread(folder)
      let chat = thread && (!thread.workDir || existsSync(thread.workDir)) ? get(thread.sessionId) : null
      let job: Job | null = null
      // What waits in the folder runs first, and leaves its own chat as the last one.
      for (const j of o.store.queued()) {
        if (j.projectDir !== folder || inChain(j)) continue
        if (j.sessionId) [chat, job] = [get(j.sessionId), null]
        else if (j.sessionPolicy === 'new' || (!chat && !job)) [chat, job] = [null, j]
      }
      return { chat, job }
    },
    settleNames() {
      const kept = names()
      const ids = Object.keys(kept)
      if (ids.length === 0) return
      const open = new Set([...sessionsRunning(), ...o.liveSessions().map(s => s.sessionId)])
      const closed = ids.filter(id => !open.has(id))
      for (const id of closed) {
        const c = findConversation(id, o.claudeDir)
        // Its title leaves an old name out, so that alone wouldn't say Claude Code wrote it again.
        if (c && (c.oldName || c.title !== kept[id])) renameConversation(id, kept[id]!, o.claudeDir)
      }
      if (closed.length > 0) o.store.kvSet(NAMES, Object.fromEntries(Object.entries(kept).filter(([id]) => open.has(id))))
    },
  }
}

/** The mode a hand-off continues in, from the conversation's last permission mode. */
export function modeFor(permissionMode: string | null): { plan: boolean; review: boolean; execMode: ExecMode } {
  switch (permissionMode) {
    case 'plan':
      // It was still planning: you see the plan before anything runs.
      return { plan: true, review: true, execMode: 'auto' }
    case 'acceptEdits':
      return { plan: false, review: false, execMode: 'acceptEdits' }
    case 'bypassPermissions':
      return { plan: false, review: false, execMode: 'bypassPermissions' }
    default:
      return { plan: false, review: false, execMode: 'auto' }
  }
}

/** "claude-opus-5-5" → "opus", so a hand-off keeps the conversation's model family. */
export function modelAlias(model: string | null): string | null {
  return /^claude-(opus|sonnet|haiku|fable)\b/.exec(model ?? '')?.[1] ?? null
}

/** "open in VS Code, working", "stopped at a usage limit"…, for lists. */
export function chatState(c: Chat): string {
  const parts: string[] = []
  if (c.running) parts.push('running in the queue')
  else if (c.where) parts.push(`open in ${c.where}${c.busy ? ', working' : ''}`)
  if (c.limit && !c.busy && !c.running) parts.push('stopped at a usage limit')
  return parts.join(' · ')
}

/**
 * A job that continues `chat` in the same conversation, at the front of the queue: the chat's own
 * mode and model family, your effort. `takeover` closes it first where it's open.
 */
export function continueSpec(
  chat: Pick<Conversation, 'sessionId' | 'cwd' | 'permissionMode' | 'model'> & { cwd: string },
  o: {
    model: string
    effort: Effort
    takeover: boolean
    source: string
    prompt?: string
    /**
     * What you send yourself runs in your usual mode (a chat left in plan mode, or an answer-only
     * task, would otherwise make a reply only plan or answer). A chat that skips prompts keeps that.
     */
    mode?: { plan: boolean; review: boolean; execMode: ExecMode }
  },
): JobSpec {
  const own = chat.permissionMode === 'acceptEdits' || chat.permissionMode === 'bypassPermissions'
  return {
    projectDir: chat.cwd,
    prompt: o.prompt ?? CONTINUE_PROMPT,
    ...(o.mode && !own ? o.mode : modeFor(chat.permissionMode)),
    model: modelAlias(chat.model) ?? o.model,
    effort: o.effort,
    sessionPolicy: 'session',
    sessionId: chat.sessionId,
    isolate: false,
    takeover: o.takeover,
    front: true,
    source: o.source,
  }
}
