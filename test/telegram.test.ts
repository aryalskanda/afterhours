import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Chat, ChatSource } from '../src/daemon/chats'
import type { BranchGit } from '../src/daemon/branches'
import { FolderMap } from '../src/daemon/folders'
import { PowerControl } from '../src/daemon/power'
import { Runner, windowName } from '../src/daemon/runner'
import type { LiveSession } from '../src/daemon/sessions'
import { Store } from '../src/daemon/store'
import { DEFAULT_CONFIG, type Config } from '../src/shared/config'
import { pairLink } from '../src/cli/telegram'
import { TelegramError, type BotApi, type InlineKeyboard, type Markup, type MenuButton, type TgMessage, type TgUpdate, type TgUser } from '../src/telegram/api'
import { COMMANDS, TelegramBridge, type TelegramOptions } from '../src/telegram/bot'
import { Chains } from '../src/daemon/chains'
import { Playbooks } from '../src/daemon/playbooks'
import type { Digest, UpdateInfo } from '@afterhours/protocol'
import { KEYS } from '../src/telegram/ui'
import type { Job } from '../src/shared/types'
import type { SwitchState } from '../src/daemon/account'
import { FakePower, FakeTmux, makeTree } from './fakes'
import { setDetectedModels } from '../src/daemon/models'
import { CHROME_SCREEN } from './fixtures'

const OWNER = 7001
const STRANGER = 9009

interface Sent {
  id: number
  chat: number
  html: string
  markup?: Markup
  silent?: boolean
}

class FakeApi implements BotApi {
  sent: Sent[] = []
  edits: { chat: number; id: number; html: string; keyboard?: InlineKeyboard }[] = []
  answers: { id: string; text?: string }[] = []
  private next = 100

  async getMe(): Promise<TgUser> {
    return { id: 1, is_bot: true, first_name: 'cq', username: 'cq_test_bot' }
  }
  /** Files "sent" by a test, by file id. */
  files = new Map<string, { name: string; bytes: Uint8Array }>()
  async downloadFile(id: string, maxBytes: number): Promise<{ name: string; bytes: Uint8Array } | null> {
    const f = this.files.get(id)
    return f && f.bytes.length <= maxBytes ? f : null
  }
  getUpdates(): Promise<never> {
    return new Promise(() => {}) // the tests feed updates through handle()
  }
  /** Plays Telegram being unreachable. */
  down = false
  /** Plays Telegram refusing a message's formatting (it returns why, or null to accept it). */
  refuse: (html: string) => string | null = () => null
  async sendMessage(chat: number, html: string, markup?: Markup, o?: { silent?: boolean }): Promise<TgMessage> {
    if (this.down) throw new Error('telegram sendMessage: 0 network is down')
    const refused = this.refuse(html)
    if (refused) throw new TelegramError('sendMessage', 400, `Bad Request: ${refused}`)
    const id = this.next++
    // A copy: a matcher in a test must never reach the bot's own constants (the main keyboard).
    this.sent.push({ id, chat, html, markup: markup ? structuredClone(markup) : undefined, silent: o?.silent })
    return { message_id: id, chat: { id: chat, type: 'private' }, date: 0, text: html }
  }
  async editMessageText(chat: number, id: number, html: string, keyboard?: InlineKeyboard): Promise<void> {
    this.edits.push({ chat, id, html, keyboard })
  }
  async editMessageReplyMarkup(chat: number, id: number, keyboard: InlineKeyboard): Promise<void> {
    this.edits.push({ chat, id, html: this.view(id).html, keyboard })
  }
  /** Messages the bot took away (an old card that moved down, one you discarded). */
  deleted: number[] = []
  async deleteMessage(_chat: number, id: number): Promise<void> {
    this.deleted.push(id)
  }
  async answerCallbackQuery(id: string, text?: string): Promise<void> {
    this.answers.push({ id, text })
  }
  documents: { chat: number; filename: string; content: string }[] = []
  async sendDocument(chat: number, filename: string, content: string): Promise<TgMessage> {
    this.documents.push({ chat, filename, content })
    return { message_id: this.next++, chat: { id: chat, type: 'private' }, date: 0 }
  }
  async setMyCommands(): Promise<void> {}
  menus: { chat: number; button: MenuButton }[] = []
  async setChatMenuButton(chat: number, button: MenuButton): Promise<void> {
    this.menus.push({ chat, button })
  }

  /** What a message shows now: its latest edit, or what was sent. */
  view(id: number): { html: string; keyboard: InlineKeyboard } {
    const edit = [...this.edits].reverse().find(e => e.id === id)
    if (edit) return { html: edit.html, keyboard: edit.keyboard ?? [] }
    const msg = this.sent.find(m => m.id === id)!
    return { html: msg.html, keyboard: msg.markup && 'inline_keyboard' in msg.markup ? msg.markup.inline_keyboard : [] }
  }
  last(): Sent {
    return this.sent.at(-1)!
  }
}

function button(keyboard: InlineKeyboard, label: string | RegExp): string {
  for (const row of keyboard) {
    for (const b of row) if (b.callback_data && (typeof label === 'string' ? b.text.includes(label) : label.test(b.text))) return b.callback_data
  }
  throw new Error(`no button ${label} in ${JSON.stringify(keyboard.map(r => r.map(b => b.text)))}`)
}

/**
 * A numbered choice: the message lists every choice in full ("1. …"), and its button is only the
 * number. This finds the line with `text` in it and gives that number's button.
 */
function choice(view: { html: string; keyboard: InlineKeyboard }, text: string | RegExp): string {
  const lines = view.html.split('\n')
  for (const line of lines) {
    const m = /^<b>(\d+)\.<\/b> (.*)$/.exec(line)
    if (!m || !(typeof text === 'string' ? m[2]!.includes(text) : text.test(m[2]!))) continue
    for (const row of view.keyboard) for (const b of row) if (b.callback_data && b.text.replace(/^[✓☑☐] /, '') === m[1]) return b.callback_data
  }
  throw new Error(`no numbered choice ${text} in ${JSON.stringify(lines)}`)
}

function setup(o: { mac?: FakePower; git?: BranchGit; wifi?: boolean; account?: TelegramOptions['account']; signedOut?: () => boolean; digest?: TelegramOptions['digest']; logPath?: string; playbooks?: boolean; chains?: boolean; updates?: TelegramOptions['updates']; usage?: TelegramOptions['usage'] } = {}) {
  let now = Date.UTC(2026, 9, 14, 9, 0)
  const root = makeTree()
  const home = mkdtempSync(join(tmpdir(), 'cq-tg-'))
  let config: Config = {
    ...DEFAULT_CONFIG,
    // Chats open in VS Code ask before they're taken over here (the flow these tests follow).
    takeOverVsCode: false,
    telegram: { enabled: true, token: 'x', ownerId: null, ownerName: null },
    folders: { roots: [root], maxDepth: 6 },
    defaults: { ...DEFAULT_CONFIG.defaults },
  }
  const store = new Store(':memory:')
  const tmux = new FakeTmux()
  const api = new FakeApi()
  let bridge: TelegramBridge
  // Your other Claude Code chats, and the windows that have them open.
  const chatList: Chat[] = []
  let holders: LiveSession[] = []
  const killed: number[] = []
  const chats: ChatSource = {
    list: folder => chatList.filter(c => c.cwd === folder),
    recent: (page, perPage) => ({ chats: chatList.slice(page * perPage, (page + 1) * perPage), more: chatList.length > (page + 1) * perPage }),
    each: folder => chatList.filter(c => !folder || c.cwd === folder),
    nameOf: job => job.name,
    dropOldName: () => {},
    dropOldNames: () => 0,
    get: sessionId => chatList.find(c => c.sessionId === sessionId) ?? null,
    rename: (id, title) => {
      const c = chatList.find(x => x.sessionId === id)
      if (c) c.title = title
      return Boolean(c)
    },
    next: folder => {
      const thread = store.getThread(folder)
      return { chat: chatList.find(c => c.sessionId === thread?.sessionId) ?? null, job: null }
    },
    settleNames: () => {},
  }
  const runner = new Runner({
    store,
    tmux,
    notify: n => void bridge.notify(n),
    config: () => config,
    saveConfig: c => {
      config = c
    },
    now: () => now,
    claudePath: '/bin/claude',
    selfCommand: ['/bin/cq'],
    port: 7787,
    home,
    jobsDir: home,
    scripts: { hook: '/h', status: '/s' },
    writeFile: () => {},
    sessionHolders: id => holders.filter(h => h.sessionId === id),
    git: { head: async () => null, diffStat: async () => null, worktree: async () => null, commitAll: async () => false, snapshot: async () => null },
    killPid: pid => {
      killed.push(pid)
      holders = holders.filter(h => h.pid !== pid)
    },
    log: () => {},
    sleep: async () => {},
  })
  const folders = new FolderMap({ roots: () => [root], store, now: () => now, log: () => {}, watch: false })
  const later: (() => void)[] = []
  const mac = o.mac
    ? new PowerControl({ system: o.mac, store, runner, config: () => config, saveConfig: c => (config = c), notify: n => void bridge.notify(n), now: () => now, log: () => {}, later: run => later.push(run) })
    : null
  // A chain reaction's branch, without git: every feature is built in one pretend worktree.
  const chains = o.chains
    ? new Chains({
        store,
        runner,
        config: () => config,
        notify: n => void bridge.notify(n),
        now: () => now,
        log: () => {},
        exists: () => true,
        git: { head: async () => 'abc', branchOf: async () => 'afterhours/2-chain-reaction', snapshot: async () => null, dropChanges: async () => true, catchUp: async () => false, branchOff: async () => true, removeEmpty: async () => false },
      })
    : undefined
  bridge = new TelegramBridge({
    api,
    chains,
    store,
    runner,
    folders,
    chats,
    mac,
    wifi: o.wifi,
    account: o.account,
    signedOut: o.signedOut,
    digest: o.digest,
    updates: o.updates,
    usage: o.usage,
    logPath: o.logPath,
    playbooks: o.playbooks ? new Playbooks({ store, runner, now: () => now, log: () => {}, isolate: () => false }) : undefined,
    git: o.git,
    config: () => config,
    saveConfig: c => {
      config = c
    },
    commandContext: () => ({ runner, store, config: () => config, saveConfig: c => (config = c), now: () => now, source: 'cli' }),
    uploadsDir: join(home, 'uploads'),
    browseEnv: { home: root, wsl: false, windows: false },
    suggest: () => [{ path: join(root, 'beta'), why: '2 git projects' }],
    now: () => now,
    log: () => {},
    pause: async () => {},
    later: run => later.push(run),
  })
  let updateId = 1
  const from = (id: number) => ({ id, is_bot: false, first_name: id === OWNER ? 'Skanda' : 'Mallory', username: id === OWNER ? 'skanda' : 'mallory' })
  const say = (text: string, user = OWNER, to?: number) =>
    bridge.handle({ update_id: updateId++, message: { message_id: updateId, from: from(user), chat: { id: user, type: 'private' }, date: 0, text, ...(to ? { reply_to_message: { message_id: to } } : {}) } } as TgUpdate)
  /** A photo or file from you, with an optional caption, perhaps as a reply to a message. */
  const sendFile = (id: string, name: string, bytes: string | Uint8Array, caption?: string, album?: string, to?: number) => {
    api.files.set(id, { name, bytes: typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes })
    return bridge.handle({ update_id: updateId++, message: { message_id: updateId, from: from(OWNER), chat: { id: OWNER, type: 'private' }, date: 0, document: { file_id: id, file_name: name }, ...(caption ? { caption } : {}), ...(album ? { media_group_id: album } : {}), ...(to ? { reply_to_message: { message_id: to } } : {}) } } as TgUpdate)
  }
  const tap = (data: string, messageId: number, user = OWNER) =>
    bridge.handle({
      update_id: updateId++,
      callback_query: { id: `cb${updateId}`, from: from(user), message: { message_id: messageId, chat: { id: user, type: 'private' }, date: 0, text: 'old text' }, data },
    } as TgUpdate)
  return {
    api,
    bridge,
    runner,
    store,
    tmux,
    root,
    chatList,
    killed,
    setHolders: (h: LiveSession[]) => (holders = h),
    /** What runs a moment later (the Mac going to sleep). */
    later,
    chains: chains!,
    config: () => config,
    say,
    /** You reply to one of the bot's messages. */
    reply: (to: number, text: string) => say(text, OWNER, to),
    sendFile,
    tap,
    now: () => now,
    advance: (ms: number) => (now += ms),
  }
}

type Harness = ReturnType<typeof setup>

async function paired(o: { mac?: FakePower; git?: BranchGit; wifi?: boolean; account?: TelegramOptions['account']; signedOut?: () => boolean; digest?: TelegramOptions['digest']; logPath?: string; playbooks?: boolean; chains?: boolean; updates?: TelegramOptions['updates']; usage?: TelegramOptions['usage'] } = {}): Promise<Harness> {
  const h = setup(o)
  await h.bridge.start()
  await h.say(`/start ${h.bridge.status().pairCode}`)
  return h
}

const kb = (h: Harness, id: number) => h.api.view(id).keyboard
const labels = (h: Harness, id: number) => kb(h, id).flat().map(b => b.text)
/** Taps the button labelled `label` (a tab may be marked • when open, a choice ✓ when chosen). */
const press = (h: Harness, id: number, label: string) => h.tap(button(kb(h, id), new RegExp(`^([✓•] )?${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`)), id)

/** Picks a folder on the card: from the recent ones, else from the browser. */
async function pickFolder(h: Harness, card: number, name: string) {
  await press(h, card, 'Folder')
  let view = h.api.view(card)
  if (view.html.includes('Recent folders')) {
    try {
      return await h.tap(choice(view, new RegExp(`^${name}$`)), card)
    } catch {
      await press(h, card, 'Browse')
      view = h.api.view(card)
    }
  }
  for (const part of name.split('/')) await h.tap(choice(h.api.view(card), new RegExp(`^${part}( \\(git\\))?( ›)?$`)), card)
  if (labels(h, card).some(l => l.endsWith('Use this folder'))) await press(h, card, 'Use this folder')
}

/** Queues a task in beta from a card and plays the hooks of it starting. */
async function running(h: Harness) {
  await h.say('Do the thing')
  const card = h.api.last().id
  await pickFolder(h, card, 'beta')
  await press(h, card, 'How')
  await press(h, card, 'Just do it')
  await press(h, card, 'Auto')
  await press(h, card, 'Queue')
  await h.runner.tick()
  const job = h.store.active()!
  await h.runner.onHook('SessionStart', job.id, { session_id: job.sessionId!, transcript_path: '/t.jsonl' })
  await h.runner.onHook('UserPromptSubmit', job.id, { permission_mode: 'auto' })
  return job
}

/** A card in beta, ready to queue. */
async function card(h: Harness, prompt = 'Do the thing') {
  await h.say(prompt)
  const id = h.api.last().id
  // The next card starts in the folder used last.
  if (h.api.view(id).html.includes('<i>pick one</i>')) await pickFolder(h, id, 'beta')
  return id
}

describe('pairing', () => {
  test('the link cq shows takes one tap: its Start button sends the code, and you are paired', async () => {
    const h = setup()
    await h.bridge.start()
    const { bot, pairCode } = h.bridge.status()
    // Found by its name, its Start button sends no code: the bot says where the link is.
    await h.say('/start')
    expect(h.api.last().html).toContain('open the link that `cq telegram` shows')
    const link = new URL(pairLink(bot!, pairCode!))
    expect(link.origin + link.pathname).toBe(`https://t.me/${bot!.slice(1)}`)
    // Telegram's rule for what a Start button can carry.
    expect(link.searchParams.get('start')).toMatch(/^[\w-]{1,64}$/)
    await h.say(`/start ${link.searchParams.get('start')}`)
    expect(h.config().telegram.ownerId).toBe(OWNER)
    expect(h.bridge.status()).toMatchObject({ paired: true, pairCode: null })
  })

  test('only the right code pairs, and then strangers are ignored', async () => {
    const h = setup()
    await h.bridge.start()
    const code = h.bridge.status().pairCode!
    expect(code).toMatch(/^\d{6}$/)
    await h.say('/start 000000', STRANGER)
    expect(h.api.last().html).toContain("doesn't match")
    await h.say(`/start ${code}`)
    expect(h.config().telegram.ownerId).toBe(OWNER)
    expect(h.config().telegram.ownerName).toBe('@skanda')
    // Paired (with the keys under the text box), then where Claude will work.
    const [paired, where] = h.api.sent.slice(-2)
    expect(paired!.html).toContain('Paired')
    expect(paired!.markup).toMatchObject({ is_persistent: true })
    expect(where!.html).toContain('Where Claude will work')
    expect(h.api.view(where!.id).keyboard.flat().map(b => b.text)).toEqual(['Looks right', 'Change folder'])
    const before = h.api.sent.length
    await h.say('rm -rf everything please', STRANGER)
    await h.tap('g:pause', 1, STRANGER)
    expect(h.api.sent.length).toBe(before)
    expect(h.runner.paused).toBe(false)
  })
})

describe('updates', () => {
  const brew = { say: 'It came with Homebrew. On the computer, run:', run: 'brew upgrade afterhours' }
  /** A computer with 0.7.0, where 0.8.0 is out: what it's asked for, and what it answers. */
  function computer(o: Partial<UpdateInfo> = {}) {
    const info: UpdateInfo = { version: '0.7.0', latest: '0.8.0', stage: 'idle', error: null, byHand: null, auto: false, ...o }
    const t = { info, installs: 0, answer: { ok: true, text: 'Updating to 0.8.0. A message follows when it’s done.' } }
    const updates: TelegramOptions['updates'] = {
      info: () => t.info,
      install: async () => {
        t.installs++
        if (t.answer.ok) t.info = { ...t.info, stage: 'installing' }
        return t.answer
      },
      setAuto: on => {
        t.info = { ...t.info, auto: on }
        return { ok: true, text: on ? 'On.' : 'Off.' }
      },
    }
    return { t, updates }
  }

  test('a newer release is told to the owner, with Update now or what to run; before pairing there is nobody to tell', async () => {
    const h = setup()
    expect(await h.bridge.updateAvailable('0.8.0', '0.7.0', null)).toBe(false)
    const p = await paired()
    const before = p.api.sent.length
    expect(await p.bridge.updateAvailable('0.8.0', '0.7.0', brew)).toBe(true)
    expect(p.api.sent).toHaveLength(before + 1)
    const last = p.api.last()
    expect(p.api.view(last.id).html).toContain('is out</b> (this computer has 0.7.0)')
    expect(p.api.view(last.id).html).toContain('<code>brew upgrade afterhours</code>')
    expect(labels(p, last.id)).toEqual([])
    expect(last.silent).toBe(true)
  })

  test('Update now on that message: it says so there and the button goes; a stranger’s tap does nothing', async () => {
    const c = computer()
    const h = await paired({ updates: c.updates })
    await h.bridge.updateAvailable('0.8.0', '0.7.0', null)
    const id = h.api.last().id
    await h.tap('g:up', id, STRANGER)
    expect(c.t.installs).toBe(0)
    // GitHub doesn't answer: the button stays, to try again.
    c.t.answer = { ok: false, text: 'Couldn’t look for a new version: GitHub answered 503.' }
    await press(h, id, 'Update now')
    expect(h.api.answers.at(-1)!.text).toBe('Couldn’t look for a new version: GitHub answered 503.')
    expect(labels(h, id)).toEqual(['Update now'])
    c.t.answer = { ok: true, text: 'Updating to 0.8.0. A message follows when it’s done.' }
    await press(h, id, 'Update now')
    expect(c.t.installs).toBe(2)
    expect(h.api.view(id).html).toEndWith('<b>Updating to 0.8.0. A message follows when it’s done.</b>')
    expect(h.api.view(id).html).toContain('Afterhours 0.8.0 is out')
    expect(labels(h, id)).toEqual([])
  })

  test('how it went: what’s new, or why not, with Try again', async () => {
    const c = computer()
    const h = await paired({ updates: c.updates })
    await h.bridge.notify({ type: 'update', from: '0.7.0', to: '0.8.0', notes: '* Faster & **safer**\n* A new bot', error: null })
    expect(h.api.last()).toMatchObject({ html: '<b>Updated to Afterhours 0.8.0</b> (from 0.7.0). What’s new:\n\n• Faster &amp; <b>safer</b>\n• A new bot', silent: true })
    await h.bridge.notify({ type: 'update', from: '0.7.0', to: '0.8.0', notes: null, error: null })
    expect(h.api.last().html).toBe('<b>Updated to Afterhours 0.8.0</b> (from 0.7.0).')
    await h.bridge.notify({ type: 'update', from: '0.7.0', to: '0.8.0', notes: null, error: "the new version doesn't run on this computer (<no>)" })
    const id = h.api.last().id
    expect(h.api.last().html).toBe("<b>Not updated to Afterhours 0.8.0</b>: the new version doesn't run on this computer (&lt;no&gt;).\nThis computer goes on with 0.7.0.")
    await press(h, id, 'Try again')
    expect(c.t.installs).toBe(1)
    expect(labels(h, id)).toEqual([])
  })

  test('Settings: the version, Update now, and updating by itself on and off', async () => {
    const c = computer()
    const h = await paired({ updates: c.updates })
    await h.say('/settings')
    const id = h.api.last().id
    expect(h.api.view(id).html).toContain('Version: <b>0.7.0</b>, and <b>0.8.0</b> is out.')
    expect(labels(h, id).slice(-2)).toEqual(['Update now', 'Auto-update: off'])
    await press(h, id, 'Auto-update: off')
    expect(c.t.info.auto).toBe(true)
    expect(labels(h, id).slice(-2)).toEqual(['Update now', 'Auto-update: on'])
    expect(h.api.view(id).html).toContain('A new one goes in by itself, when nothing runs or waits.')
    await press(h, id, 'Auto-update: on')
    expect(c.t.info.auto).toBe(false)
    // The settings stay, and say that it's under way.
    await press(h, id, 'Update now')
    expect(c.t.installs).toBe(1)
    expect(h.api.view(id).html).toContain('Version: <b>0.7.0</b>, updating to 0.8.0 now.')
    expect(h.api.answers.at(-1)!.text).toBe('Updating to 0.8.0. A message follows when it’s done.')
    expect(labels(h, id).slice(-2)).toEqual(['Update now', 'Auto-update: off'])
    // It didn't go in: said here as well, for a try nobody asked for.
    c.t.info = { ...c.t.info, stage: 'failed', error: 'the connection to GitHub failed' }
    await h.say('/settings')
    expect(h.api.last().html).toContain('<b>0.8.0</b> is out. It didn’t go in: the connection to GitHub failed.')
  })

  test('Settings where it can’t update itself: no buttons for it, and what to run once there’s something newer', async () => {
    const h = await paired({ updates: computer({ byHand: brew }).updates })
    await h.say('/settings')
    expect(h.api.last().html).toContain('<b>0.8.0</b> is out. It came with Homebrew. On the computer, run:\n<code>brew upgrade afterhours</code>')
    expect(labels(h, h.api.last().id).slice(-2)).toEqual(['Chain reactions', 'Names'])
    const upToDate = await paired({ updates: computer({ byHand: brew, latest: null }).updates })
    await upToDate.say('/settings')
    expect(upToDate.api.last().html).toContain('Version: <b>0.7.0</b>.\n')
    expect(upToDate.api.last().html).not.toContain('Homebrew')
  })
})

describe('the look', () => {
  /** Every button on a message, as its words. */
  const words = (h: Harness, id: number) => labels(h, id).join(' | ')
  const EMOJI = /\p{Extended_Pictographic}/u

  test('the keys under the text box are plain words; inside a chat only the first one changes', async () => {
    const h = await paired({ mac: new FakePower() })
    expect(h.api.sent.at(-2)!.markup).toMatchObject({
      keyboard: [[{ text: 'New task' }, { text: 'Status' }, { text: 'Queue' }], [{ text: 'Tasks' }, { text: 'Chats' }, { text: 'Mac' }], [{ text: 'Settings' }, { text: 'Help' }]],
      input_field_placeholder: 'Type a task for Claude',
    })
    await h.say('Mac')
    expect(h.api.last().html).toContain('<b>This Mac</b>')
    await h.say('Help')
    expect(h.api.last().html).toContain('Plan high, work low.')
  })

  test('no button has an icon, anywhere', async () => {
    const h = await paired({ mac: new FakePower() })
    const job = await running(h)
    const id = await card(h, 'Look at everything')
    for (const tab of ['Folder', 'Chat', 'How', 'Model', 'When', 'More']) {
      await press(h, id, tab)
      expect(words(h, id)).not.toMatch(EMOJI)
    }
    for (const text of ['/status', '/queue', '/tasks', '/chats', '/mac', '/settings', '/sleep', '/peek']) {
      await h.say(text)
      expect(words(h, h.api.last().id)).not.toMatch(EMOJI)
    }
    void h.runner.onHook('PermissionRequest', job.id, { tool_name: 'Bash', tool_input: { command: 'npm test' } })
    await Bun.sleep(0)
    expect(words(h, h.api.last().id)).not.toMatch(EMOJI)
    expect(h.api.last().html).not.toMatch(EMOJI)
  })

  test('buttons keep their places: a choice changes its mark, never where anything is', async () => {
    const h = await paired()
    const id = await card(h)
    const shape = () => kb(h, id).map(row => row.map(b => b.callback_data))
    await press(h, id, 'Model')
    const before = shape()
    // The tabs and Queue are at the bottom, where they were before the tab opened.
    expect(kb(h, id).slice(-3).map(r => r.map(b => b.text))).toEqual([['Folder', 'Chat', 'How'], ['• Model', 'When', 'More'], ['Queue', 'Discard']])
    await press(h, id, 'Low')
    await press(h, id, 'Opus')
    await press(h, id, 'Max')
    expect(shape()).toEqual(before)
    expect(labels(h, id)).toEqual(expect.arrayContaining(['✓ Opus', '✓ Max']))
    // Tapping an open tab closes it; nothing opens on a screen of its own, and there's no Back.
    await press(h, id, 'Model')
    expect(kb(h, id).map(r => r.map(b => b.text))).toEqual([['Folder', 'Chat', 'How'], ['Model', 'When', 'More'], ['Queue', 'Discard']])
    expect(labels(h, id).some(l => /back/i.test(l))).toBe(false)
  })

  test('after an update, the new keys go out once; the old ones still work until then', async () => {
    const h = setup()
    // Paired before the new look.
    h.config().telegram.ownerId = OWNER
    await h.bridge.start()
    expect(h.api.last().html).toContain('The bot has a new look.')
    expect(h.api.last().silent).toBe(true)
    expect(h.api.last().markup).toMatchObject({ keyboard: [[{ text: 'New task' }, { text: 'Status' }, { text: 'Queue' }], [{ text: 'Tasks' }, { text: 'Chats' }, { text: 'Computer' }], [{ text: 'Settings' }, { text: 'Help' }]] })
    expect(h.store.kvGet<number>('telegram.look')).toBe(2)
    await h.say('📊 Status')
    expect(h.api.last().html).toContain('<b>Status</b>')
    await h.say('👀 Peek')
    expect(h.api.last().html).toContain('Nothing is running.')
  })
})

describe('queueing with buttons', () => {
  test('type a prompt, pick folder, model, effort and how, then queue', async () => {
    const h = await paired()
    await h.say('Add a dark mode toggle')
    const card = h.api.last()
    let view = h.api.view(card.id)
    expect(view.html).toContain('Add a dark mode toggle')
    expect(view.html).toContain('Folder: <i>pick one</i>')
    // Each line of the card has a button under it, and Queue.
    expect(view.keyboard.map(r => r.map(b => b.text))).toEqual([['Folder', 'Chat', 'How'], ['Model', 'When', 'More'], ['Queue', 'Discard']])

    await press(h, card.id, 'Folder')
    view = h.api.view(card.id)
    // No recent folders yet: the browser. Every folder is named in full; the buttons are only its numbers.
    expect(view.html).toContain('3 folders')
    expect(view.html).toContain('<b>1.</b> alpha (git) ›')
    expect(view.html).toContain('<b>3.</b> gamma-web ›')
    expect(view.keyboard.flat().map(b => b.text)).toEqual(expect.arrayContaining(['1', '2', '3']))
    await h.tap(choice(view, 'gamma-web'), card.id)
    await h.tap(choice(h.api.view(card.id), /^web/), card.id)
    expect(h.api.view(card.id).html).toContain('<b>gamma-web/web</b>')
    await press(h, card.id, 'Use this folder')
    expect(h.api.view(card.id).html).toContain('Folder: <b>gamma-web/web</b>')

    await press(h, card.id, 'How')
    await press(h, card.id, 'Just do it')
    await press(h, card.id, 'Auto')
    await press(h, card.id, 'Model')
    await press(h, card.id, 'Sonnet')
    await press(h, card.id, 'Low')
    view = h.api.view(card.id)
    expect(view.html).toContain('How: <b>No plan</b> · Auto')
    expect(view.html).toContain('Model: <b>Sonnet · Low</b>')

    await press(h, card.id, 'Queue')
    const job = h.store.queued()[0]!
    expect(job).toMatchObject({
      projectDir: join(h.root, 'gamma-web', 'web'),
      prompt: 'Add a dark mode toggle',
      plan: false,
      execMode: 'auto',
      model: 'sonnet',
      effort: 'low',
      sessionPolicy: 'continue',
      source: 'telegram',
    })
    expect(h.api.view(card.id).html).toContain(`Queued #${job.id}`)
    expect(h.api.view(card.id).html).toContain('No plan · Auto · Sonnet, Low')
    expect(h.api.answers.at(-1)?.text).toBe(`Queued #${job.id}.`)
    // Tapping the old card again does nothing.
    await h.tap(`d:1:q`, card.id)
    expect(h.store.queued()).toHaveLength(1)
  })

  test('the next prompt starts with your last choices, and its folder is among the recent ones', async () => {
    const h = await paired()
    const first = await card(h, 'first')
    await press(h, first, 'Model')
    await press(h, first, 'Haiku')
    await press(h, first, 'Queue')

    await h.say('second')
    const id = h.api.last().id
    expect(h.api.view(id).html).toContain('Folder: <b>beta</b>')
    expect(h.api.view(id).html).toContain('Haiku')
    await press(h, id, 'Folder')
    expect(h.api.view(id).html).toContain('Recent folders')
    expect(labels(h, id)).toContain('✓ 1')
    await press(h, id, 'Queue')
    expect(h.store.queued().map(j => [j.prompt, j.model])).toEqual([
      ['first', 'haiku'],
      ['second', 'haiku'],
    ])
  })

  test('search picks a deep folder; the card comes down to where you typed', async () => {
    const h = await paired()
    await h.say('Fix the button styles')
    const card = h.api.last().id
    await press(h, card, 'Folder')
    await press(h, card, 'Search')
    // The text box opens as a reply, with a hint in it.
    expect(h.api.last().markup).toMatchObject({ force_reply: true, input_field_placeholder: 'Part of a folder name' })
    await h.say('comp')
    const results = h.api.last()
    expect(h.api.deleted).toContain(card)
    const view = h.api.view(results.id)
    expect(view.html).toContain('Folders matching “comp”')
    await h.tap(choice(view, 'alpha/src/components'), results.id)
    expect(h.api.view(results.id).html).toContain('Folder: <b>alpha/src/components</b>')
    // The search is over: the next message becomes a new prompt, not another search.
    await h.say('another task')
    expect(h.api.view(h.api.last().id).html).toContain('another task')
  })

  test('New task: folder first, then the prompt', async () => {
    const h = await paired()
    await h.say(KEYS.newTask)
    const browser = h.api.last().id
    expect(h.api.view(browser).html).toContain('3 folders')
    await h.tap(choice(h.api.view(browser), 'beta'), browser)
    await h.tap(choice(h.api.view(browser), 'docs'), browser) // no subfolders: picks it
    expect(h.api.view(browser).html).toContain('Now send the prompt')
    await h.say('Write the docs index')
    const card = h.api.view(h.api.last().id)
    expect(card.html).toContain('Write the docs index')
    expect(card.html).toContain('beta/docs')
    expect(button(card.keyboard, 'Queue')).toMatch(/^d:\d+:q$/)
  })

  test('typed shortcut still works and fills in the card', async () => {
    const h = await paired()
    await h.say(`q ${h.root}/alpha review opus max: Refactor the parser`)
    const view = h.api.view(h.api.last().id)
    expect(view.html).toContain('Refactor the parser')
    expect(view.html).toContain('How: <b>Plan, you approve it</b> · Auto')
    expect(view.html).toContain('Plan: <b>Opus · Max</b>')
    expect(view.html).toContain('alpha')
  })

  test('Discard takes the card away', async () => {
    const h = await paired()
    const id = await card(h, 'Never mind this')
    await press(h, id, 'Discard')
    expect(h.api.deleted).toContain(id)
    expect(h.store.queued()).toHaveLength(0)
    await h.tap(button(h.api.view(id).keyboard, 'Queue'), id)
    expect(h.api.answers.at(-1)!.text).toBe('You discarded this one.')
  })
})

describe('notifications with buttons', () => {
  test('started, then Allow on a permission request', async () => {
    const h = await paired()
    const job = await running(h)
    await Bun.sleep(0)
    expect(h.api.sent.some(m => m.html.includes(`#${job.id} started`))).toBe(true)
    const decision = h.runner.onHook('PermissionRequest', job.id, { tool_name: 'Bash', tool_input: { command: 'npm test' } })
    await Bun.sleep(0)
    const msg = h.api.last()
    expect(msg.html).toContain('wants to use Bash')
    expect(msg.html).toContain('npm test')
    await press(h, msg.id, 'Allow')
    expect(await decision).toEqual({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } })
    const after = h.api.view(msg.id)
    expect(after.html).toContain('Approved')
    expect(after.keyboard).toEqual([])
  })

  test("a question's option button answers it", async () => {
    const h = await paired()
    const job = await running(h)
    const reply = h.runner.onHook('PreToolUse', job.id, {
      tool_name: 'AskUserQuestion',
      tool_input: { questions: [{ question: 'Which color?', options: [{ label: 'red' }, { label: 'blue' }] }] },
    })
    await Bun.sleep(0)
    const msg = h.api.last()
    await h.tap(choice(h.api.view(msg.id), 'blue'), msg.id)
    expect(await reply).toMatchObject({ hookSpecificOutput: { permissionDecisionReason: expect.stringContaining('"Which color?" → blue') } })
    expect(h.api.view(msg.id).html).toContain('<b>Which color?</b>\n→ blue')
    expect(h.api.view(msg.id).keyboard).toEqual([])
  })

  test("a menu in Claude's terminal comes with a button per option; a tap picks it", async () => {
    const h = await paired()
    const job = await running(h)
    const w = h.tmux.windows.get(windowName(job.id))!
    w.screen = CHROME_SCREEN
    h.advance(11_000)
    await h.runner.tick()
    await h.runner.tick()
    await Bun.sleep(0)
    const msg = h.api.last()
    const view = h.api.view(msg.id)
    expect(view.html).toContain(`#${job.id}: Claude's terminal needs an answer`)
    expect(view.html).toContain('Claude in Chrome extension detected')
    expect(view.html).toContain('it picks “No, keep browser tools off”')
    expect(view.keyboard!.map(row => row.map(b => b.text))).toEqual([['No, keep browser tools off'], ['Yes, use my browser'], ['Screen & keys', 'Kill']])
    w.onKey = key => {
      w.screen = key === 'Down' ? CHROME_SCREEN.replace('❯ No,', '  No,').replace('  Yes, use', '❯ Yes, use') : '✻ Working…'
    }
    await press(h, msg.id, 'Yes, use my browser')
    expect(h.api.view(msg.id).html).toContain('→ Yes, use my browser')
    expect(h.api.view(msg.id).keyboard).toEqual([])
    await h.runner.tick()
    expect(w.input.slice(-2)).toEqual(['Down', 'Enter'])
  })

  test("a terminal's menu answered from an app: the message says what was picked and loses its buttons", async () => {
    const h = await paired()
    const job = await running(h)
    h.tmux.windows.get(windowName(job.id))!.screen = CHROME_SCREEN
    h.advance(11_000)
    await h.runner.tick()
    await h.runner.tick()
    await Bun.sleep(0)
    const msg = h.api.last()
    h.runner.answer(h.store.pendingApprovals()[0]!.code, 'answer', 'yes')
    await h.bridge.tick()
    expect(h.api.view(msg.id).html).toContain('Answered elsewhere: “Yes, use my browser”')
    expect(h.api.view(msg.id).keyboard).toEqual([])
  })

  test('Follow up continues the same conversation; New task here starts a fresh one in its folder', async () => {
    const h = await paired()
    const job = await running(h)
    await h.runner.onHook('Stop', job.id, { permission_mode: 'auto', last_assistant_message: 'Done.' })
    h.advance(2000)
    await h.runner.tick()
    h.tmux.windows.get(windowName(job.id))!.dead = true
    await h.runner.tick()
    await Bun.sleep(0)
    const done = h.api.sent.find(m => m.html.includes(`#${job.id} done`))!
    await press(h, done.id, 'Follow up')
    expect(h.api.last().markup).toMatchObject({ force_reply: true })
    await h.say('Now add tests for it')
    const card = h.api.last().id
    expect(h.api.view(card).html).toContain(`follows up #${job.id}`)
    await press(h, card, 'Queue')
    const follow = h.store.queued()[0]!
    expect(follow).toMatchObject({ prompt: 'Now add tests for it', projectDir: job.projectDir, sessionPolicy: 'session', sessionId: job.sessionId })

    await press(h, done.id, 'New task here')
    expect(h.api.view(h.api.last().id).html).toContain('Now send the prompt')
    await h.say('Write a changelog')
    const fresh = h.api.last().id
    expect(h.api.view(fresh).html).toContain('Chat: <b>new</b>')
    await press(h, fresh, 'Queue')
    expect(h.store.queued().at(-1)).toMatchObject({ prompt: 'Write a changelog', projectDir: job.projectDir, sessionPolicy: 'new' })
  })

  test('the queue: tap a number, and that task’s buttons show under the numbers and stay with it', async () => {
    const h = await paired()
    for (const p of ['one', 'two', 'three']) await press(h, await card(h, p), 'Queue')
    h.runner.setPaused(true)
    await h.say(KEYS.queue)
    const list = h.api.last().id
    const [one, two, three] = h.store.queued()
    const line = (id: number) => new RegExp(`^<b>#${id}</b>`)
    await h.tap(choice(h.api.view(list), line(three!.id)), list)
    await press(h, list, 'Move up')
    await press(h, list, 'Move up')
    expect(h.store.queued().map(j => j.id)).toEqual([three!.id, one!.id, two!.id])
    expect(labels(h, list).slice(0, 3)).toEqual(['✓ 1', '2', '3'])
    await h.tap(choice(h.api.view(list), line(one!.id)), list)
    await press(h, list, 'Remove')
    expect(h.store.queued()).toHaveLength(3)
    await press(h, list, 'Yes, remove')
    expect(h.store.queued().map(j => j.id)).toEqual([three!.id, two!.id])
    expect(h.api.view(list).html).not.toContain(`#${one!.id}</b>`)
  })
})

describe('your other chats (VS Code, a terminal)', () => {
  const SID = 'aaaaaaaa-1111-2222-3333-444444444444'
  const chat = (h: Harness, over: Partial<Chat> = {}): Chat => ({
    sessionId: SID,
    cwd: join(h.root, 'beta'),
    title: 'Claude Code prompt queue optimizer',
    lastPrompt: 'Build the queue',
    lastReply: null,
    updatedAt: h.now() - 3_600_000,
    model: 'claude-opus-5-5',
    permissionMode: 'plan',
    limit: null,
    where: 'VS Code',
    busy: false,
    running: false,
    ...over,
  })

  test('long titles are whole in the message, and the buttons are only numbers: nothing is cut off', async () => {
    const h = await paired()
    const title = 'Make the checkout faster by moving the price lookup out of the loop, then cache each customer’s total'
    h.chatList.push(chat(h, { title }), chat(h, { sessionId: 'bbbbbbbb-1111-2222-3333-444444444444', title: `${title} (second)`, where: null }))
    const id = await card(h, 'Keep going')
    await press(h, id, 'Chat')
    const view = h.api.view(id)
    expect(view.html).toContain(title)
    expect(view.html).toContain(`${title} (second)`)
    expect(labels(h, id)).toEqual(expect.arrayContaining(['1', '2']))
    expect(labels(h, id).some(l => l.includes('…'))).toBe(false)
    // Number 2 is the second chat.
    await h.tap(choice(view, '(second)'), id)
    expect(h.api.view(id).html).toContain('(second)')
  })

  test("the Chat tab lists the folder's chats; one open in VS Code is taken over", async () => {
    const h = await paired()
    h.chatList.push(chat(h), chat(h, { sessionId: 'bbbbbbbb-1111-2222-3333-444444444444', title: 'Older chat', where: null, updatedAt: h.now() - 7_200_000 }))
    const id = await card(h, 'Keep going with the tests')
    await press(h, id, 'Chat')
    let view = h.api.view(id)
    expect(view.html).toContain('Chats in beta')
    expect(view.html).toContain('Claude Code prompt queue optimizer</b> · open in VS Code · 1h 00m ago')
    expect(view.html).toContain('“Build the queue”')
    expect(view.html).toContain('Older chat')
    // The message has every title in full; the buttons are only numbers.
    await h.tap(choice(view, 'Claude Code prompt queue'), id)
    view = h.api.view(id)
    expect(view.html).toContain('Chat: <b>continues “Claude Code prompt queue optimizer”</b>, open in VS Code: takes it over when it starts')
    await press(h, id, 'Take over: on')
    expect(h.api.view(id).html).toContain('starts once you close it there')
    await press(h, id, 'Take over: off')
    await press(h, id, 'Queue')
    const job = h.store.queued()[0]!
    expect(job).toMatchObject({ prompt: 'Keep going with the tests', projectDir: join(h.root, 'beta'), sessionPolicy: 'session', sessionId: SID })
    expect(job.takeoverAt).toBe(h.now())
  })

  test('New chat from the Chat tab starts a fresh conversation', async () => {
    const h = await paired()
    const id = await card(h, 'Start over')
    await press(h, id, 'Chat')
    expect(h.api.view(id).html).toContain('No Claude Code chats here yet.')
    await press(h, id, 'New chat')
    await press(h, id, 'Queue')
    expect(h.store.queued()[0]).toMatchObject({ sessionPolicy: 'new', sessionId: null, takeoverAt: null })
  })

  test('a new chat gets a name on the card, before or after the prompt; without one Claude names it', async () => {
    const h = await paired()
    const id = await card(h, 'Look into the checkout')
    await press(h, id, 'Chat')
    expect(h.api.view(id).html).toContain('Claude gives it a name, or you do.')
    await press(h, id, 'Name it')
    await h.say('  Checkout   speed ')
    // The card comes down to where you are.
    const now = h.api.last().id
    expect(h.api.view(now).html).toContain('Chat: <b>new</b>, called <b>“Checkout speed”</b>')
    expect(labels(h, now)).toContain('Change its name')
    await press(h, now, 'Queue')
    expect(h.store.queued()[0]).toMatchObject({ prompt: 'Look into the checkout', sessionPolicy: 'new', name: 'Checkout speed' })
    const other = await card(h, 'Something else')
    await press(h, other, 'Queue')
    expect(h.store.queued()[1]!.name).toBeNull()
  })

  test('the card says which chat "the last one" is, and a chat is renamed from there and from Chats', async () => {
    const h = await paired()
    h.chatList.push(chat(h, { where: null }), chat(h, { sessionId: 'bbbbbbbb-1111-2222-3333-444444444444', title: 'Older chat', where: null }))
    h.store.setThread(join(h.root, 'beta'), SID, h.now())
    const id = await card(h, 'Keep going')
    expect(h.api.view(id).html).toContain('<b>continues the last chat</b>, “Claude Code prompt queue optimizer”')
    await press(h, id, 'Chat')
    expect(h.api.view(id).html).toContain('<b>Last chat</b>: “Claude Code prompt queue optimizer”.')
    await h.tap(choice(h.api.view(id), 'Older chat'), id)
    await press(h, id, 'Rename this chat')
    await h.say('Dark mode')
    expect(h.chatList[1]!.title).toBe('Dark mode')
    expect(h.api.last().html).toContain('Dark mode')
    await press(h, h.api.last().id, 'Rename')
    await h.say('Night colours')
    expect(h.chatList[1]!.title).toBe('Night colours')
    // What you type next is a prompt again.
    await h.say('Fix the login page')
    expect(h.chatList[1]!.title).toBe('Night colours')
  })

  test('a chat that hit the usage limit: Continue after the reset continues it here', async () => {
    const h = await paired()
    const c = chat(h, { limit: { text: "You've hit your session limit · resets 4:55am (Asia/Katmandu)", at: h.now() - 60_000 } })
    h.chatList.push(c)
    await h.bridge.notify({ type: 'session_limit', chat: c, where: 'VS Code', at: h.now() + 3_600_000, window: 'five_hour' })
    const msg = h.api.last().id
    expect(h.api.view(msg).html).toContain('Your chat in VS Code hit the 5-hour limit')
    expect(h.api.view(msg).html).toContain('beta · “Claude Code prompt queue optimizer”')
    await press(h, msg, 'Continue after the reset')
    const job = h.store.queued()[0]!
    expect(job).toMatchObject({
      prompt: 'Continue from where you left off.',
      projectDir: c.cwd,
      sessionPolicy: 'session',
      sessionId: SID,
      // It was still planning: the plan comes to you before anything runs.
      plan: true,
      review: true,
      execMode: 'auto',
      model: 'opus',
      isolate: false,
    })
    expect(job.takeoverAt).not.toBeNull()
    expect(h.api.view(msg).html).toContain(`Queued #${job.id}`)
    await h.tap(`w:${SID}:c`, msg)
    expect(h.store.queued()).toHaveLength(1)
    expect(h.api.answers.at(-1)?.text).toBe(`Already queued as #${job.id}.`)
  })

  test('Follow up… on that notice sends your own prompt into the chat', async () => {
    const h = await paired()
    const c = chat(h)
    h.chatList.push(c)
    await h.bridge.notify({ type: 'session_limit', chat: c, where: 'VS Code', at: null })
    await press(h, h.api.last().id, 'Follow up…')
    expect(h.api.view(h.api.last().id).html).toContain('Now send the prompt')
    await h.say('Also write the docs')
    const id = h.api.last().id
    expect(h.api.view(id).html).toContain('continues “Claude Code prompt queue optimizer”')
    await press(h, id, 'Queue')
    expect(h.store.queued()[0]).toMatchObject({ prompt: 'Also write the docs', sessionPolicy: 'session', sessionId: SID, projectDir: c.cwd })
    expect(h.store.queued()[0]!.takeoverAt).not.toBeNull()
  })

  test('Take over on a job waiting for a chat that is open in VS Code', async () => {
    const h = await paired()
    h.setHolders([{ pid: 4321, sessionId: SID, entrypoint: 'claude-vscode', kind: 'interactive', status: 'idle', startedAt: h.now() - 60_000 }])
    const job = h.runner.enqueue({
      projectDir: join(h.root, 'beta'),
      prompt: 'next step',
      plan: false,
      review: false,
      execMode: 'auto',
      model: 'haiku',
      effort: 'low',
      sessionPolicy: 'session',
      sessionId: SID,
      source: 'cli',
    })
    await h.runner.tick()
    await Bun.sleep(0)
    const msg = h.api.sent.find(m => m.html.includes(`#${job.id} is waiting`))!
    expect(msg.html).toContain('its chat is open in VS Code')
    await press(h, msg.id, 'Take over')
    expect(h.killed).toEqual([4321])
    expect(h.store.getJob(job.id)!.status).toBe('running')
    expect(h.api.view(msg.id).html).toContain('took the conversation over from VS Code')
  })

  test("a chat in VS Code that will continue at the reset: Don't continue cancels it", async () => {
    const h = await paired()
    const c = chat(h, { limit: { text: 'resets 4:55am', at: h.now() - 60_000 } })
    h.chatList.push(c)
    const due = h.now() + 3_600_000
    h.store.putWatch({ sessionId: SID, cwd: c.cwd, title: c.title, where: 'VS Code', stopAt: h.now() - 60_000, dueAt: due, state: 'waiting', sentAt: null, jobId: null, updatedAt: h.now() })
    await h.bridge.notify({ type: 'session_limit', chat: c, where: 'VS Code', at: due - 180_000, window: 'five_hour', autoAt: due })
    const msg = h.api.last().id
    expect(h.api.view(msg).html).toContain("I'll tell it to continue, so it carries on in VS Code")
    await press(h, msg, 'Don’t continue')
    expect(h.store.getWatch(SID)!.state).toBe('cancelled')
    expect(h.api.view(msg).html).toContain("OK, it won't be continued.")
  })

  test('Continue here instead hands a waiting chat to the queue now', async () => {
    const h = await paired()
    const c = chat(h)
    h.chatList.push(c)
    h.store.putWatch({ sessionId: SID, cwd: c.cwd, title: c.title, where: 'VS Code', stopAt: h.now(), dueAt: h.now() + 60_000, state: 'waiting', sentAt: null, jobId: null, updatedAt: h.now() })
    await h.bridge.notify({ type: 'session_limit', chat: c, where: 'VS Code', at: h.now(), autoAt: h.now() + 60_000 })
    await press(h, h.api.last().id, 'Continue here instead')
    const job = h.store.queued()[0]!
    expect(job).toMatchObject({ sessionId: SID, prompt: 'Continue from where you left off.' })
    expect(job.takeoverAt).not.toBeNull()
    expect(h.store.getWatch(SID)).toMatchObject({ state: 'handed', jobId: job.id })
  })

  test('Settings turns automatic continue off', async () => {
    const h = await paired()
    await h.say(KEYS.settings)
    const msg = h.api.last().id
    expect(h.api.view(msg).html).toContain('and continue it at the reset')
    await press(h, msg, 'Auto-continue: on')
    expect(h.config().autoContinueChats).toBe(false)
    expect(h.api.view(msg).html).not.toContain('and continue it at the reset')
  })

  test('Settings turns watching your other chats off', async () => {
    const h = await paired()
    await h.say('/settings')
    const msg = h.api.last().id
    expect(h.api.view(msg).html).toContain('Other chats: <b>watched</b>')
    await press(h, msg, 'Watch chats: on')
    expect(h.config().watchSessions).toBe(false)
    expect(h.api.view(msg).html).toContain('Other chats: <b>not watched</b>')
  })

  test('automatic continue follows from watching: off with it, and turning it on watches', async () => {
    const h = await paired()
    await h.say('/settings')
    const msg = h.api.last().id
    expect(labels(h, msg)).toContain('Auto-continue: on')
    await press(h, msg, 'Watch chats: on')
    // Nothing is watched, so there is nothing to continue: it's off, and stays where it was.
    expect(labels(h, msg)).toContain('Auto-continue: off')
    expect(h.config().autoContinueChats).toBe(false)
    // Watching again doesn't turn it back on by itself.
    await press(h, msg, 'Watch chats: off')
    expect(h.config().watchSessions).toBe(true)
    expect(h.config().autoContinueChats).toBe(false)
    await press(h, msg, 'Watch chats: on')
    // Turning it on watches (as before).
    await press(h, msg, 'Auto-continue: off')
    expect(h.config()).toMatchObject({ watchSessions: true, autoContinueChats: true })
  })
})

describe('every session from your phone', () => {
  const SID = 'dddddddd-1111-2222-3333-444444444444'
  const chat = (h: Harness, over: Partial<Chat> = {}): Chat => ({
    sessionId: SID,
    cwd: join(h.root, 'beta'),
    title: 'Dark mode for settings',
    lastPrompt: 'Add a dark mode toggle',
    lastReply: 'Added the toggle to the settings page.',
    updatedAt: h.now() - 600_000,
    model: 'claude-sonnet-5-5',
    permissionMode: 'auto',
    limit: null,
    where: null,
    busy: false,
    running: false,
    ...over,
  })

  test('Chats → open one → Write here: what you type goes into that chat, in order, until you leave', async () => {
    const h = await paired()
    h.chatList.push(chat(h), chat(h, { sessionId: 'eeeeeeee-1111-2222-3333-444444444444', title: 'Older chat', where: 'VS Code' }))
    await h.say(KEYS.chats)
    const list = h.api.last().id
    expect(h.api.view(list).html).toContain('Dark mode for settings')
    expect(h.api.view(list).html).toContain('beta · ')
    await h.tap(choice(h.api.view(list), 'Dark mode for settings'), list)
    expect(h.api.view(list).html).toContain('<b>Claude:</b>')
    expect(h.api.view(list).html).toContain('Added the toggle to the settings page.')
    await press(h, list, 'Write here')
    expect(h.api.last().html).toContain('You\'re in “Dark mode for settings”')
    // Only the first key under the text box changes: it leaves the chat.
    expect(h.api.last().markup).toMatchObject({
      keyboard: [[{ text: KEYS.leave }, { text: 'Status' }, { text: 'Queue' }], [{ text: 'Tasks' }, { text: 'Chats' }, { text: 'Computer' }], [{ text: 'Settings' }, { text: 'Help' }]],
      input_field_placeholder: 'Write to “Dark mode for settings”',
    })

    await h.say('Now add a test for the toggle')
    await h.say('And mention it in the README')
    expect(h.api.last().html).toContain('Sent to “Dark mode for settings” as #')
    expect(h.store.queued().map(j => [j.prompt, j.sessionId, j.sessionPolicy, j.model])).toEqual([
      ['Now add a test for the toggle', SID, 'session', 'sonnet'],
      ['And mention it in the README', SID, 'session', 'sonnet'],
    ])
    expect(h.store.queued()[0]!.takeoverAt).toBeNull() // not open anywhere: just resumed

    await h.say(KEYS.leave)
    expect(h.api.last().html).toContain('Left “Dark mode for settings”')
    expect(h.api.last().markup).toMatchObject({ keyboard: [[{ text: KEYS.newTask }, { text: 'Status' }, { text: 'Queue' }], expect.anything(), expect.anything()] })
    await h.say('Something new')
    expect(h.api.last().html).toContain('Something new') // a new task card again
    expect(h.store.queued()).toHaveLength(2)
  })

  test('inside a chat, a photo or screenshot goes into that chat; an album goes in as one message', async () => {
    const h = await paired()
    h.chatList.push(chat(h))
    h.store.kvSet('telegram.focus', { sessionId: SID, title: 'Dark mode for settings' })
    await h.sendFile('shot1', 'screenshot.png', 'png bytes', 'The button is misaligned here')
    expect(h.api.last().html).toContain('Sent to “Dark mode for settings” as #')
    const first = h.store.queued()[0]!
    expect([first.prompt, first.sessionId, first.attachments?.length]).toEqual(['The button is misaligned here', SID, 1])
    expect(readFileSync(first.attachments![0]!, 'utf8')).toBe('png bytes')
    // No card was made for it.
    expect(h.api.sent.some(m => m.html.includes('attached</b>'))).toBe(false)

    // Two photos sent together: gathered, then one message with both.
    await h.sendFile('a1', 'one.png', 'one', undefined, 'album-1')
    await h.sendFile('a2', 'two.png', 'two', 'Both screens', 'album-1')
    expect(h.store.queued()).toHaveLength(1)
    h.later.forEach(run => run())
    await Bun.sleep(0)
    const album = h.store.queued()[1]!
    expect([album.prompt, album.attachments?.length]).toEqual(['Both screens', 2])
  })

  test('a screenshot into the chat the queue is running is typed in, with where to read it', async () => {
    const h = await paired()
    const job = await running(h)
    h.chatList.push(chat(h, { sessionId: job.sessionId!, running: true }))
    h.store.kvSet('telegram.focus', { sessionId: job.sessionId, title: 'Dark mode for settings' })
    await h.sendFile('s', 'screen.png', 'png', undefined)
    const typed = h.tmux.windows.get(windowName(job.id))!.input.find(x => x.startsWith('text:'))!
    expect(typed).toContain('Have a look at this.')
    expect(typed).toContain('Attached (read it):')
    expect(typed).toContain('screen.png')
  })

  test('a chat open in VS Code: your message takes it over', async () => {
    const h = await paired()
    h.chatList.push(chat(h, { where: 'VS Code' }))
    await h.say('/chats')
    await h.tap(choice(h.api.view(h.api.last().id), 'Dark mode'), h.api.last().id)
    await press(h, h.api.last().id, 'Write here')
    expect(h.api.last().html).toContain("It's open in VS Code")
    await h.say('Keep going')
    expect(h.api.last().html).toContain('it closes there first')
    expect(h.store.queued()[0]!.takeoverAt).not.toBeNull()
  })

  test('the chat the queue is running: your message is typed straight into it', async () => {
    const h = await paired()
    const job = await running(h)
    h.chatList.push(chat(h, { sessionId: job.sessionId!, running: true }))
    h.store.kvSet('telegram.focus', { sessionId: job.sessionId, title: 'Dark mode for settings' })
    await h.say('also handle the system theme')
    expect(h.tmux.windows.get(windowName(job.id))!.input).toEqual(['text:also handle the system theme', 'Enter'])
    expect(h.api.last().html).toContain(`Typed into “Dark mode for settings” (#${job.id})`)
  })

  test('Type and Keys reach the running task from its screen; the keypad opens on the screen itself', async () => {
    const h = await paired()
    const job = await running(h)
    await h.say('/peek')
    const screen = h.api.last().id
    expect(kb(h, screen).map(r => r.map(b => b.text))).toEqual([['Refresh', 'Type', 'Keys'], ['Stop', 'Kill']])
    await press(h, screen, 'Type')
    await h.say('yes, use the second option')
    expect(h.tmux.windows.get(windowName(job.id))!.input).toEqual(['text:yes, use the second option', 'Enter'])
    await press(h, screen, 'Keys')
    expect(kb(h, screen).map(r => r.map(b => b.text))).toEqual([
      ['1', '2', '3'],
      ['Enter', 'Esc', 'Tab'],
      ['Up', 'Down', 'Shift-Tab'],
      ['Refresh', 'Type', '• Keys'],
      ['Stop', 'Kill'],
    ])
    await press(h, screen, 'Enter')
    h.tmux.windows.get(windowName(job.id))!.screen = 'Picked the second option'
    await press(h, screen, 'Down')
    expect(h.tmux.windows.get(windowName(job.id))!.input.slice(-2)).toEqual(['Enter', 'Down'])
    // The screen shows again, with what the key did, and the keypad stays open.
    expect(h.api.view(screen).html).toContain('Picked the second option')
    expect(labels(h, screen)).toContain('• Keys')
  })

  test("Claude's long final answer arrives in full: a few messages, or a file", async () => {
    const h = await paired()
    const para = 'word '.repeat(150).trim()
    const medium = Array.from({ length: 8 }, (_, i) => `Part ${i + 1}: ${para}`).join('\n\n')
    await h.bridge.notify({ type: 'done', job: { id: 9, projectDir: join(h.root, 'beta'), lastMessage: medium, startedAt: h.now(), finishedAt: h.now(), branch: null } as Job, diff: null, next: null })
    const sent = h.api.sent.slice(-3)
    expect(sent[0]!.html).toStartWith('<b>#9 done</b>')
    expect(sent[1]!.html).toContain('Part 1 of 2')
    expect(sent[2]!.html).toContain('Part 2 of 2')
    expect(sent[2]!.html).toContain('Part 8')
    // The parts arrive quietly; Follow up comes after the whole answer.
    expect(sent.map(m => m.silent)).toEqual([undefined, true, true])
    expect(JSON.stringify(sent[2]!.markup)).toContain('Follow up')
    const huge = 'x'.repeat(20_000)
    await h.bridge.notify({ type: 'done', job: { id: 10, projectDir: join(h.root, 'beta'), lastMessage: huge, startedAt: h.now(), finishedAt: h.now(), branch: null } as Job, diff: null, next: null })
    expect(h.api.documents).toEqual([{ chat: OWNER, filename: 'answer-10.md', content: huge }])
  })

  test('notices sent while Telegram is unreachable arrive later, in order', async () => {
    const h = await paired()
    h.api.down = true
    await h.bridge.notify({ type: 'empty' })
    await h.bridge.notify({ type: 'setup_warning', message: 'Full Disk Access is missing' })
    const before = h.api.sent.length
    h.api.down = false
    await h.bridge.flushOutbox()
    expect(h.api.sent.slice(before).map(m => m.html)).toEqual(['Queue empty.', 'Full Disk Access is missing'])
    await h.bridge.flushOutbox()
    expect(h.api.sent.length).toBe(before + 2)
  })
})

describe('reading and answering on a phone', () => {
  const longDescription = 'The Linux build runs inside WSL2 unchanged, so Windows works from day one; a native engine can come later without changing anything people already set up.'

  test('Settings → Project folders: browse to a folder, go up, turn pages, use a shortcut, add another, remove one', async () => {
    const h = await paired()
    // Start with one folder inside the tree, so browsing opens at the tree's top.
    h.config().folders.roots = [join(h.root, 'beta')]
    await h.say('/settings')
    const settings = h.api.last().id
    await h.tap(button(h.api.view(settings).keyboard, 'Project folders'), settings)
    expect(h.api.view(settings).html).toContain('~/beta')
    // The last folder can't be removed.
    await h.tap('g:pf:r:0', settings)
    expect(h.api.view(settings).html).toContain('Keep at least one folder')

    // Change folder: browse from the folder's neighbours, open one, go down, use it.
    await h.tap(button(h.api.view(settings).keyboard, 'Change folder'), settings)
    let view = h.api.view(settings)
    expect(view.html).toContain('Choose the project folder')
    expect(view.html).toContain('You are in: <b>~</b>')
    expect(view.html).toContain('<b>1.</b> alpha')
    expect(view.html).toContain('(a git project)')
    expect(view.html).toContain('Shortcuts')
    expect(view.keyboard.flat().map(b => b.text)).toEqual(expect.arrayContaining(['Up', 'Use this folder', 'Shortcut a', 'Send a folder', 'Back']))
    await h.tap(choice(view, 'gamma-web'), settings)
    view = h.api.view(settings)
    expect(view.html).toContain('You are in: <b>~/gamma-web</b>')
    expect(view.html).not.toContain('Shortcuts') // only on the first screen
    await h.tap(choice(view, 'web'), settings)
    await h.tap(button(h.api.view(settings).keyboard, 'Use this folder'), settings)
    expect(h.config().folders.roots).toEqual([join(h.root, 'gamma-web', 'web')])
    expect(h.api.view(settings).html).toContain('Claude now works in ~/gamma-web/web.')

    // Up goes back out, one level at a time.
    // Change folder opens next to the one in use (inside gamma-web, beside web), and Up goes out of it.
    await h.tap(button(h.api.view(settings).keyboard, 'Change folder'), settings)
    expect(h.api.view(settings).html).toContain('You are in: <b>~/gamma-web</b>')
    await h.tap(button(h.api.view(settings).keyboard, 'Up'), settings)
    expect(h.api.view(settings).html).toContain('You are in: <b>~</b>')

    // A shortcut chooses it at once.
    await h.tap('g:pf', settings)
    await h.tap(button(h.api.view(settings).keyboard, 'Change folder'), settings)
    expect(h.api.view(settings).html).toContain('Shortcuts')
    await h.tap(button(h.api.view(settings).keyboard, 'Shortcut a'), settings)
    expect(h.config().folders.roots).toEqual([join(h.root, 'beta')])

    // Add another: browsing starts at the top of the tree; a folder inside one in use is covered.
    await h.tap(button(h.api.view(settings).keyboard, 'Add another'), settings)
    expect(h.api.view(settings).html).toContain('Add another project folder')
    await h.tap(choice(h.api.view(settings), 'beta'), settings)
    await h.tap(button(h.api.view(settings).keyboard, 'Use this folder'), settings)
    expect(h.api.view(settings).html).toContain('is already covered')
    await h.tap(button(h.api.view(settings).keyboard, 'Add another'), settings)
    await h.tap(choice(h.api.view(settings), 'alpha'), settings)
    await h.tap(button(h.api.view(settings).keyboard, 'Use this folder'), settings)
    expect(h.config().folders.roots).toEqual([join(h.root, 'beta'), join(h.root, 'alpha')])
    expect(h.api.view(settings).html).toContain('Added ~/alpha.')

    // A folder typed in (a path starts with /, which is not a command here), and one that isn't a folder.
    await h.tap(button(h.api.view(settings).keyboard, 'Add another'), settings)
    await h.tap('g:pf:t:a', settings)
    await h.say('/definitely/not/here')
    expect(h.api.last().html).toContain("isn't a folder")
    await h.say(join(h.root, 'gamma-web'))
    expect(h.api.last().html).toContain('Added ~/gamma-web.')
    expect(h.config().folders.roots).toEqual([join(h.root, 'beta'), join(h.root, 'alpha'), join(h.root, 'gamma-web')])

    // Stop using the second one.
    await h.tap('g:pf', settings)
    await h.tap('g:pf:r:1', settings)
    expect(h.config().folders.roots).toEqual([join(h.root, 'beta'), join(h.root, 'gamma-web')])
    expect(h.api.view(settings).html).toContain('Stopped using ~/alpha')
  })

  test('the top of a disk is not a project folder; pages turn when there are many folders', async () => {
    const h = await paired()
    for (let i = 0; i < 11; i++) mkdirSync(join(h.root, 'zz', `f${String(i).padStart(2, '0')}`), { recursive: true })
    h.config().folders.roots = [join(h.root, 'zz', 'f00')]
    await h.say('/settings')
    const settings = h.api.last().id
    await h.tap('g:pf', settings)
    await h.tap(button(h.api.view(settings).keyboard, 'Change folder'), settings)
    // Opens in zz (the chosen folder's neighbours): 11 folders, 8 to a page.
    expect(h.api.view(settings).html).toContain('page 1 of 2')
    expect(h.api.view(settings).keyboard.flat().map(b => b.text)).toContain('Next')
    expect(h.api.view(settings).keyboard.flat().map(b => b.text)).not.toContain('Previous')
    await h.tap(button(h.api.view(settings).keyboard, 'Next'), settings)
    expect(h.api.view(settings).html).toContain('page 2 of 2')
    expect(h.api.view(settings).html).toContain('<b>3.</b> f10')
    await h.tap(button(h.api.view(settings).keyboard, 'Previous'), settings)
    expect(h.api.view(settings).html).toContain('page 1 of 2')
  })

  test('a typed answer to an earlier question brings the next one down to where you are, with its buttons', async () => {
    const h = await paired()
    const job = await running(h)
    const reply = h.runner.onHook('PreToolUse', job.id, {
      tool_name: 'AskUserQuestion',
      tool_input: {
        questions: [
          { question: 'Where should the remote code live?', header: 'Remote code', options: [{ label: 'A private repo' }, { label: 'Just delete it' }] },
          { question: 'What should happen to the history?', header: 'History', options: [{ label: 'Rewrite it' }, { label: 'Keep the history' }] },
        ],
      },
    })
    await Bun.sleep(0)
    const first = h.api.last().id
    await h.tap(choice(h.api.view(first), 'A private repo'), first)
    expect(h.api.view(first).html).toContain('2 of 2')
    // Back to the first question, and a typed answer to it.
    await press(h, first, 'Back')
    await press(h, first, 'Type an answer')
    await h.say('keep it in the repo, unmentioned')
    // The second question is the newest message, with its buttons; the old one has none.
    const sent = h.api.sent.filter(m => m.html.includes('What should happen to the history?'))
    const below = sent.at(-1)!
    expect(below.id).not.toBe(first)
    expect(h.api.view(below.id).keyboard.flat().map(b => b.text)).toEqual(expect.arrayContaining(['1', '2']))
    expect(h.api.view(first).keyboard).toEqual([])
    expect(h.api.last().html).toContain('Question 2 of 2 is below')
    await h.tap(choice(h.api.view(below.id), 'Keep the history'), below.id)
    expect(await reply).toMatchObject({
      hookSpecificOutput: {
        permissionDecisionReason:
          'The user is away from the keyboard and answered from their phone: "Where should the remote code live?" → keep it in the repo, unmentioned; "What should happen to the history?" → Keep the history',
      },
    })
  })

  test("Claude's questions come one at a time, in full; multi-select ticks; a typed answer goes to its own question", async () => {
    const h = await paired()
    const job = await running(h)
    const reply = h.runner.onHook('PreToolUse', job.id, {
      tool_name: 'AskUserQuestion',
      tool_input: {
        questions: [
          { question: 'How should the engine run on Windows?', header: 'Windows', options: [{ label: 'Native Windows now' }, { label: 'WSL2 first (Recommended)', description: longDescription }] },
          { question: 'Which platforms first?', multiSelect: true, options: [{ label: 'iPhone' }, { label: 'Android' }, { label: 'Desktop' }] },
          { question: 'What should the relay be called?', options: [{ label: 'relay' }, { label: 'bridge' }] },
        ],
      },
    })
    await Bun.sleep(0)
    const msg = h.api.last()
    let view = h.api.view(msg.id)
    expect(view.html).toContain('#' + job.id + ' asks</b> · Windows · 1 of 3')
    expect(view.html).toContain(longDescription) // in full, not cut at 120 characters
    // The options are numbered in the message, in full; the buttons are only the numbers.
    expect(view.html).toContain('<b>1.</b> <b>Native Windows now</b>')
    expect(view.html).toContain('<b>2.</b> <b>WSL2 first (Recommended)</b>')
    expect(view.keyboard.map(r => r.map(b => b.text))).toEqual([['1', '2'], ['Type an answer']])

    await h.tap(choice(view, 'WSL2'), msg.id)
    view = h.api.view(msg.id)
    expect(view.html).toContain('2 of 3')
    expect(view.keyboard[0]!.map(b => b.text)).toEqual(['1', '2', '3'])
    expect(view.keyboard[1]![0]!.text).toBe('Done')

    // A tap on the first question's old button changes nothing.
    await h.tap(`o:${h.store.pendingApprovals()[0]!.code}:0.0`, msg.id)
    expect(h.api.answers.at(-1)!.text).toBe('That question has moved on.')

    await h.tap(choice(view, 'iPhone'), msg.id)
    await h.tap(choice(h.api.view(msg.id), 'Desktop'), msg.id)
    view = h.api.view(msg.id)
    expect(view.keyboard[0]!.map(b => b.text)).toEqual(['✓ 1', '2', '✓ 3'])
    expect(view.keyboard[1]![0]!.text).toBe('Done (2 picked)')

    // Back and forward again keeps what was picked.
    await press(h, msg.id, 'Back')
    expect(h.api.view(msg.id).keyboard[0]!.map(b => b.text)).toEqual(['1', '✓ 2'])
    await h.tap(choice(h.api.view(msg.id), 'WSL2'), msg.id)
    await h.tap(choice(h.api.view(msg.id), 'iPhone'), msg.id)
    await h.tap(choice(h.api.view(msg.id), 'Desktop'), msg.id)
    await h.tap(button(h.api.view(msg.id).keyboard, /^Done/), msg.id)
    expect(h.api.view(msg.id).html).toContain('3 of 3')

    await press(h, msg.id, 'Type an answer')
    expect(h.api.last().html).toContain('What should the relay be called?')
    expect(h.api.last().markup).toMatchObject({ force_reply: true, input_field_placeholder: 'Your answer' })
    await h.say('the hub')
    expect(await reply).toMatchObject({
      hookSpecificOutput: {
        permissionDecisionReason:
          'The user is away from the keyboard and answered from their phone: ' +
          '"How should the engine run on Windows?" → WSL2 first (Recommended); "Which platforms first?" → iPhone, Desktop; "What should the relay be called?" → the hub',
      },
    })
    view = h.api.view(msg.id)
    expect(view.html).toContain('asked</b> · answered')
    expect(view.html).toContain('<b>Which platforms first?</b>\n→ iPhone, Desktop')
    expect(view.html).toContain('→ “the hub”')
    expect(view.keyboard).toEqual([])
  })

  test('a long plan to review arrives whole, rendered, with Approve after the last part', async () => {
    const h = await paired()
    const job = await running(h)
    const section = (n: number) => `## Step ${n}\n\n${'- **Do** the `thing` carefully and check it twice.\n'.repeat(20)}`
    const plan = Array.from({ length: 8 }, (_, i) => section(i + 1)).join('\n')
    expect(plan.length).toBeGreaterThan(8000)
    h.store.updateJob(job.id, { planText: plan })
    h.store.addApproval('rvwab', job.id, 'review', null, h.now())
    const before = h.api.sent.length
    await h.bridge.notify({ type: 'plan_review', job: h.store.getJob(job.id)!, code: 'rvwab' })
    const sent = h.api.sent.slice(before)
    expect(sent.length).toBeGreaterThan(2)
    expect(sent[0]!.html).toContain('plan ready for your review')
    const all = sent.map(m => m.html).join('\n')
    for (let n = 1; n <= 8; n++) expect(all).toContain(`<b>Step ${n}</b>`)
    expect(all).toContain('• <b>Do</b> the <code>thing</code>')
    expect(all).not.toContain('##')
    // Only the last part has the buttons.
    expect(sent.slice(0, -1).every(m => !m.markup)).toBe(true)
    const last = sent.at(-1)!
    expect(labels(h, last.id)).toEqual(['Approve', 'Ask for changes', 'Approve, then accept edits', 'Approve, then no prompts'])
    await press(h, last.id, 'Approve')
    expect(h.store.getApproval('rvwab')!.status).toBe('allowed')
  })

  test("news that needs nothing from you is silent, and a task's card follows it to the end", async () => {
    const h = await paired()
    const job = await running(h)
    await Bun.sleep(0)
    const card = h.api.sent.find(m => m.html.includes(`#${job.id} started`))!
    expect(card.silent).toBe(true)
    expect(card.html).toContain('No plan · Auto · Sonnet, High')
    const before = h.api.sent.length
    h.store.updateJob(job.id, { planText: '1. Do it\n2. Check it' })
    await h.bridge.notify({ type: 'plan_approved', job: h.store.getJob(job.id)!, choice: 'auto mode' })
    // The plan goes on the card instead of a message of its own.
    expect(h.api.sent.length).toBe(before)
    let view = h.api.view(card.id)
    expect(view.html).toContain('Plan approved (auto mode)')
    expect(view.keyboard.map(r => r.map(b => b.text))).toEqual([['Screen', 'Stop', 'Kill'], ['Full plan']])

    await press(h, card.id, 'Full plan')
    expect(h.api.last().html).toContain('1. Do it')

    h.store.updateJob(job.id, { status: 'done', finishedAt: h.now() + 60_000, startedAt: h.now() })
    await h.bridge.tick()
    view = h.api.view(card.id)
    expect(view.html).toContain('<b>Done</b> in 1m')
    expect(view.keyboard.flat().map(b => b.text)).toEqual(['Full plan'])
  })

  test('a request answered elsewhere or timed out loses its buttons', async () => {
    const h = await paired()
    const job = await running(h)
    void h.runner.onHook('PermissionRequest', job.id, { tool_name: 'Bash', tool_input: { command: 'npm test' } })
    await Bun.sleep(0)
    const msg = h.api.last()
    expect(h.api.view(msg.id).keyboard.length).toBeGreaterThan(0)
    const code = h.store.pendingApprovals()[0]!.code
    h.store.resolveApproval(code, 'expired', null, h.now())
    await h.bridge.tick()
    const view = h.api.view(msg.id)
    expect(view.html).toContain("Expired: Claude was told you're away.")
    expect(view.keyboard).toEqual([])
  })

  test('Status shows what waits on you, with its buttons, and the limits', async () => {
    const h = await paired()
    const job = await running(h)
    const decision = h.runner.onHook('PermissionRequest', job.id, { tool_name: 'Bash', tool_input: { command: 'rm -rf build' } })
    await Bun.sleep(0)
    const notice = h.api.last()
    h.store.kvSet('limits', { fiveHour: { usedPct: 62, resetsAt: h.now() + 3_600_000 } })
    await h.say(KEYS.status)
    const status = h.api.last()
    let view = h.api.view(status.id)
    expect(view.html).toContain(`<b>#${job.id}</b> · beta`)
    expect(view.html).toContain('<b>Waiting on you</b>')
    expect(view.html).toContain('▓▓▓▓▓▓░░░░</code> 62%')
    expect(view.keyboard.map(r => r.map(b => b.text))).toEqual([
      [`Allow #${job.id}`, `Deny #${job.id}`],
      [`Screen #${job.id}`, `Stop #${job.id}`, `Kill #${job.id}`],
      ['Refresh', 'Pause'],
    ])
    await press(h, status.id, `Allow #${job.id}`)
    expect(await decision).toEqual({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } })
    // The status refreshes in place; the request's own message is settled.
    view = h.api.view(status.id)
    expect(view.html).not.toContain('Waiting on you')
    expect(labels(h, status.id)).toContain('Refresh')
    expect(h.api.view(notice.id).keyboard).toEqual([])
    expect(h.api.view(notice.id).html).toContain('Approved')
  })

  test('formatting Telegram refuses goes out as plain text instead of getting lost', async () => {
    const h = await paired()
    h.api.refuse = html => (html.includes('<b>') ? "can't parse entities: unsupported start tag" : null)
    await h.bridge.notify({ type: 'setup_warning', message: 'plain is fine' })
    await h.bridge.notify({ type: 'limit', job: { id: 3, projectDir: join(h.root, 'beta') } as Job, at: null })
    const sent = h.api.last()
    expect(sent.html).not.toContain('<b>')
    expect(sent.html).toContain('#3 hit the')
  })
})

describe('plan with one model and effort, work with another', () => {
  test('plan at max, work at low: in the Model tab, on the card, the task and the next card', async () => {
    const h = await paired()
    const id = await card(h)
    await press(h, id, 'How')
    await press(h, id, 'Plan first')
    await press(h, id, 'Model')
    let view = h.api.view(id)
    expect(view.html).toContain('Plan: <b>Sonnet · High</b>')
    expect(view.html).toContain('Work: <b>same as the plan</b>')
    // Plan or Work picks what the model and effort buttons set; the plan first.
    expect(view.keyboard[0]!.map(b => b.text)).toEqual(['• Plan', 'Work'])
    await press(h, id, 'Max')
    await press(h, id, 'Work')
    expect(h.api.view(id).keyboard[0]!.map(b => b.text)).toEqual(['Plan', '• Work'])
    await press(h, id, 'Low')
    view = h.api.view(id)
    expect(view.html).toContain('Plan: <b>Sonnet · Max</b>')
    expect(view.html).toContain('Work: <b>Sonnet · Low</b>')
    // The work's own choice is ticked, and the Work side stays open.
    expect(labels(h, id)).toEqual(expect.arrayContaining(['✓ Sonnet', '✓ Low', '• Work']))
    await press(h, id, 'Queue')
    expect(h.store.queued()[0]).toMatchObject({ plan: true, effort: 'max', workEffort: 'low', workModel: null })
    expect(h.api.view(id).html).toContain('Plan first · Auto · Sonnet, Max → Sonnet, Low')
    await h.say('another')
    expect(h.api.view(h.api.last().id).html).toContain('Work: <b>Sonnet · Low</b>')
  })

  test('plan with Opus, work with Haiku; the same effort for both', async () => {
    const h = await paired()
    const id = await card(h)
    // New tasks plan first by default: the model has two sides.
    await press(h, id, 'Model')
    await press(h, id, 'Opus')
    await press(h, id, 'Work')
    await press(h, id, 'Haiku')
    expect(h.api.view(id).html).toContain('Plan: <b>Opus · High</b>')
    expect(h.api.view(id).html).toContain('Work: <b>Haiku · High</b>')
    await press(h, id, 'Queue')
    expect(h.store.queued().at(-1)).toMatchObject({ model: 'opus', workModel: 'haiku', plan: true, workEffort: null })
  })

  test('a family shows its versions; an older one is queued as exactly that, for the plan and the work', async () => {
    setDetectedModels([
      { value: 'opus', name: 'Opus 5.6' },
      { value: 'sonnet', name: 'Sonnet 5.6' },
      { value: 'claude-opus-5-5', name: 'Opus 5.5' },
      { value: 'claude-sonnet-5-5', name: 'Sonnet 5.5' },
      { value: 'claude-opus-4-8', name: 'Opus 4.8' },
    ])
    try {
      const h = await paired()
      const id = await card(h)
      await press(h, id, 'Model')
      await press(h, id, 'Opus')
      expect(labels(h, id)).toEqual(expect.arrayContaining(['✓ Opus', 'Sonnet', '✓ 5.6', '5.5', '4.8']))
      expect(h.api.view(id).html).toContain('Plan: <b>Opus 5.6 · High</b>')
      await press(h, id, '5.5')
      expect(labels(h, id)).toEqual(expect.arrayContaining(['✓ Opus', '5.6', '✓ 5.5']))
      // A tap on the family it's already in keeps the version.
      await press(h, id, '✓ Opus')
      expect(h.api.view(id).html).toContain('Plan: <b>Opus 5.5 · High</b>')
      await press(h, id, 'Work')
      await press(h, id, 'Sonnet')
      await press(h, id, '5.5')
      expect(h.api.view(id).html).toContain('Work: <b>Sonnet 5.5 · High</b>')
      await press(h, id, 'Queue')
      expect(h.store.queued().at(-1)).toMatchObject({ model: 'claude-opus-5-5', workModel: 'claude-sonnet-5-5' })
    } finally {
      setDetectedModels(null)
    }
  })

  test('with no plan, Model says how to get one, and has one model and effort', async () => {
    const h = await paired()
    const id = await card(h)
    await press(h, id, 'How')
    await press(h, id, 'Just do it')
    await press(h, id, 'Model')
    expect(h.api.view(id).html).toContain('pick Plan first in How')
    expect(labels(h, id)).not.toContain('Work')
  })

  test('typed efforts can split too: max>medium', async () => {
    const h = await paired()
    await h.say(`q ${h.root}/alpha plan max>medium: Rework the importer`)
    const id = h.api.last().id
    expect(h.api.view(id).html).toContain('Plan: <b>Sonnet · Max</b>')
    expect(h.api.view(id).html).toContain('Work: <b>Sonnet · Medium</b>')
  })
})

describe('the queue from Telegram', () => {
  test('pick a task by its number; Move, Hold and Release it; Clear asks on its own button', async () => {
    const h = await paired()
    const ids = ['one', 'two', 'three'].map(prompt => h.runner.enqueue({ projectDir: h.root, prompt, plan: false, review: false, execMode: 'auto', model: 'haiku', effort: 'low', sessionPolicy: 'new', source: 'test' }).id)
    await h.say('/queue')
    const msg = h.api.last().id
    const rows = () => kb(h, msg).map(r => r.map(b => b.text))
    // Numbers only, until one is picked.
    expect(rows()).toEqual([['1', '2', '3'], ['Refresh', 'Pause', 'Clear']])
    await h.tap(choice(h.api.view(msg), `#${ids[2]}</b>`), msg)
    expect(rows()).toEqual([['1', '2', '✓ 3'], ['Move up', 'Move down', 'Run next'], ['Hold', 'Change', 'Remove'], ['Refresh', 'Pause', 'Clear']])
    await press(h, msg, 'Move up')
    expect(h.store.queued().map(j => j.id)).toEqual([ids[0]!, ids[2]!, ids[1]!])
    // It stays picked as it moves.
    expect(rows()[0]).toEqual(['1', '✓ 2', '3'])
    await h.tap(choice(h.api.view(msg), `#${ids[0]}</b>`), msg)
    await press(h, msg, 'Hold')
    expect(h.store.getJob(ids[0]!)!.onHold).toBe(true)
    expect(h.api.view(msg).html).toContain('on hold')
    await press(h, msg, 'Release')
    expect(h.store.getJob(ids[0]!)!.onHold).toBe(false)
    // Tapping the picked number again puts its buttons away.
    await h.tap(choice(h.api.view(msg), `#${ids[0]}</b>`), msg)
    expect(rows()).toEqual([['1', '2', '3'], ['Refresh', 'Pause', 'Clear']])
    await press(h, msg, 'Clear')
    expect(h.api.answers.at(-1)!.text).toContain('again')
    expect(h.store.queued()).toHaveLength(3)
    expect(rows().at(-1)).toEqual(['Refresh', 'Pause', 'Yes, clear'])
    await press(h, msg, 'Yes, clear')
    expect(h.store.queued()).toHaveLength(0)
    expect(h.api.view(msg).html).toContain('Nothing waiting')
  })

  test('Next on the card: the task goes before everything waiting', async () => {
    const h = await paired()
    h.runner.setPaused(true)
    await press(h, await card(h, 'first'), 'Queue')
    const id = await card(h, 'urgent')
    await press(h, id, 'When')
    await press(h, id, 'Next')
    expect(h.api.view(id).html).toContain('Starts: <b>next, before the others</b>')
    await press(h, id, 'Queue')
    expect(h.store.queued().map(j => j.prompt)).toEqual(['urgent', 'first'])
  })
})

describe('killing a stuck task', () => {
  test('Kill asks on the button itself, then ends the task and says so on the message', async () => {
    const h = await paired()
    const job = await running(h)
    await h.bridge.notify({ type: 'held', job: h.store.getJob(job.id)!, reason: 'no activity for 20m' })
    const msg = h.api.last()
    const kill = button(h.api.view(msg.id).keyboard, /^Kill$/)
    await h.tap(kill, msg.id)
    expect(h.api.answers.at(-1)!.text).toContain('Tap again')
    expect(h.store.getJob(job.id)!.status).toBe('running')
    // The Kill button became its second tap, in the same place.
    expect(labels(h, msg.id)).toEqual(['Screen', 'Continue', `Yes, kill #${job.id}`])
    expect(button(h.api.view(msg.id).keyboard, 'Yes, kill')).toBe(`${kill}!`)
    await press(h, msg.id, `Yes, kill #${job.id}`)
    expect(h.store.getJob(job.id)).toMatchObject({ status: 'cancelled', error: 'Killed by Telegram' })
    expect(h.api.view(msg.id).html).toContain(`Killed #${job.id}`)
    expect(h.api.view(msg.id).keyboard).toEqual([])
    // Its card and the kill itself arrive quietly.
    expect(h.api.sent.some(m => m.html.includes(`#${job.id} killed`) && m.silent)).toBe(true)
  })

  test("on a task's card, Stop turns into Continue in place, and Kill closes the card", async () => {
    const h = await paired()
    const job = await running(h)
    await Bun.sleep(0)
    const card = h.api.sent.find(m => m.html.includes(`#${job.id} started`))!.id
    await press(h, card, 'Stop')
    expect(h.store.getJob(job.id)!.status).toBe('held')
    expect(kb(h, card).map(r => r.map(b => b.text))).toEqual([['Screen', 'Continue', 'Kill']])
    await press(h, card, 'Kill')
    await press(h, card, `Yes, kill #${job.id}`)
    expect(h.store.getJob(job.id)!.status).toBe('cancelled')
    expect(h.api.view(card).html).toContain('<b>Stopped</b>')
    expect(kb(h, card)).toEqual([])
  })

  test('/kill ends the running task; /kill <#> a given one; Status has Kill', async () => {
    const h = await paired()
    const job = await running(h)
    await h.say('/status')
    expect(labels(h, h.api.last().id)).toContain(`Kill #${job.id}`)
    await h.say('/kill 999')
    expect(h.api.last().html).toContain('No task #999.')
    await h.say('/kill')
    expect(h.api.last().html).toContain(`Killed #${job.id}.`)
    expect(h.store.getJob(job.id)!.status).toBe('cancelled')
    await h.say('/kill')
    expect(h.api.last().html).toContain('Nothing is running.')
  })

  test('with the message’s buttons out of reach, a second tap within a few seconds does it', async () => {
    const h = await paired()
    const job = await running(h)
    // A message from before a restart: its buttons aren't known.
    await h.tap(`j:${job.id}:kill`, 1)
    expect(h.store.getJob(job.id)!.status).toBe('running')
    await h.tap(`j:${job.id}:kill`, 1)
    expect(h.store.getJob(job.id)!.status).toBe('cancelled')
  })
})

describe('more than one task at once', () => {
  const spec = (dir: string, prompt: string) => ({ projectDir: dir, prompt, plan: false, review: false, execMode: 'auto' as const, model: 'sonnet', effort: 'low' as const, sessionPolicy: 'new' as const, source: 'test' })
  /** Two tasks running side by side, in different folders. */
  async function both() {
    const h = await paired()
    const a = h.runner.enqueue(spec(join(h.root, 'alpha'), 'Fix the parser'))
    const b = h.runner.enqueue(spec(join(h.root, 'beta'), 'Write the docs'))
    await h.runner.tick()
    await h.runner.tick()
    return { h, a, b }
  }

  test('Status lists every running task, each with its own buttons', async () => {
    const { h, a, b } = await both()
    await h.say('/status')
    const view = h.api.view(h.api.last().id)
    expect(view.html).toContain(`<b>#${a.id}</b>`)
    expect(view.html).toContain(`<b>#${b.id}</b>`)
    const kills = view.keyboard.flat().map(x => x.text).filter(t => t.startsWith('Kill'))
    expect(kills).toEqual([`Kill #${a.id}`, `Kill #${b.id}`])
  })

  test('the screen asks which task, with them numbered; a number shows that one', async () => {
    const { h, a, b } = await both()
    await h.say('/peek')
    const picker = h.api.view(h.api.last().id)
    expect(picker.html).toContain('Whose screen?')
    expect(picker.html).toContain(`<b>1.</b> <b>#${a.id}</b>`)
    expect(picker.html).toContain(`<b>2.</b> <b>#${b.id}</b>`)
    expect(picker.keyboard.flat().map(x => x.text)).toEqual(['1', '2'])
    h.tmux.windows.get(windowName(b.id))!.screen = 'Writing the docs…'
    await h.tap(choice(picker, `#${b.id}`), h.api.last().id)
    const shown = h.api.view(h.api.last().id)
    expect(shown.html).toContain(`<b>#${b.id} screen</b>`)
    expect(shown.html).toContain('Writing the docs')
    // Its buttons are about that task: Stop and Kill name it.
    expect(shown.keyboard.flat().map(x => x.callback_data)).toEqual(expect.arrayContaining([`j:${b.id}:stop`, `j:${b.id}:kill`, `g:peek:${b.id}`]))
  })

  test('/kill with several running asks which, with their numbers; a number then its second tap ends that one only', async () => {
    const { h, a, b } = await both()
    await h.say('/kill')
    const picker = h.api.last().id
    expect(h.api.view(picker).html).toContain('Kill which task?')
    await h.tap(choice(h.api.view(picker), `#${b.id}`), picker)
    expect(h.api.answers.at(-1)!.text).toContain(`Tap again to end #${b.id}`)
    await press(h, picker, `Yes, kill #${b.id}`)
    expect([a.id, b.id].map(id => h.store.getJob(id)!.status)).toEqual(['running', 'cancelled'])
    // With one left, /kill needs no number.
    await h.say('/kill')
    expect(h.store.getJob(a.id)!.status).toBe('cancelled')
  })

  test('the queue says which task each one is after; Settings has no number to set', async () => {
    const { h, a } = await both()
    const c = h.runner.enqueue(spec(join(h.root, 'alpha'), 'Then the tests'))
    await h.say('/queue')
    expect(h.api.view(h.api.last().id).html).toContain(`<b>#${c.id}</b> · <i>after #${a.id}</i>`)
    await h.say('/settings')
    expect(h.api.view(h.api.last().id).html).not.toContain('at once')
  })

  test('a typed message goes to the task you picked', async () => {
    const { h, a, b } = await both()
    for (const j of [a, b]) {
      const sid = h.store.getJob(j.id)!.sessionId!
      await h.runner.onHook('SessionStart', j.id, { session_id: sid, transcript_path: `/t${j.id}.jsonl` })
      await h.runner.onHook('UserPromptSubmit', j.id, { session_id: sid, permission_mode: 'auto' })
    }
    await h.tap(`g:type:${b.id}`, h.api.last().id)
    await h.say('also add a changelog')
    expect(h.tmux.windows.get(windowName(b.id))!.input).toContain('text:also add a changelog')
    expect(h.tmux.windows.get(windowName(a.id))!.input).not.toContain('text:also add a changelog')
  })
})

describe('awake and asleep, from the bot', () => {
  test('the Mac key: stay awake while tasks run, with the lid closed, or for a while; sleep; no apps', async () => {
    const h = await paired({ mac: new FakePower() })
    await h.say('Mac')
    const msg = h.api.last()
    expect(msg.html).toContain('<b>This Mac</b> · sleeps when idle, as usual')
    expect(msg.html).toContain('While tasks run: <b>on</b>')
    expect(msg.html).toContain('cq awake lid on')
    expect(msg.html).not.toMatch(/quit|☰/i)
    expect(kb(h, msg.id).map(r => r.map(b => b.text))).toEqual([
      ['Always reachable: off'],
      ['While tasks run: on', 'Lid closed: off'],
      ['Awake 1h', 'Awake 4h', 'Awake 12h'],
      ['Sleep when done: off', 'Sleep now'],
      ['Refresh', 'Copy the command'],
    ])
    // The setup it needs once at the Mac is a tap away from the clipboard.
    expect(kb(h, msg.id).flat().at(-1)).toEqual({ text: 'Copy the command', copy_text: { text: 'cq awake lid on' } })
    await press(h, msg.id, 'While tasks run: on')
    expect(h.config().keepAwake).toBe(false)
    expect(h.api.view(msg.id).html).toContain('While tasks run: <b>off</b>')
  })

  test('Awake 4h keeps it awake that long, tasks or not; tapping it again stops', async () => {
    const h = await paired({ mac: new FakePower() })
    await h.say('/mac')
    const msg = h.api.last().id
    await press(h, msg, 'Awake 4h')
    expect(h.api.answers.at(-1)!.text).toMatch(/^The Mac stays awake until .+, tasks or not\.$/)
    expect(h.api.view(msg).html).toMatch(/<b>This Mac<\/b> · awake until /)
    expect(h.api.view(msg).html).toContain('For a while: <b>until ')
    expect(kb(h, msg)[2]!.map(b => b.text)).toEqual(['Awake 1h', '✓ Awake 4h', 'Awake 12h'])
    await press(h, msg, 'Awake 4h')
    expect(h.api.view(msg).html).toContain('For a while: <b>off</b>')
    expect(h.api.answers.at(-1)!.text).toBe('The Mac sleeps as usual again when nothing runs.')
  })

  test('Always reachable: awake whenever it’s plugged in; it says when it’s on battery, and what a closed lid needs', async () => {
    const sys = new FakePower()
    const h = await paired({ mac: sys })
    await h.say('/mac')
    const msg = h.api.last().id
    expect(h.api.view(msg).html).toContain('Always reachable: <b>off</b>. On, it stays awake whenever it’s plugged in')
    await press(h, msg, 'Always reachable: off')
    expect(h.config().alwaysReachable).toBe(true)
    expect(h.api.answers.at(-1)!.text).toMatch(/^The Mac stays awake whenever it’s plugged in, tasks or not/)
    expect(h.api.view(msg).html).toContain('<b>This Mac</b> · awake while plugged in')
    expect(h.api.view(msg).html).toContain('cq awake always on')
    await press(h, msg, 'Always reachable: on')
    expect(h.config().alwaysReachable).toBe(false)
    sys.batteryNow = { pct: 70, charging: false }
    await press(h, msg, 'Always reachable: off')
    expect(h.api.view(msg).html).toContain('It’s on battery now, so it sleeps as usual until you plug it in.')
  })

  test('/mac on Windows: no lid switch, and it says where Windows decides', async () => {
    const h = await paired({ mac: new FakePower('wsl') })
    await h.say('/mac')
    const msg = h.api.last()
    expect(msg.html).toContain('This PC')
    expect(msg.html).toContain('When I close the lid: Do nothing')
    expect(labels(h, msg.id).some(l => l.startsWith('Lid closed'))).toBe(false)
  })

  test('/mac with Wi-Fi: Reconnect Wi-Fi turns reconnecting off and on; back online is said once it is', async () => {
    const h = await paired({ mac: new FakePower('mac'), wifi: true })
    await h.say('/mac')
    const msg = h.api.last().id
    expect(h.api.view(msg).html).toContain('Reconnect by itself: <b>on</b>')
    await press(h, msg, 'Reconnect Wi-Fi: on')
    expect(h.config().network.reconnect).toBe(false)
    expect(h.api.view(msg).html).toContain('Reconnect by itself: <b>off</b>')
    await h.bridge.backOnline({ since: h.now() - 120_000, how: 'turned the Wi-Fi off and on' })
    expect(h.api.last().html).toContain('Afterhours turned the Wi-Fi off and on after 2m')
    // Without Wi-Fi, no switch.
    const wired = await paired({ mac: new FakePower('mac') })
    await wired.say('/mac')
    expect(labels(wired, wired.api.last().id).some(l => l.startsWith('Reconnect Wi-Fi'))).toBe(false)
  })

  test('Sleep now asks on its own button, then sleeps', async () => {
    const sys = new FakePower('linux')
    const h = await paired({ mac: sys })
    await h.say('/mac')
    const msg = h.api.last().id
    await press(h, msg, 'Sleep now')
    expect(h.api.answers.at(-1)!.text).toBe('Tap again to put the computer to sleep.')
    expect(kb(h, msg)[2]!.map(b => b.text)).toEqual(['Sleep when done: off', 'Yes, sleep now'])
    expect(h.later).toHaveLength(0)
    await press(h, msg, 'Yes, sleep now')
    expect(h.api.answers.at(-1)!.text).toBe('Going to sleep.')
    expect(h.api.sent.some(m => m.html.includes('Going to sleep</b> (asked from Telegram)'))).toBe(true)
    h.later.forEach(run => run())
    await Bun.sleep(0)
    expect(sys.slept).toBe(1)
  })

  test('/sleep: says what sleeping does; Sleep now there needs no second tap', async () => {
    const sys = new FakePower('linux')
    const h = await paired({ mac: sys })
    await h.say('sleep')
    const card = h.api.last()
    expect(card.html).toContain('Put the computer to sleep?')
    await press(h, card.id, 'Sleep now')
    expect(h.api.answers.at(-1)!.text).toBe('Going to sleep.')
    expect(sys.slept).toBe(0)
    h.later.forEach(run => run())
    await Bun.sleep(0)
    expect(sys.slept).toBe(1)
  })

  test('Sleep when done, on and off; with nothing to sleep, a plain no', async () => {
    const h = await paired({ mac: new FakePower() })
    await h.say('/mac')
    const msg = h.api.last()
    await press(h, msg.id, 'Sleep when done: off')
    expect(h.api.answers.at(-1)!.text).toBe('The Mac sleeps once the queue is done.')
    expect(labels(h, msg.id)).toContain('Sleep when done: on')
    await press(h, msg.id, 'Sleep when done: on')
    expect(labels(h, msg.id)).toContain('Sleep when done: off')

    const plain = await paired()
    await plain.say('/mac')
    expect(plain.api.last().html).toContain('nothing here to keep awake or sleep')
  })

  test('Lid closed on a Mac that isn’t set up says what to run there, and changes nothing', async () => {
    const h = await paired({ mac: new FakePower() })
    await h.say('/mac')
    await press(h, h.api.last().id, 'Lid closed: off')
    expect(h.api.answers.at(-1)?.text).toBeTruthy()
    expect(h.config().keepAwakeLidClosed).toBe(false)
  })
})

describe('the menu button', () => {
  test('an app button set by an earlier version is put back to the commands, once', async () => {
    const h = await paired()
    h.store.kvSet('telegram.menu', 'https://mac.example.ts.net/?bot=cq_test_bot')
    await h.bridge.tick()
    expect(h.api.menus).toEqual([{ chat: OWNER, button: { type: 'commands' } }])
    await h.bridge.tick()
    expect(h.api.menus).toHaveLength(1)
    // And the bot says nothing about an app, anywhere.
    await h.say('/help')
    expect(h.api.last().html).not.toMatch(/\/app|Open ↗|inside Telegram/)
  })

  test('/app is not a command any more', async () => {
    const h = await paired()
    await h.say('/app')
    expect(h.api.last().html).not.toContain('cq app setup')
  })
})

describe('what the bot does without the app', () => {
  test('Settings → Claude account → Switch account: the sign-in link, then the code you type goes to Claude Code', async () => {
    let state: SwitchState = { stage: 'idle' }
    const codes: string[] = []
    let h!: Harness
    const account: TelegramOptions['account'] = {
      current: () => state,
      status: async () => ({ loggedIn: true, email: 'old@example.com', plan: 'pro', method: 'claude.ai', endsAt: null }),
      start: async () => {
        state = { stage: 'link', url: 'https://claude.com/cai/oauth/authorize?state=x', since: 0 }
        await h.bridge.accountSwitch(state)
        return state
      },
      code: async c => {
        codes.push(c)
        state = { stage: 'done', account: { loggedIn: true, email: 'new@example.com', plan: 'max', method: 'claude.ai', endsAt: null } }
        await h.bridge.accountSwitch(state)
        return state
      },
      cancel: async () => (state = { stage: 'failed', reason: 'Stopped.' }),
      signOut: async () => true,
    }
    h = await paired({ account })
    await h.say('/settings')
    await press(h, h.api.last().id, 'Claude account')
    const screen = h.api.last().id
    expect(h.api.view(screen).html).toContain('old@example.com')
    await press(h, screen, 'Switch account')
    const link = h.api.sent.find(m => m.html.includes('shows a <b>code</b>'))!
    expect(link.markup).toMatchObject({ inline_keyboard: [[{ text: 'Open the sign-in page', url: 'https://claude.com/cai/oauth/authorize?state=x' }], expect.anything()] })
    await h.say('THE-CODE#1')
    expect(codes).toEqual(['THE-CODE#1'])
    expect(h.api.last().html).toContain('<b>Signed in.</b> Claude Code now uses new@example.com (max)')
    // The code step is over: the next message is a prompt again.
    await h.say('Fix the login page')
    expect(codes).toHaveLength(1)
  })

  test('Claude is signed out: one message with Sign in, which brings the link; a refused code says so with the next one', async () => {
    let state: SwitchState = { stage: 'idle' }
    let h!: Harness
    const move = async (s: SwitchState) => (await h.bridge.accountSwitch((state = s)), state)
    const account: TelegramOptions['account'] = {
      current: () => state,
      status: async () => ({ loggedIn: true, email: 'old@example.com', plan: 'pro', method: 'claude.ai', endsAt: null }),
      start: async () => move({ stage: 'link', url: 'https://claude.com/cai/oauth/authorize?state=1', since: 0 }),
      code: async () => move({ stage: 'link', url: 'https://claude.com/cai/oauth/authorize?state=2', since: 0, reason: 'Claude didn’t take that code, so here is a new link.' }),
      cancel: async () => ({ stage: 'idle' }),
      signOut: async () => true,
    }
    h = await paired({ account, signedOut: () => true })
    await h.bridge.notify({ type: 'signed_out', jobs: [13] })
    const notice = h.api.last().id
    expect(h.api.view(notice).html).toContain('signed out')
    expect(h.api.view(notice).html).toContain('#13')
    await press(h, notice, 'Sign in')
    expect(h.api.last().html).toContain('shows a <b>code</b>')
    expect(h.api.view(notice).html).toContain('signed out')
    await h.say('WRONG#1')
    expect(h.api.last().html).toContain('didn’t take that code')
    expect(JSON.stringify(h.api.last().markup)).toContain('state=2')
    // Status and the account say it too, though Claude Code still calls the old login fine.
    await h.say('/status')
    expect(h.api.last().html).toContain('Claude is signed out')
    expect(labels(h, h.api.last().id)).toContain('Sign in')
    state = { stage: 'idle' }
    await h.say('/account')
    expect(h.api.last().html).not.toContain('old@example.com')
    expect(labels(h, h.api.last().id)).not.toContain('Switch account')
  })

  test('signed out: the card says a task waits for the sign-in before you send it, and so does the queue', async () => {
    let out = true
    const h = await paired({ signedOut: () => out })
    await h.say('Fix the tests')
    const card = h.api.last().id
    expect(h.api.view(card).html).toContain('Starts: <b>once you sign in to Claude</b>')
    h.runner.enqueue({ projectDir: join(h.root, 'beta'), prompt: 'Wait for me', plan: false, review: false, execMode: 'auto', model: 'haiku', effort: 'low', sessionPolicy: 'new', source: 'test' })
    await h.say('/queue')
    const queue = h.api.last().id
    expect(h.api.view(queue).html).toContain('<b>Claude is signed out.</b> Nothing starts until you sign in.')
    expect(labels(h, queue)[0]).toBe('Sign in')
    out = false
    await press(h, queue, 'Refresh')
    expect(h.api.view(queue).html).not.toContain('signed out')
    expect(labels(h, queue)).not.toContain('Sign in')
    await h.say('And another')
    expect(h.api.last().html).toContain('Starts: <b>now</b>')
  })

  test('/account (as typed, or from the menu) shows the Claude account', async () => {
    const account: TelegramOptions['account'] = {
      current: () => ({ stage: 'idle' }),
      status: async () => ({ loggedIn: true, email: 'me@example.com', plan: 'max', method: 'claude.ai', endsAt: null }),
      start: async () => ({ stage: 'idle' }),
      code: async () => ({ stage: 'idle' }),
      cancel: async () => ({ stage: 'idle' }),
      signOut: async () => true,
    }
    const h = await paired({ account })
    for (const typed of ['/account', '/account@afterhours_bot']) {
      await h.say(typed)
      expect(h.api.last().html).toContain('me@example.com')
      expect(labels(h, h.api.last().id)).toContain('Switch account')
    }
  })

  test('the Today digest: failed with Retry and Open, waiting with Open, PRs with Merge (two taps) and Open', async () => {
    const merged: string[] = []
    let h!: Harness
    const digest = (failedJob: number): Digest => ({
      at: Date.UTC(2026, 10, 26, 15, 15),
      since: 0,
      counts: { done: 3, failed: 1, waiting: 1, prs: 1 },
      failed: [{ job: failedJob, folder: 'blog', prompt: 'Fix it', detail: 'Claude exited (code 1)' }],
      waiting: [{ job: 41, folder: 'shop', prompt: 'Plan it', detail: 'plan to review', code: 'abcde' }],
      prs: [{ url: 'https://github.com/me/shop/pull/7', repo: 'shop', number: 7, title: 'Faster checkout', draft: false }],
      done: [
        { job: 38, folder: 'shop', prompt: 'a', detail: null },
        { job: 39, folder: 'blog', prompt: 'b', detail: null },
      ],
      limits: { fiveHour: { left: 65, resetsAt: null }, sevenDay: { left: 26, resetsAt: null } },
      prsNote: null,
    })
    let failedId = 0
    h = await paired({ digest: { build: async () => digest(failedId), merge: async url => (merged.push(url), { ok: true, text: 'Merged shop #7.' }) } })
    const failed = h.runner.enqueue({ projectDir: join(h.root, 'beta'), prompt: 'Fix it', plan: false, review: false, execMode: 'auto', model: 'haiku', effort: 'low', sessionPolicy: 'new', source: 'test' })
    h.store.updateJob(failed.id, { status: 'failed', finishedAt: h.now(), error: 'Claude exited (code 1)' })
    failedId = failed.id

    // The evening notice and /today look the same.
    await h.bridge.notify({ type: 'digest', digest: digest(failed.id) })
    const msg = h.api.last()
    expect(msg.html).toContain('<b>📋 Today</b>')
    expect(msg.html).toContain('✅ 3 done · ❌ 1 failed · ✋ 1 waiting on you · 🔀 1 open PR')
    expect(msg.html).toContain('Limits left: 5-hour 65% · weekly 26%')
    expect(msg.html).toContain(`❌ <b>#${failed.id}</b> blog: Claude exited (code 1)`)
    expect(msg.html).toContain('<b>Done</b>: #38 shop · #39 blog <i>+1 more</i>')
    expect(labels(h, msg.id)).toEqual([`Retry #${failed.id}`, `Open #${failed.id}`, 'Open #41', 'Merge #7', 'Open #7'])
    expect(kb(h, msg.id).flat().find(b => b.text === 'Open #7')).toMatchObject({ url: 'https://github.com/me/shop/pull/7' })
    expect(kb(h, msg.id).flat().find(b => b.text === 'Open #41')).toMatchObject({ callback_data: 'a:abcde:show' })

    // Merge: the first tap asks again, the second merges.
    await press(h, msg.id, 'Merge #7')
    expect(merged).toEqual([])
    await press(h, msg.id, 'Yes, merge #7')
    expect(merged).toEqual(['https://github.com/me/shop/pull/7'])
    expect(labels(h, msg.id)).toContain('✓ Merged #7')

    // Retry: the failed task runs again, next.
    await press(h, msg.id, `Retry #${failed.id}`)
    expect(h.store.queued()[0]).toMatchObject({ prompt: 'Fix it' })

    await h.say('/today')
    expect(h.api.last().html).toContain('<b>📋 Today</b>')
  })

  test('Settings → Today digest: a time, another typed, or off', async () => {
    const h = await paired()
    await h.say('/settings')
    await press(h, h.api.last().id, 'Today digest')
    const view = h.api.last().id
    expect(h.api.view(view).html).toContain('Every evening at <b>9 PM</b>')
    await press(h, view, '11 PM')
    expect(h.config().digest.at).toBe('23:00')
    await press(h, view, 'Other time…')
    await h.say('teatime')
    expect(h.api.last().html).toContain('isn’t a time')
    await h.say('10:30pm')
    expect(h.config().digest.at).toBe('22:30')
    expect(h.api.last().html).toContain('Every evening at <b>10:30 PM</b>')
    await press(h, h.api.last().id, 'Off')
    expect(h.config().digest.at).toBeNull()
  })

  test('a stalled task: why, its terminal\'s last lines, and Retry, Kill and View log', async () => {
    const logPath = join(mkdtempSync(join(tmpdir(), 'cq-log-')), 'cqd.log')
    const h = await paired({ logPath })
    const job = await running(h)
    writeFileSync(
      logPath,
      [
        `2026-10-14T09:00:00.000Z launched #${job.id}: --session-id x --model haiku`,
        '2026-10-14T09:00:01.000Z #1000: someone else',
        `2026-10-14T09:11:00.000Z #${job.id}: stalled: no events for 11m`,
      ].join('\n') + '\n',
    )
    await h.bridge.notify({ type: 'stalled', job: h.store.getJob(job.id)!, reason: 'no events for 11m (last step: Bash)', since: h.now(), lines: ['npm ERR! code ECONNRESET'] })
    const msg = h.api.last()
    expect(msg.html).toContain(`<b>⚠️ #${job.id} stalled</b> · beta: no events for 11m (last step: Bash)`)
    expect(msg.html).toContain('<pre>npm ERR! code ECONNRESET</pre>')
    expect(labels(h, msg.id)).toEqual(['Retry', 'Kill', 'View log', 'Screen & keys'])
    await press(h, msg.id, 'View log')
    const log = h.api.last().html
    expect(log).toContain(`#${job.id}'s log`)
    expect(log).toContain(`#${job.id}: stalled: no events for 11m`)
    expect(log).not.toContain('#1000')
    expect(log).not.toContain('2026-10-14T')
  })

  test('playbooks: written as tasks are, one step per line; shown, run (two taps) as a chain, deleted', async () => {
    const h = await paired({ playbooks: true })
    // A line it can't read: named, nothing saved.
    await h.say('/playbook Release\nalpha sonnet high: Run the tests\nnowhere opus: Fix it')
    expect(h.api.last().html).toContain('Line 2: I don’t know'.replace('’', "'"))
    expect(h.api.last().html).toContain('Nothing was saved.')
    await h.say('/playbook Release\nalpha sonnet high auto: Run the tests and fix what fails\nbeta haiku low: Update the changelog\nopus max plan: Write the release notes')
    const shown = h.api.last()
    expect(shown.html).toContain('<b>Playbook Release</b>')
    expect(shown.html).toContain('1. <b>alpha</b> · Sonnet High · no plan')
    expect(shown.html).toContain('2. <b>beta</b> · Haiku Low · plan')
    expect(shown.html).toContain('3. <b>beta</b> · Opus Max · plan')
    await h.say('/playbooks')
    expect(h.api.last().html).toContain('<b>Release</b> · 3 steps · alpha, beta')
    await h.say('/playbook release')
    const view = h.api.last().id
    await press(h, view, 'Run all 3')
    expect(h.store.queued()).toEqual([])
    await press(h, view, 'Yes, queue 3')
    const q = h.store.queued()
    expect(q.map(j => [j.model, j.effort, j.afterJob])).toEqual([
      ['sonnet', 'high', null],
      ['haiku', 'low', q[0]!.id],
      ['opus', 'max', q[1]!.id],
    ])
    expect(h.api.last().html).toContain(`Playbook Release queued: 3 steps, #${q[0]!.id} → #${q[1]!.id} → #${q[2]!.id}.`)
    await press(h, view, 'Delete')
    await press(h, view, 'Yes, delete it')
    await h.say('/playbooks')
    expect(h.api.last().html).toContain('None yet.')
  })

  test('every command in the menu is one the bot knows', async () => {
    const h = await paired()
    for (const { command } of COMMANDS) {
      const before = h.api.sent.length
      await h.say(`/${command}`)
      const replies = h.api.sent.slice(before).map(m => m.html)
      expect({ command, unknown: replies.some(r => r.includes('know that command')) }).toEqual({ command, unknown: false })
    }
  })

  test('a task that answered but waits on its background commands says so in Status, and Finish now ends it as done', async () => {
    const h = await paired()
    const job = await running(h)
    await h.runner.onHook('Stop', job.id, { permission_mode: 'auto', last_assistant_message: 'Done; the preview runs.', background_tasks: [{ type: 'shell', status: 'running', description: 'npm run dev' }] })
    await h.say('/status')
    const status = h.api.last().id
    expect(h.api.view(status).html).toContain('Claude has answered; it stays open for a background command it started (npm run dev)')
    expect(labels(h, status)).toContain(`Finish now #${job.id}`)
    await press(h, status, `Finish now #${job.id}`)
    expect(h.store.getJob(job.id)!.phase).toBe('finishing')
    await h.say('/finish')
    expect(h.api.last().html).toContain('No task is waiting on background commands.')
  })

  test('Change keeps a waiting task from starting until Save or Cancel, even when its turn comes', async () => {
    const h = await paired()
    const first = await running(h)
    const id = await card(h, 'Write the docs')
    await press(h, id, 'Queue')
    const queued = h.store.queued()[0]!
    await h.say('/queue')
    const list = h.api.last().id
    await h.tap(choice(h.api.view(list), `#${queued.id}</b>`), list)
    await press(h, list, 'Change')
    const edit = h.api.last().id
    expect(h.api.view(edit).html).toContain('It won’t start until you tap Save or Cancel')
    await h.say('/queue')
    expect(h.api.last().html).toContain('being changed')
    // The running task ends: its turn comes, but it waits for you.
    await h.runner.onHook('Stop', first.id, { permission_mode: 'auto', last_assistant_message: 'Done.' })
    h.advance(2000)
    await h.runner.tick()
    h.tmux.windows.get(windowName(first.id))!.dead = true
    await h.runner.tick()
    expect(h.store.getJob(first.id)!.status).toBe('done')
    await h.runner.tick()
    expect(h.store.getJob(queued.id)!.status).toBe('queued')
    await press(h, edit, 'Model')
    await press(h, edit, 'Haiku')
    await press(h, edit, 'Save')
    expect(h.store.getJob(queued.id)).toMatchObject({ model: 'haiku', editingUntil: null })
    await h.runner.tick()
    expect(h.store.getJob(queued.id)!.status).toBe('running')
  })

  test('Cancel on a Change card lets the task start as it was', async () => {
    const h = await paired()
    await running(h)
    const id = await card(h, 'Write the docs')
    await press(h, id, 'Queue')
    const queued = h.store.queued()[0]!
    await h.say('/queue')
    const list = h.api.last().id
    await h.tap(choice(h.api.view(list), `#${queued.id}</b>`), list)
    await press(h, list, 'Change')
    expect(h.store.getJob(queued.id)!.editingUntil).not.toBeNull()
    await press(h, h.api.last().id, 'Cancel')
    expect(h.store.getJob(queued.id)!.editingUntil).toBeNull()
  })

  const ASK_SID = '5d2e7a10-0000-4000-8000-00000000a5c0'
  test('an answer-only task that proposes something: Do it carries it out in the same conversation, in your usual mode', async () => {
    const h = await paired()
    const ask = h.store.addJob({ projectDir: '/p', prompt: 'Can you attach them to Notion?', plan: false, review: false, execMode: 'plan', model: 'haiku', effort: 'medium', sessionPolicy: 'session', sessionId: ASK_SID, source: 'test' }, h.now())
    const done = h.store.updateJob(ask.id, { status: 'done', finishedAt: h.now(), lastMessage: 'I can upload both files. Want me to?' })
    await h.bridge.notify({ type: 'done', job: done, diff: null, next: null })
    const msg = h.api.last().id
    await press(h, msg, 'Do it')
    const next = h.store.queued()[0]!
    expect(next).toMatchObject({ prompt: 'Go ahead and do what you proposed.', sessionId: ASK_SID, model: 'haiku', execMode: h.config().defaults.execMode, plan: h.config().defaults.plan })
    expect(h.api.answers.at(-1)!.text).toContain(`Queued #${next.id}: it does what #${ask.id} proposed`)
    // A task that could act anyway has no Do it.
    await h.bridge.notify({ type: 'done', job: { ...done, execMode: 'auto' }, diff: null, next: null })
    expect(labels(h, h.api.last().id)).not.toContain('Do it')
  })

  test('Change on a queued task: its choices on a card; Save puts them on the task', async () => {
    const h = await paired()
    await running(h)
    const id = await card(h, 'Write the docs')
    // The card starts in the folder used last (beta), so it can be queued as it is.
    expect(h.api.view(id).html).toContain('beta')
    await press(h, id, 'Queue')
    const queued = h.store.queued()[0]!
    await h.say('/queue')
    const list = h.api.last().id
    await h.tap(choice(h.api.view(list), `#${queued.id}</b>`), list)
    await press(h, list, 'Change')
    const edit = h.api.last().id
    expect(h.api.view(edit).html).toContain(`Changing #${queued.id}`)
    expect(kb(h, edit).map(r => r.map(b => b.text))).toEqual([['Prompt', 'How', 'Model'], ['When', 'More'], ['Save', 'Cancel']])
    // A new prompt, another model, and a time limit.
    await press(h, edit, 'Prompt')
    await h.say('Write the docs, with examples')
    const shown = h.api.last().id
    expect(h.api.deleted).toContain(edit)
    await press(h, shown, 'Model')
    await press(h, shown, 'Haiku')
    await press(h, shown, 'More')
    await press(h, shown, '1h')
    await press(h, shown, 'Save')
    expect(h.store.getJob(queued.id)).toMatchObject({ status: 'queued', prompt: 'Write the docs, with examples', model: 'haiku', maxMinutes: 60 })
    expect(h.api.view(shown).html).toContain(`Changed #${queued.id}`)
    expect(h.store.queued()).toHaveLength(1)
  })

  test('When: a typed time, shown on the card and kept on the task', async () => {
    const h = await paired()
    const id = await card(h, 'Run the nightly report')
    await press(h, id, 'When')
    expect(h.api.view(id).html).toContain('When it starts')
    await press(h, id, 'Type a time')
    expect(h.api.last().markup).toMatchObject({ force_reply: true })
    await h.say('soonish')
    expect(h.api.last().html).toContain('isn’t a time I can read')
    await h.say('in 2h')
    const shown = h.api.last().id
    expect(h.api.view(shown).html).toContain('Starts: <b>at ')
    await press(h, shown, 'Queue')
    const job = h.store.queued()[0]!
    expect(job.notBefore).toBe(h.now() + 2 * 3600_000)
    expect(h.api.view(shown).html).toContain('Not before')
    // It waits for its time.
    await h.runner.tick()
    expect(h.store.active()).toBeNull()
  })

  test('Merge, and Discard on its second tap, for a task that ran on its own branch', async () => {
    const merged: string[] = []
    const h = await paired({
      git: {
        mergeBranch: async (_dir, branch) => (merged.push(branch), { ok: true, text: `Merged ${branch} into main.` }),
        discardBranch: async (_dir, branch) => (merged.push(`-${branch}`), { ok: true, text: '' }),
        pullRequest: async (_dir, branch) => (merged.push(`pr:${branch}`), { ok: true, text: 'Opened a pull request.', url: 'https://example.test/pr/1' }),
      },
    })
    const job = await running(h)
    h.store.updateJob(job.id, { status: 'done', branch: 'afterhours/1-do-the-thing', finishedAt: h.now() })
    await h.bridge.notify({ type: 'done', job: h.store.getJob(job.id)!, diff: null, next: null })
    const done = h.api.sent.findLast(m => m.html.includes(`#${job.id} done`))!
    await press(h, done.id, 'Discard branch')
    expect(h.api.answers.at(-1)!.text).toContain('Tap again')
    expect(labels(h, done.id)).toContain('Yes, discard')
    expect(merged).toEqual([])
    await press(h, done.id, 'Merge')
    expect(merged).toEqual(['afterhours/1-do-the-thing'])
    expect(h.api.last().html).toContain('Merged afterhours/1-do-the-thing into main.')
    expect(h.store.getJob(job.id)!.branchNote).toBe('Merged afterhours/1-do-the-thing into main.')
  })
})

describe('everything the app has, in the bot', () => {
  test('how it goes about it and what it may do are chosen apart: plan you approve, then no prompts', async () => {
    const h = await paired()
    const id = await card(h)
    await press(h, id, 'How')
    await press(h, id, 'Plan, I approve')
    await press(h, id, 'No prompts')
    expect(h.api.view(id).html).toContain('How: <b>Plan, you approve it</b> · No prompts')
    await press(h, id, 'Queue')
    expect(h.store.queued()[0]).toMatchObject({ plan: true, review: true, execMode: 'bypassPermissions' })
    // Only answering: nothing to permit, so no permission is ticked, and tapping one says why.
    const second = await card(h, 'What does it do?')
    await press(h, second, 'How')
    await press(h, second, 'Only answer')
    expect(labels(h, second).filter(l => l.startsWith('✓'))).toEqual(['✓ Only answer'])
    await press(h, second, 'No prompts')
    expect(h.api.answers.at(-1)!.text).toContain('never asks')
    expect(h.api.view(second).html).toContain('How: <b>Only answers</b>')
  })

  test('Starts: every day, after another task, a time limit, and the card says so', async () => {
    const h = await paired()
    await running(h)
    const id = await card(h, 'Nightly checks')
    await press(h, id, 'When')
    await press(h, id, 'Every day at…')
    await h.say('02:30')
    const shown = h.api.last().id
    expect(h.api.view(shown).html).toContain('every day at 02:30')
    expect(labels(h, shown)).toContain('✓ Every day 02:30')
    await press(h, shown, 'More')
    await press(h, shown, '1h')
    expect(h.api.view(shown).html).toContain('stops after 1 h of work')
    await press(h, shown, 'Queue')
    const job = h.store.queued()[0]!
    expect(job).toMatchObject({ repeatDaily: 150, maxMinutes: 60 })
    expect(new Date(job.notBefore!).getHours() * 60 + new Date(job.notBefore!).getMinutes()).toBe(150)

    const second = await card(h, 'Then the report')
    await press(h, second, 'When')
    await h.tap(choice(h.api.view(second), 'Do the thing'), second)
    expect(h.api.view(second).html).toContain('after #')
    await press(h, second, 'Queue')
    expect(h.store.queued().at(-1)!.afterJob).toBe(h.store.active()!.id)
  })

  test('Starts: at the limit reset, when it is known', async () => {
    const h = await paired()
    const id = await card(h)
    await press(h, id, 'When')
    expect(h.api.view(id).html).toContain('not known right now')
    await press(h, id, 'At the reset')
    expect(h.api.answers.at(-1)!.text).toContain('doesn’t know when the limit resets')
    h.store.kvSet('limits', { fiveHour: { usedPct: 80, resetsAt: h.now() + 2 * 3_600_000 } })
    await press(h, id, 'At the reset')
    expect(h.api.view(id).html).toContain('when the 5-hour limit resets')
    expect(labels(h, id)).toContain('✓ At the reset')
    await press(h, id, 'Queue')
    expect(h.store.queued()[0]!.notBefore).toBe(h.now() + 2 * 3_600_000)
  })

  test('several screenshots sent at once: the card comes back once, with all of them; Remove takes them off', async () => {
    const h = await paired()
    await h.say('Why does this crash?')
    const card1 = h.api.last().id
    const before = h.api.sent.length
    await h.sendFile('s1', 'a.png', 'one', undefined, 'album-9')
    await h.sendFile('s2', 'b.png', 'two', undefined, 'album-9')
    await h.sendFile('s3', 'c.png', 'three', undefined, 'album-9')
    expect(h.api.sent).toHaveLength(before) // still gathering
    h.later.forEach(run => run())
    await Bun.sleep(0)
    expect(h.api.sent).toHaveLength(before + 1)
    const card = h.api.last().id
    expect(h.api.deleted).toContain(card1)
    expect(h.api.view(card).html).toContain('Why does this crash?')
    expect(h.api.view(card).html).toContain('<b>3 attached</b>')
    await press(h, card, '📎 Remove the 3 attached')
    expect(h.api.view(card).html).toContain('📎 Screenshots: <i>send them here')
  })

  test('a card holds 10 screenshots at most, and says which did not fit', async () => {
    const h = await paired()
    await h.say('Compare these')
    for (let i = 0; i < 12; i++) await h.sendFile(`m${i}`, `${i}.png`, String(i), undefined, 'album-big')
    h.later.forEach(run => run())
    await Bun.sleep(0)
    expect(h.api.sent.at(-2)!.html).toContain('<b>10 attached</b> (the most a task can have)')
    expect(h.api.last().html).toContain('Only 10 of the 12 fit')
  })

  test('a photo or file goes on the card as an attachment, and its caption is the prompt', async () => {
    const h = await paired()
    // A card says how to add screenshots, before any are there.
    await h.say('Fix the login page')
    expect(h.api.last().html).toContain('📎 Screenshots: <i>send them here')
    await press(h, h.api.last().id, 'Discard')
    await h.sendFile('f1', 'notes.txt', 'remember this', 'Summarise the notes')
    const id = h.api.last().id
    expect(h.api.view(id).html).toContain('Summarise the notes')
    expect(h.api.view(id).html).toContain('<b>1 attached</b>')
    expect(labels(h, id)).toContain('📎 Remove the attached file')
    // A second file lands on the same card, which comes down to where you are.
    await h.sendFile('f2', 'more.txt', 'and this')
    const again = h.api.last().id
    expect(h.api.deleted).toContain(id)
    expect(h.api.view(again).html).toContain('<b>2 attached</b>')
    await pickFolder(h, again, 'beta')
    await press(h, again, 'Queue')
    const job = h.store.queued()[0]!
    expect(job.attachments).toHaveLength(2)
    expect(readFileSync(job.attachments![0]!, 'utf8')).toBe('remember this')
    // Too big a file is refused, not saved.
    await h.sendFile('big', 'big.bin', new Uint8Array(6 * 1024 * 1024))
    expect(h.api.last().html).toContain('bigger than 5 MB')
  })

  test('a permission request offers Claude Code’s own “stop asking” rules; a plan can be approved then no prompts', async () => {
    const h = await paired()
    const job = await running(h)
    await h.bridge.notify({ type: 'permission', job: h.store.getJob(job.id)!, code: 'permrl', tool: 'Bash', detail: 'npm test', minutes: 15, suggestions: ['Always allow commands starting with npm test in this project'] })
    const msg = h.api.last()
    expect(msg.html).toContain('Or allow it and stop asking')
    expect(msg.html).toContain('npm test in this project')
    expect(kb(h, msg.id).flat().some(b => b.callback_data === 'a:permrl:r0')).toBe(true)
    await h.bridge.notify({ type: 'plan_review', job: h.store.getJob(job.id)!, code: 'rvwmd' })
    expect(button(kb(h, h.api.last().id), 'Approve, then no prompts')).toBe('a:rvwmd:my')
  })

  test('Tasks lists the finished ones; words find one; a number opens it', async () => {
    const h = await paired()
    const spec = (prompt: string) => ({ projectDir: join(h.root, 'beta'), prompt, plan: false, review: false, execMode: 'auto' as const, model: 'opus', effort: 'high' as const, sessionPolicy: 'new' as const, source: 'cli' })
    const a = h.store.addJob(spec('Fix the flaky test'), h.now())
    const b = h.store.addJob(spec('Write the changelog'), h.now())
    h.store.updateJob(a.id, { status: 'done', lastMessage: 'Fixed.', finishedAt: h.now() })
    h.store.updateJob(b.id, { status: 'failed', error: 'It broke.', finishedAt: h.now() })
    await h.say(KEYS.tasks)
    const list = h.api.last()
    expect(list.html).toContain('<b>Tasks</b>')
    expect(list.html).toContain('Fix the flaky test')
    expect(list.html).toContain('Write the changelog')
    await press(h, list.id, 'Search')
    await h.say('flaky')
    const found = h.api.last()
    expect(found.html).toContain('matching “flaky”')
    expect(found.html).not.toContain('changelog')
    await h.tap(button(kb(h, found.id), /^1$/), found.id)
    expect(h.api.last().html).toContain(`#${a.id} done`)
  })
})

describe('chain reactions', () => {
  const list = (...titles: string[]) => `IDEAS\n${titles.map((x, i) => `${i + 1}. ${x}\nWhy: ${x} <helps>\nWhat: Build ${x}`).join('\n')}`
  /** The chain's task runs and ends well, saying `text`; then its news go out. */
  async function done(h: Harness, text = 'Done.') {
    const id = h.chains.running()[0]!.job!
    h.store.updateJob(id, { status: 'running', launches: 1, workDir: '/wt/beta', ...(h.store.getJob(id)!.source === 'chain' ? { branch: 'afterhours/2-chain-reaction' } : {}) })
    await h.chains.tick()
    h.store.updateJob(id, { status: 'done', finishedAt: h.now(), lastMessage: text, summary: '2 files changed' })
    await h.chains.tick()
    await Bun.sleep(0)
  }
  /** A chain in beta that asks about its ideas; the message it asks in. */
  async function asking(h: Harness, kind: 'Controlled' | 'Uncontrolled', ...titles: string[]) {
    await h.say('/chain')
    const card = h.api.last().id
    if (!h.api.view(card).html.includes('Folder: <b>beta</b>')) {
      await press(h, card, 'Folder')
      await press(h, card, 'Find by name')
      await h.say('beta')
    }
    const id = h.api.last().id
    if (labels(h, id).some(l => l === '1')) await h.tap(choice(h.api.view(id), /^beta$/), id)
    await press(h, id, kind)
    await press(h, id, 'Start')
    await done(h, list(...titles))
    return h.api.last().id
  }

  test('/chain sets one up: folder, kind, focus, your own words; Start turns the card into the chain', async () => {
    const h = await paired({ chains: true })
    await h.say('/chain')
    let card = h.api.last().id
    expect(h.api.view(card).html).toContain('Folder: <b>pick one</b>')
    expect(h.api.view(card).html).toContain('without an answer in 10 minutes, all of them are built')
    await press(h, card, 'Start')
    expect(h.api.answers.at(-1)!.text).toBe('Pick a folder first.')
    await press(h, card, 'Folder')
    await press(h, card, 'Find by name')
    await h.say('beta')
    // Typed: the card comes down to where you are, with the folders it found.
    expect(h.api.deleted).toContain(card)
    card = h.api.last().id
    await h.tap(choice(h.api.view(card), /^beta$/), card)
    await press(h, card, 'Uncontrolled')
    expect(h.api.view(card).html).toContain('it builds the first one and asks about the next')
    await press(h, card, 'UI')
    await press(h, card, 'In your own words')
    await h.say('calmer <colours>')
    card = h.api.last().id
    expect(h.api.view(card).html).toContain('Look for: <b>ui</b>, and in your words: “calmer &lt;colours&gt;”')
    expect(labels(h, card)).toEqual(expect.arrayContaining(['✓ Uncontrolled', '✓ UI', 'Change your words', 'Remove them']))
    await press(h, card, 'Start')
    const c = h.chains.running()[0]!
    expect(c).toMatchObject({ kind: 'uncontrolled', focus: 'ui', direction: 'calmer <colours>', stage: 'finding' })
    expect(c.folder).toEndWith('beta')
    expect(h.api.view(card).html).toContain(`#${c.job} looks for ideas (ui).`)
    expect(labels(h, card)).toEqual(['Steer', 'What to look for', 'Stop'])
    // /chain shows the one under way; only that message has buttons from here on.
    await h.say('/chain')
    expect(h.api.last().html).toContain('uncontrolled chain reaction')
    expect(kb(h, card)).toEqual([])
    // The next card starts from the same choices, without the words that were for that one.
    await h.chains.stop(c.id, { now: true })
    await h.say('/chain')
    expect(h.api.last().html).toContain('Look for: <b>ui</b>')
    expect(h.api.last().html).not.toContain('calmer')
  })

  test('the list: numbers tick, Start the picked builds those; its tasks send nothing themselves', async () => {
    const h = await paired({ chains: true })
    const ask = await asking(h, 'Controlled', 'Dark mode', 'Search', 'Export')
    const html = h.api.view(ask).html
    expect(html).toContain('<b>3 ideas. Which ones?</b>')
    expect(html).toContain('<b>1.</b> <b>Dark mode</b>\nDark mode &lt;helps&gt;\n<blockquote expandable>Build Dark mode</blockquote>')
    expect(html).toContain('Without an answer they’re all built at')
    expect(h.api.last().silent).toBeFalsy()
    expect(labels(h, ask)).toEqual(['1', '2', '3', 'Start all', 'Start the picked', 'Other ideas', 'Steer', 'Stop'])
    await press(h, ask, 'Start the picked')
    expect(h.api.answers.at(-1)!.text).toBe('Tap the numbers you want first.')
    await press(h, ask, '3')
    await press(h, ask, '1')
    await press(h, ask, '2')
    await press(h, ask, '2')
    expect(labels(h, ask)).toEqual(expect.arrayContaining(['✓ 1', '2', '✓ 3', 'Start the picked (2)']))
    const before = h.api.sent.length
    await press(h, ask, 'Start the picked (2)')
    expect(h.api.answers.at(-1)!.text).toBe('Building 2, one after another, starting with 1. Dark mode.')
    const c = h.chains.running()[0]!
    expect(c.ideas.map(i => i.state)).toEqual(['building', 'skipped', 'picked'])
    expect(h.api.view(ask).html).toContain(`<b>Now:</b> 1. Dark mode (#${c.job})`)
    expect(h.api.view(ask).html).toContain('<b>Then:</b> 3. Export')
    // Its task starts: a chain's tasks have no card or message of their own.
    await h.runner.tick()
    await Bun.sleep(0)
    expect(h.api.sent).toHaveLength(before)
    await h.say('/queue')
    expect(h.api.last().html).toContain('“Dark mode”')
    await done(h)
    const step = h.api.last()
    expect(step.silent).toBe(true)
    expect(step.html).toContain('✅ 1. Dark mode is done (2 files changed).')
    expect(step.html).toContain('<b>Now:</b> 3. Export')
    expect(kb(h, ask)).toEqual([])
    await done(h)
    const end = h.api.last()
    expect(end.html).toContain('beta: the controlled chain reaction is over')
    expect(end.html).toContain('2 built, 1 left out. Everything you wanted from the list is done.')
    expect(end.html).toContain('✅ Dark mode · #2\n✅ Export · #3')
    expect(labels(h, end.id)).toEqual(['Merge all 2', 'Pull request', 'Throw them all away', 'New chain reaction'])
  })

  test('answered in an app, or stopped there: the message in the chat says so and loses those buttons', async () => {
    const h = await paired({ chains: true })
    const ask = await asking(h, 'Controlled', 'Dark mode', 'Search')
    await h.chains.answer(1, { round: 1, answer: 'pick', ideas: [2] })
    await h.bridge.tick()
    expect(h.api.view(ask).html).toContain('<b>Now:</b> 2. Search')
    expect(labels(h, ask)).toEqual(['Steer', 'Stop'])
    const edits = h.api.edits.length
    await h.bridge.tick()
    expect(h.api.edits).toHaveLength(edits)
    // A tap on what it showed before says so instead of doing something else.
    await h.tap('ch:t:1:1:2', ask)
    expect(h.api.answers.at(-1)!.text).toBe('That list has moved on.')
    await h.tap('ch:a:1:4', ask)
    expect(h.api.answers.at(-1)!.text).toBe('That list is from an earlier round: it has moved on.')
    await h.chains.stop(1, { now: true })
    await h.bridge.tick()
    expect(h.api.view(ask).html).toContain('is over')
    expect(labels(h, ask)).toEqual(['New chain reaction'])
  })

  test('nobody answers an uncontrolled one: it asks about each next one, to go ahead, skip, or pick from the list', async () => {
    const h = await paired({ chains: true })
    const ask = await asking(h, 'Uncontrolled', 'Dark mode', 'Search', 'Export')
    expect(h.api.view(ask).html).toContain('Without an answer the first is built at')
    h.advance(10 * 60_000)
    await h.chains.tick()
    await Bun.sleep(0)
    let msg = h.api.last()
    expect(msg.id).not.toBe(ask)
    expect(kb(h, ask)).toEqual([])
    expect(msg.silent).toBe(false)
    expect(msg.html).toContain('No answer, so it goes ahead.\n<b>Now:</b> 1. Dark mode')
    expect(msg.html).toContain('<b>Next:</b> 2. Search\n<blockquote>Search &lt;helps&gt;</blockquote>\n<i>Without an answer it’s built too at')
    expect(labels(h, msg.id)).toEqual(['Go ahead', 'Skip it', 'Pick from the list', 'Steer', 'What to look for', 'Stop'])
    await press(h, msg.id, 'Skip it')
    expect(h.api.view(msg.id).html).toContain('<b>Next:</b> 3. Export')
    await press(h, msg.id, 'Go ahead')
    expect(h.api.answers.at(-1)!.text).toBe('3. Export is next.')
    expect(h.api.view(msg.id).html).toContain('<b>Then:</b> 3. Export')
    // Once its time is up while the one before is still being built, it says when it comes.
    await done(h)
    await done(h, 'ok')
    expect(h.chains.running()[0]).toMatchObject({ stage: 'finding', round: 2 })
    await done(h, list('Filters', 'Sorting', 'Tags'))
    h.advance(10 * 60_000)
    await h.chains.tick()
    await Bun.sleep(0)
    msg = h.api.last()
    h.advance(11 * 60_000)
    await h.bridge.tick()
    expect(h.api.view(msg.id).html).toContain('Without an answer it’s built too after this one.')
    await press(h, msg.id, 'Pick from the list')
    expect(labels(h, msg.id)).toEqual(['2', '3', 'Start all', 'Start the picked', 'Other ideas', 'Back', 'Steer', 'Stop'])
    await press(h, msg.id, '3')
    await press(h, msg.id, 'Start the picked (1)')
    expect(h.api.answers.at(-1)!.text).toBe('After this one: 3. Tags.')
  })

  test('Stop asks how; what to look for changes while it runs', async () => {
    const h = await paired({ chains: true })
    const ask = await asking(h, 'Uncontrolled', 'Dark mode', 'Search')
    await press(h, ask, 'Start all')
    await press(h, ask, 'What to look for')
    await press(h, ask, 'Speed')
    expect(h.api.answers.at(-1)!.text).toBe('Changed, from the next list of ideas on.')
    expect(labels(h, ask)).toContain('✓ Speed')
    await press(h, ask, 'In your own words')
    await h.say('start-up time')
    expect(h.chains.running()[0]).toMatchObject({ focus: 'speed', direction: 'start-up time' })
    const now = h.api.last().id
    expect(h.api.view(now).html).toContain('Changed, from the next list of ideas on.')
    await press(h, now, 'Stop')
    expect(h.api.view(now).html).toContain('Now drops what this one hasn’t finished; the ones before stay.')
    await press(h, now, 'Never mind')
    expect(labels(h, now)).toEqual(['Steer', 'What to look for', 'Stop'])
    await press(h, now, 'Stop')
    await press(h, now, 'After this one')
    expect(h.api.answers.at(-1)!.text).toBe('It stops once 1. Dark mode is done.')
    expect(h.api.view(now).html).toContain('<i>It stops once this one is done.</i>')
    await press(h, now, 'Stop')
    expect(labels(h, now)).toEqual(['Stop now', 'Never mind'])
    await press(h, now, 'Stop now')
    expect(h.api.answers.at(-1)!.text).toBe('Stopped.')
    expect(h.chains.running()).toEqual([])
    expect(h.api.view(now).html).toContain('2 left out. You stopped it.')
    // Typed works too, as in the terminal.
    await h.say('/chain stop')
    expect(h.api.last().html).toBe('No chain reaction is under way.')
  })

  test('merged: the last message says where it went, and its buttons go', async () => {
    const settled: string[] = []
    const git = { mergeBranch: async () => (settled.push('merge'), { ok: true, text: 'Merged into main.' }), discardBranch: async () => (settled.push('discard'), { ok: true, text: 'Gone.' }), pullRequest: async () => ({ ok: true, text: 'https://x', url: 'https://x' }) } as unknown as BranchGit
    const h = await paired({ chains: true, git })
    const ask = await asking(h, 'Controlled', 'Dark mode', 'Search')
    await press(h, ask, 'Start all')
    await done(h)
    await done(h)
    const end = h.api.last().id
    // Throwing them away asks twice, and says how many go.
    await press(h, end, 'Throw them all away')
    expect(settled).toEqual([])
    expect(labels(h, end)).toContain('Yes, all 2')
    await press(h, end, 'Merge all 2')
    expect(settled).toEqual(['merge'])
    await h.bridge.tick()
    expect(labels(h, end)).toEqual(['New chain reaction'])
    // A task of it, opened from Tasks, leads to the chain rather than to a branch of its own.
    await h.tap('j:2:open', end)
    expect(labels(h, h.api.last().id)).toContain('Its chain reaction')
  })

  test('Settings → Chain reactions: each button opens its choices; one set for every chain', async () => {
    const h = await paired({ chains: true })
    await h.say('/settings')
    const id = h.api.last().id
    await press(h, id, 'Chain reactions')
    expect(h.api.view(id).html).toContain('Wait: <b>10 minutes</b> for your answer')
    expect(h.api.view(id).html).toContain('Features: <b>plan first</b>, and the plan is approved by itself. With your task defaults')
    expect(labels(h, id)).toEqual(['Wait', 'Features', 'Ideas', 'Weekly limit', 'New chain reaction', 'Back'])
    await press(h, id, 'Wait')
    expect(labels(h, id)).toContain('✓ 10 min')
    await press(h, id, 'Don’t wait')
    expect(h.config().chain.wait).toBe(0)
    expect(h.api.view(id).html).toContain('it doesn’t ask')
    await press(h, id, 'Features')
    await press(h, id, 'Auto')
    await press(h, id, 'Haiku')
    await press(h, id, 'Low')
    expect(h.config().chain).toMatchObject({ build: 'auto', features: { model: 'haiku', effort: 'low' }, ideas: { model: null, effort: null } })
    await press(h, id, 'Default model')
    expect(h.config().chain.features).toEqual({ model: null, effort: 'low' })
    await press(h, id, 'Ideas')
    await press(h, id, 'Auto: try the app')
    await press(h, id, '5 at most')
    expect(h.config().chain).toMatchObject({ scout: 'auto', count: 5 })
    await press(h, id, 'Ideas')
    expect(labels(h, id)).toEqual(['Wait', 'Features', 'Ideas', 'Weekly limit', 'New chain reaction', 'Back'])
  })

  test('Settings → Chain reactions → Weekly limit: how much an uncontrolled one leaves, from the list or typed', async () => {
    const h = await paired({ chains: true })
    await h.tap('g:ch', 1)
    let id = h.api.edits.at(-1)!.id
    const html = () => h.api.view(id).html
    expect(html()).toContain('Weekly limit: an uncontrolled one <b>goes on</b>, whatever is left of it.')
    await press(h, id, 'Weekly limit')
    expect(labels(h, id)).toEqual(expect.arrayContaining(['✓ Goes on', '5% left', '10% left', '20% left', '30% left', '50% left', 'Another number']))
    await press(h, id, '20% left')
    expect(h.config().chain.keepWeekly).toBe(20)
    expect(html()).toContain('stops once <b>20%</b> of it is left, after the task at work then')
    await press(h, id, 'Another number')
    await h.say('lots')
    expect(h.api.last().html).toContain('Send a number from 0 to 95')
    await h.say('15%')
    expect(h.config().chain.keepWeekly).toBe(15)
    id = h.api.last().id
    expect(labels(h, id)).toContain('✓ 15% left')
    // Where one is started, it says so too.
    await h.say('/chain')
    await press(h, h.api.last().id, 'Uncontrolled')
    expect(h.api.view(h.api.last().id).html).toContain('until you stop it or 15% of the weekly limit is left.')
  })

  test('Steer: what you say is kept for the next ideas; it shows until then, and can be taken back', async () => {
    const h = await paired({ chains: true })
    const ask = await asking(h, 'Uncontrolled', 'Dark mode', 'Search')
    await press(h, ask, 'Start all')
    await press(h, ask, 'Steer')
    expect(h.api.last().html).toContain('What should it keep in mind for its next ideas?')
    await h.say('More for <small> phones')
    let now = h.api.last().id
    expect(h.api.view(now).html).toContain('Noted, for the next list of ideas. One is left on this one.')
    expect(h.api.view(now).html).toContain('💬 “More for &lt;small&gt; phones” <i>for the next ideas</i>')
    expect(kb(h, ask)).toEqual([])
    // A reply to its message does it too, and so does the command.
    await h.reply(now, 'and offline')
    now = h.api.last().id
    await h.say('/chain steer and faster')
    expect(h.api.last().html).toContain('💬 “and faster”')
    now = h.api.last().id
    expect(h.store.queued()).toHaveLength(1)
    await press(h, now, 'What to look for')
    expect(h.api.view(now).html).toContain('<b>Said since then</b>\n<b>1.</b> “More for &lt;small&gt; phones” <i>for the next ideas</i>\n<b>2.</b> “and offline”')
    await h.tap(choice(h.api.view(now), 'and offline'), now)
    expect(h.api.answers.at(-1)!.text).toBe('Taken back.')
    expect(h.api.view(now).html).not.toContain('and offline')
    await done(h)
    await done(h)
    const scout = h.store.getJob(h.chains.running()[0]!.job!)!
    expect(scout.source).toBe('scout')
    expect(scout.prompt).toContain('- "More for <small> phones"\n- "and faster"')
    expect(h.api.last().html).not.toContain('💬')
  })

  test('a screenshot steers as well: after Steer, or as a reply, several at once included', async () => {
    const h = await paired({ chains: true })
    const ask = await asking(h, 'Controlled', 'Dark mode', 'Search')
    await press(h, ask, 'Steer')
    await h.sendFile('s1', 'look.png', 'png', 'More like this')
    const now = h.api.last().id
    expect(h.api.view(now).html).toContain('💬 “More like this”')
    await h.sendFile('s2', 'a.png', '1', undefined, 'album-1', now)
    await h.sendFile('s3', 'b.png', '2', undefined, 'album-1', now)
    h.later.splice(0).forEach(run => run())
    await Bun.sleep(0)
    expect(h.chains.running()[0]).toMatchObject({ attachments: ['look.png', 'a.png', 'b.png'], notes: [{ text: 'More like this' }, { text: 'Look at the files I attached.' }] })
    // No task card came of any of it.
    expect(h.api.sent.some(m => m.html.includes('attached</b>'))).toBe(false)
    await press(h, h.api.last().id, 'Start all')
    expect(h.store.getJob(h.chains.running()[0]!.job!)!.attachments).toHaveLength(3)
  })

  test('screenshots go on the card of a new one while that’s the card you’re on, and start with it', async () => {
    const h = await paired({ chains: true })
    await h.say('/chain')
    let card = h.api.last().id
    expect(h.api.view(card).html).toContain('📎 <i>Send screenshots or files here to show what you mean.</i>')
    await h.sendFile('s1', 'look.png', 'png', 'calmer, like this')
    expect(h.api.deleted).toContain(card)
    card = h.api.last().id
    expect(h.api.view(card).html).toContain('in your words: “calmer, like this”')
    expect(h.api.view(card).html).toContain('📎 <b>1 file</b> for it. Send more here, or remove it below.')
    await h.sendFile('s2', 'more.png', 'png')
    card = h.api.last().id
    await press(h, card, 'Remove the 2 files')
    expect(h.api.view(card).html).toContain('📎 <i>Send screenshots')
    // Asked for your words, a screenshot alone still leaves room for them.
    await press(h, card, 'Change your words')
    await h.sendFile('s3', 'last.png', 'png')
    await h.say('calm and quick')
    card = h.api.last().id
    expect(h.api.view(card).html).toContain('in your words: “calm and quick”')
    await press(h, card, 'Folder')
    await press(h, card, 'Find by name')
    await h.say('beta')
    card = h.api.last().id
    await h.tap(choice(h.api.view(card), /^beta$/), card)
    await press(h, card, 'Start')
    expect(h.store.getJob(1)!.attachments).toEqual([expect.stringMatching(/-last\.png$/)])
    // They were for that one: the next starts without.
    await h.chains.stop(1, { now: true })
    await h.say('/chain')
    expect(h.api.last().html).toContain('📎 <i>Send screenshots')

    // A task card further down is the one you're on; and so is a new one, once the chain's was left alone for long.
    await h.say('Fix the login')
    await h.sendFile('s4', 'login.png', 'png')
    expect(h.api.last().html).toContain('<b>1 attached</b>')
    await press(h, h.api.last().id, 'Discard')
    await h.say('/chain')
    h.advance(2 * 60 * 60_000)
    await h.sendFile('s5', 'x.png', 'png', 'What is this?')
    expect(h.api.last().html).toContain('<b>1 attached</b>')
  })

  test('Status names it, with a button; a long list keeps every idea in one message, and In full sends the rest', async () => {
    const h = await paired({ chains: true })
    const long = `IDEAS\n${Array.from({ length: 12 }, (_, i) => `${i + 1}. Idea number ${i + 1}\nWhy: ${'It saves everyone a lot of time. '.repeat(12)}\nWhat: ${'Build it with care. '.repeat(40)}`).join('\n')}`
    await h.say('/chain')
    let card = h.api.last().id
    await press(h, card, 'Folder')
    await press(h, card, 'Find by name')
    await h.say('beta')
    card = h.api.last().id
    await h.tap(choice(h.api.view(card), /^beta$/), card)
    await press(h, card, 'Start')
    await done(h, long)
    const ask = h.api.last()
    expect(ask.html.length).toBeLessThan(4096)
    for (let i = 1; i <= 12; i++) expect(ask.html).toContain(`Idea number ${i}<`)
    await press(h, ask.id, 'In full')
    expect(h.api.documents.at(-1)).toMatchObject({ filename: 'ideas-1-1.md', content: expect.stringContaining('**12. Idea number 12**') })
    await h.say('/status')
    const status = h.api.last().id
    expect(h.api.view(status).html).toContain('<b>Chain reactions</b>\nbeta: 12 ideas to pick from')
    await press(h, status, 'Pick for beta')
    expect(h.api.last().html).toContain('12 ideas. Which ones?')
  })
})

describe('limit resets', () => {
  const HELD = { kind: 'weekly', left: 1, until: 'Oct 20', untilAt: Date.UTC(2026, 9, 20, 23, 59) }
  const link = (h: Harness, id: number) => kb(h, id).flat().find(b => 'url' in b && b.url)

  test('a task stopped by a limit: where to reset it, and that it goes on by itself then', async () => {
    const h = await paired()
    const job = await running(h)
    await h.runner.onHook('StopFailure', job.id, { error: 'rate_limit', error_details: 'resets in 3h' })
    await Bun.sleep(0)
    let msg = h.api.last()
    expect(msg.html).toContain('If you have a limit reset, use it on claude.ai and this goes on by itself a few minutes later.')
    expect(link(h, msg.id)).toEqual({ text: 'Limit resets on claude.ai', url: 'https://claude.ai/settings/usage' })
    // Known to have one, it says which, and until when.
    h.store.kvSet('limits', { ...h.runner.limits(), resets: [HELD] })
    await h.bridge.notify({ type: 'limit', job: h.store.getJob(job.id)!, at: null })
    msg = h.api.last()
    expect(msg.html).toContain('🎟 <b>1 weekly limit reset</b> to use by Oct 20')
    expect(link(h, msg.id)!.text).toBe('Use it on claude.ai')
  })

  test('another chat at a limit: the same, and that it goes on by itself only where it does', async () => {
    const h = await paired()
    const c = { sessionId: 'vscode-9', cwd: '/w', title: 'Parser', lastPrompt: null, lastReply: null, updatedAt: h.now(), model: null, permissionMode: null, limit: null } as never
    await h.bridge.notify({ type: 'session_limit', chat: c, where: 'VS Code', at: h.now() + 3_600_000, window: 'five_hour', autoAt: h.now() + 3_700_000 })
    expect(h.api.last().html).toContain('use it on claude.ai and this goes on by itself')
    expect(link(h, h.api.last().id)!.url).toBe('https://claude.ai/settings/usage')
    h.store.kvSet('limits', { resets: [HELD] })
    await h.bridge.notify({ type: 'session_limit', chat: c, where: 'VS Code', at: h.now() + 3_600_000, window: 'five_hour' })
    expect(h.api.last().html).toContain('🎟 <b>1 weekly limit reset</b> to use by Oct 20')
    expect(h.api.last().html).not.toContain('goes on by itself')
  })

  test('one that Claude Code names is a message of its own; one that was used says what goes on', async () => {
    const h = await paired()
    await h.bridge.notify({ type: 'reset_offer', resets: [{ ...HELD, until: 'Oct 20 at 1:45am' }], last: false })
    let msg = h.api.last()
    expect(msg.html).toBe('🎟 <b>You have 1 weekly limit reset (use it by Oct 20 at 1:45am)</b>. It gives you the limit back right away.')
    expect(msg.silent).toBeFalsy()
    expect(link(h, msg.id)!.text).toBe('Use it on claude.ai')
    await h.bridge.notify({ type: 'limit_reset', window: 'seven_day', early: true, left: 100, resetsAt: null, jobs: [3, 4], chats: 0 })
    msg = h.api.last()
    expect(msg.html).toBe('🔋 <b>Your weekly limit was reset early</b>: 100% of it is there. #3 and #4 go on.')
    expect(msg.silent).toBeFalsy()
    // On its usual day, it doesn't wake you.
    await h.bridge.notify({ type: 'limit_reset', window: 'seven_day', early: false, left: 98, resetsAt: h.now() + 7 * 86_400_000, jobs: [], chats: 0 })
    expect(h.api.last()).toMatchObject({ silent: true, html: expect.stringContaining('<b>Your weekly limit has reset</b>: 98% of it is there. The next reset is') })
  })

  test('Status asks for the numbers first, and keeps showing a reset you have', async () => {
    let asked = 0
    const h: Harness = await paired({
      usage: {
        fresh: async () => {
          asked++
          h.store.kvSet('limits', { sevenDay: { usedPct: 97, resetsAt: h.now() + 86_400_000 }, updatedAt: h.now(), resets: [HELD] })
        },
      },
    })
    await h.say(KEYS.status)
    const id = h.api.last().id
    expect(asked).toBe(1)
    expect(h.api.view(id).html).toContain('97%')
    expect(h.api.view(id).html).toContain('🎟 <b>1 weekly limit reset</b> to use by Oct 20')
    expect(link(h, id)!.text).toBe('Use it on claude.ai')
    await press(h, id, 'Refresh')
    expect(asked).toBe(2)
  })
})
