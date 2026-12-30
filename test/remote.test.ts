// Remote access in the daemon, end to end through a real relay: an app pairs, syncs, queues
// tasks and answers requests, under the machine's own rules.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { AppClient, newIdentity, parsePairingLink, peerId, type Event, type HostSession, type MacInfo, type MachineConnection, type MachineMessage, type Request, type Role, type SignInInfo, type Snapshot, type State, type UpdateInfo } from '@afterhours/protocol'
import { testRelay, type TestRelay } from '../relay/test/target'
import type { Chat, ChatSource } from '../src/daemon/chats'
import { runCommand } from '../src/daemon/commands'
import { FolderMap } from '../src/daemon/folders'
import { PowerControl } from '../src/daemon/power'
import type { Notice } from '../src/daemon/notify'
import { Remote } from '../src/daemon/remote'
import { RemoteDb } from '../src/daemon/remote/db'
import { FEATURES } from '../src/daemon/remote/router'
import { Runner } from '../src/daemon/runner'
import { Store } from '../src/daemon/store'
import type { RouterDeps } from '../src/daemon/remote/router'
import type { SwitchState } from '../src/daemon/account'
import { git } from '../src/daemon/system'
import { Chains } from '../src/daemon/chains'
import { Playbooks } from '../src/daemon/playbooks'
import { codeRoots, DEFAULT_CONFIG, type Config } from '../src/shared/config'
import type { Job } from '../src/shared/types'
import { FakePower, FakeTmux } from './fakes'

let relay: TestRelay
let dir: string
const cleanups: (() => void)[] = []

beforeEach(async () => {
  conversations = []
  relay = await testRelay()
  dir = mkdtempSync(join(tmpdir(), 'cq-remote-'))
})

afterEach(async () => {
  for (const c of cleanups.splice(0)) c()
  await relay.stop()
  rmSync(dir, { recursive: true, force: true })
})

async function until(check: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out')
    await Bun.sleep(10)
  }
}

let restarts = 0
/** What was pushed, through a stand-in for Expo's push service. */
let pushed: { to: string; title: string; body: string; data: Record<string, unknown> }[] = []
const expoFetch = (async (_url: string, init?: RequestInit) => {
  const batch = JSON.parse(String(init?.body)) as typeof pushed
  pushed.push(...batch)
  return Response.json({ data: batch.map((_, i) => ({ status: 'ok', id: `t${pushed.length}-${i}` })) })
}) as unknown as typeof fetch

/** The conversations the fake machine has; tests add to it. */
let conversations: Chat[] = []
const chats: ChatSource = {
  list: () => conversations,
  recent: () => ({ chats: conversations, more: false }),
  each: folder => conversations.filter(c => !folder || c.cwd === folder),
  get: id => conversations.find(c => c.sessionId === id) ?? null,
  nameOf: job => conversations.find(c => c.sessionId === job.sessionId)?.title ?? job.name,
  dropOldName: () => {},
  dropOldNames: () => 0,
  rename: (id, title) => {
    const c = conversations.find(x => x.sessionId === id)
    if (c) c.title = title
    return Boolean(c)
  },
  next: folder => ({ chat: conversations.find(c => c.cwd === folder) ?? null, job: null }),
  settleNames: () => {},
}

function machine(o: { remote?: Partial<Config['remote']>; mac?: FakePower; account?: RouterDeps['account']; signIn?: RouterDeps['signIn']; digest?: RouterDeps['digest']; playbooks?: boolean; chains?: boolean; updates?: RouterDeps['updates']; usage?: RouterDeps['usage']; openInVsCode?: RouterDeps['openInVsCode'] } = {}) {
  const projects = join(dir, 'projects')
  const project = join(projects, 'shop')
  const outside = join(dir, 'elsewhere')
  mkdirSync(project, { recursive: true })
  mkdirSync(outside, { recursive: true })
  let config: Config = {
    ...DEFAULT_CONFIG,
    defaults: { ...DEFAULT_CONFIG.defaults, model: 'haiku' },
    remote: { ...DEFAULT_CONFIG.remote, enabled: true, relay: relay.url, name: 'build-box', allowedRoots: [projects], ...o.remote },
    folders: { roots: [projects], maxDepth: 6 },
  }
  let homeFolder: string | undefined
  const store = new Store(':memory:')
  const folders = new FolderMap({ roots: () => codeRoots(config), store, now: Date.now, log: () => {}, watch: false })
  let remote: Remote | null = null
  const runner = new Runner({
    store,
    tmux: new FakeTmux(),
    notify: n => remote?.notice(n.type, n),
    config: () => config,
    saveConfig: c => {
      config = c
    },
    now: Date.now,
    claudePath: '/bin/claude',
    selfCommand: ['/bin/cq'],
    port: 7787,
    home: dir,
    jobsDir: join(dir, 'jobs'),
    scripts: { hook: '/bin/true', status: '/bin/true' },
    writeFile: () => {},
    sessionHolders: () => [],
    git: { head: async () => null, diffStat: async () => null, worktree: async () => null, commitAll: async () => false, snapshot: async () => null },
    killPid: () => {},
    log: () => {},
    sleep: async () => {},
  })
  const mac = o.mac
    ? new PowerControl({ system: o.mac, store, runner, config: () => config, saveConfig: c => (config = c), notify: n => remote?.notice(n.type, n), now: Date.now, log: () => {}, later: () => {} })
    : null
  const chains = o.chains ? new Chains({ store, runner, git, config: () => config, notify: n => remote?.notice(n.type, n), now: Date.now, log: () => {} }) : undefined
  remote = new Remote({
    account: o.account,
    signIn: o.signIn,
    chains,
    digest: o.digest,
    updates: o.updates,
    usage: o.usage,
    openInVsCode: o.openInVsCode,
    playbooks: o.playbooks ? new Playbooks({ store, runner, now: Date.now, log: () => {}, isolate: () => false }) : undefined,
    mac,
    store,
    runner,
    chats,
    folders,
    config: () => config,
    home: () => homeFolder,
    saveConfig: c => (config = c),
    command: (text, guard, sees, here) =>
      runCommand(text, { runner, store, config: () => config, saveConfig: c => (config = c), now: Date.now, source: here ? 'cli' : 'remote', guard, sees, chats, mac }),
    version: '0.1.0-test',
    git,
    uploadsDir: join(dir, 'uploads'),
    claudeDir: join(dir, 'claude'),
    claudeJson: join(dir, 'claude.json'),
    claudePath: '/usr/bin/true',
    logPath: join(dir, 'cqd.log'),
    reportsPath: join(dir, 'logs', 'app-reports.log'),
    push: { url: 'http://expo.test/send', fetch: expoFetch, sleep: async () => {} },
    restart: () => restarts++,
    log: () => {},
    now: Date.now,
    identityPath: join(dir, 'identity.json'),
    relayDb: ':memory:',
    relayMoveMs: 100,
  })
  remote.apply()
  cleanups.push(() => {
    remote!.stop()
    // A folder browsed in the test is looked at again a moment later: not after the database closes.
    folders.stopWatching()
    store.close()
  })
  return {
    remote,
    chains: chains!,
    store,
    runner,
    project,
    outside,
    folders,
    config: () => config,
    setHome: (path: string | undefined) => {
      homeFolder = path
    },
    setRemote: (patch: Partial<Config['remote']>) => {
      config = { ...config, remote: { ...config.remote, ...patch } }
    },
  }
}

async function pairedApp(m: ReturnType<typeof machine>, o: { role?: Role; name?: string } = {}) {
  await until(() => m.remote.status().connected)
  const offer = m.remote.openOffer({ role: o.role ?? 'owner', autoApprove: true })
  if (typeof offer === 'string') throw new Error(offer)
  const client = new AppClient({
    identity: newIdentity(),
    device: { name: o.name ?? 'Test phone', platform: 'test', app: 'afterhours-test/0' },
    timing: { retryMs: 50, maxRetryMs: 200 },
  })
  cleanups.unshift(() => client.close())
  const result = await client.pair(offer.link)
  const record = { id: result.machine.id, name: result.machine.name, relay: result.machine.relay }
  const events: Event[] = []
  const snapshots: Snapshot[] = []
  const conn = client.connect(record)
  conn.on('event', e => events.push(e))
  conn.on('snapshot', s => snapshots.push(s))
  await until(() => conn.status === 'connected' && snapshots.length > 0)
  return { client, conn, record, events, snapshots, id: client.o.identity }
}

describe('remote access', () => {
  test('a hosted relay is used even while this machine runs its own for the app inside Telegram', async () => {
    const m = machine({ remote: { serve: { port: 0 }, publicUrl: 'https://mac.example.ts.net' } })
    const app = await pairedApp(m)
    expect(app.snapshots[0]!.relay).toBe(relay.url)
    // Its own relay still runs, serving the app inside Telegram.
    expect(m.remote.status().serving?.listening).toBeGreaterThan(0)
  })

  test('its own relay, at its public address, is reached on this machine', async () => {
    const m = machine({ remote: { serve: { port: 0 }, publicUrl: 'https://mac.example.ts.net', relay: 'wss://mac.example.ts.net/v1' } })
    await until(() => m.remote.status().connected)
    expect(m.remote.status().relay).toBe('wss://mac.example.ts.net/v1')
  })

  test('owners keep the computer awake and put it to sleep from their phone; nobody else may; apps are not quit', async () => {
    const sys = new FakePower()
    const m = machine({ mac: sys })
    const owner = await pairedApp(m)
    expect(owner.snapshots[0]!.features).toContain('mac')
    expect(owner.snapshots[0]!.policy.allowMac).toBe(true)
    const status = await owner.conn.request({ type: 'mac', action: 'status' })
    expect(status.data as MacInfo).toMatchObject({ kind: 'mac', apps: [], quitFirst: [], keepAwake: true })
    expect(await owner.conn.request({ type: 'mac', action: 'quit', pid: 9002 })).toMatchObject({ ok: false, code: 'unsupported' })
    expect(await owner.conn.request({ type: 'mac', action: 'keepAwake', on: false })).toMatchObject({ ok: true })
    expect(m.config().keepAwake).toBe(false)
    expect((status.data as MacInfo).reach).toEqual({ on: false, plugged: null, holding: false, note: null })
    expect(await owner.conn.request({ type: 'mac', action: 'alwaysReachable', on: true })).toMatchObject({ ok: true })
    expect(m.config().alwaysReachable).toBe(true)
    expect(((await owner.conn.request({ type: 'mac', action: 'status' })).data as MacInfo).reach).toMatchObject({ on: true, plugged: true })
    expect((await owner.conn.request({ type: 'mac', action: 'sleep' })).ok).toBe(true)
    await until(() => owner.events.some(e => e.notice.type === 'sleeping'))
    expect(owner.events.find(e => e.notice.type === 'sleeping')!.notice).toEqual({ type: 'sleeping', by: 'Test phone', quit: [] })
    // Looking changes nothing and isn't audited; the rest is.
    expect(m.remote.auditLog(20).filter(e => e.action === 'mac').map(e => `${e.detail}${e.ok ? '' : ' (refused)'}`)).toEqual(['sleep', 'alwaysReachable on', 'keepAwake off', 'quit 9002 (refused)'])

    const operator = await pairedApp(m, { role: 'operator', name: 'Other phone' })
    expect(await operator.conn.request({ type: 'mac', action: 'status' })).toMatchObject({ ok: false, code: 'forbidden' })
    // The switch limits other devices; the owner's own phone keeps the controls.
    m.setRemote({ allowMac: false })
    expect(await owner.conn.request({ type: 'mac', action: 'status' })).toMatchObject({ ok: true })
    expect(owner.snapshots[0]!.policy.other?.allowMac).toBe(true)
  })

  test('a machine that is not a Mac offers no Mac controls', async () => {
    const m = machine()
    const app = await pairedApp(m)
    expect(app.snapshots[0]!.features).not.toContain('mac')
    expect(await app.conn.request({ type: 'mac', action: 'status' })).toMatchObject({ ok: false, code: 'unsupported' })
  })

  test('moving to another relay: connected apps hear the new address first, then the machine moves there', async () => {
    const m = machine()
    const app = await pairedApp(m)
    const other = await testRelay()
    cleanups.push(() => void other.stop())
    m.setRemote({ relay: other.url })
    m.remote.apply()
    await until(() => app.events.some(e => e.notice.type === 'relay'))
    expect(app.events.find(e => e.notice.type === 'relay')!.notice).toEqual({ type: 'relay', url: other.url })
    // An app following it there reaches the machine, with no pairing again.
    const there = app.client.connect({ ...app.record, relay: other.url })
    await until(() => there.status === 'connected')
    const reply = await there.request({ type: 'snapshot' })
    expect(reply.ok).toBe(true)
  })

  test('a paired app gets a snapshot with the machine, its role and the rules', async () => {
    const m = machine()
    const app = await pairedApp(m)
    const snap = app.snapshots[0]!
    expect(snap.machine.name).toBe('build-box')
    expect(snap.role).toBe('owner')
    // The address apps should use from now on.
    expect(snap.relay).toBe(relay.url)
    // An owner's own device can do it all; the switches (here, bypass off) are what others go by.
    expect(snap.policy.allowBypass).toBe(true)
    expect(snap.policy.other).toMatchObject({ allowBypass: false, allowScreens: true, allowTyping: true })
    expect(snap.policy.allowedRoots[0]).toEndWith('projects')
    expect(m.remote.devices().map(d => d.name)).toEqual(['Test phone'])
    const operator = await pairedApp(m, { role: 'operator', name: 'Other phone' })
    expect(operator.snapshots[0]!.policy.allowBypass).toBe(false)
    expect(operator.snapshots[0]!.policy.other).toBeUndefined()
  })

  test('tasks run only in the folders the machine allows', async () => {
    const m = machine()
    const { conn } = await pairedApp(m)
    const ok = await conn.request({ type: 'queue', folder: m.project, prompt: 'Add a dark mode toggle' })
    expect(ok.ok).toBe(true)
    expect(m.store.queued().map(j => [j.projectDir, j.prompt, j.source])).toEqual([[m.project, 'Add a dark mode toggle', 'remote']])

    const refused = await conn.request({ type: 'queue', folder: m.outside, prompt: 'Read the secrets' })
    expect(refused).toMatchObject({ ok: false, code: 'policy' })
    expect(refused.error).toContain('outside the folders')
    // The same rule applies to text commands.
    const viaCommand = await conn.request({ type: 'command', text: `q ${m.outside}: read the secrets` })
    expect(viaCommand.text).toContain('outside the folders')
    expect(m.store.queued()).toHaveLength(1)
  })

  test('the same task sent again while it waits is the one already queued', async () => {
    const m = machine()
    const { conn } = await pairedApp(m)
    const first = await conn.request({ type: 'queue', folder: m.project, prompt: 'How much RAM does it use?' })
    const again = await conn.request({ type: 'queue', folder: m.project, prompt: 'How much RAM does it use? ' })
    expect(again.text).toBe(`Already queued as #${(first.data as { job: { id: number } }).job.id}.`)
    expect(m.store.queued()).toHaveLength(1)
    // Other words, or trying it three ways, are tasks of their own.
    await conn.request({ type: 'queue', folder: m.project, prompt: 'How much disk does it use?' })
    await conn.request({ type: 'queue', folder: m.project, prompt: 'Compare', options: { model: 'opus', group: 'g1' } })
    await conn.request({ type: 'queue', folder: m.project, prompt: 'Compare', options: { model: 'sonnet', group: 'g1' } })
    expect(m.store.queued()).toHaveLength(4)
  })

  test("tasks that skip permission prompts need the machine's yes", async () => {
    const m = machine()
    // An owner's phone can, as the owner's chat can; another device needs the switch.
    const owner = await pairedApp(m)
    expect((await owner.conn.request({ type: 'queue', folder: m.project, prompt: 'owner yolo', options: { mode: 'bypassPermissions' } })).ok).toBe(true)
    const { conn } = await pairedApp(m, { role: 'operator', name: 'Other phone' })
    const refused = await conn.request({ type: 'queue', folder: m.project, prompt: 'x', options: { mode: 'bypassPermissions' } })
    expect(refused).toMatchObject({ ok: false, code: 'policy' })
    m.setRemote({ allowBypass: true })
    const allowed = await conn.request({ type: 'queue', folder: m.project, prompt: 'x', options: { mode: 'bypassPermissions' } })
    expect(allowed.ok).toBe(true)
  })

  test('viewers can look but not act; typing can be turned off', async () => {
    const m = machine()
    const viewer = await pairedApp(m, { role: 'viewer', name: 'Tablet' })
    const queued = await viewer.conn.request({ type: 'queue', folder: m.project, prompt: 'x' })
    expect(queued).toMatchObject({ ok: false, code: 'forbidden' })
    expect((await viewer.conn.request({ type: 'snapshot' })).ok).toBe(true)

    const owner = await pairedApp(m)
    const operator = await pairedApp(m, { role: 'operator', name: 'Other phone' })
    m.setRemote({ allowTyping: false })
    expect(await operator.conn.request({ type: 'say', text: 'hello' })).toMatchObject({ ok: false, code: 'policy' })
    expect(await operator.conn.request({ type: 'keys', keys: ['Enter'] })).toMatchObject({ ok: false, code: 'policy' })
    expect(await owner.conn.request({ type: 'command', text: `trust ${m.project}` })).toMatchObject({ ok: false, code: 'policy' })
  })

  test('writing into a chat that skips permission prompts needs the machine\'s yes, and so does making it the default', async () => {
    const m = machine()
    const { conn } = await pairedApp(m, { role: 'operator', name: 'Other phone' })
    conversations = [
      {
        sessionId: '3f0c2a9e-0000-4000-8000-000000000001',
        cwd: m.project,
        title: 'Refactor the checkout',
        lastPrompt: null,
        lastReply: null,
        updatedAt: Date.now(),
        model: 'claude-sonnet-5-5',
        permissionMode: 'bypassPermissions',
        limit: null,
        where: null,
        busy: false,
        running: false,
      },
    ]
    const refused = await conn.request({ type: 'chat.write', session: conversations[0]!.sessionId, text: 'Carry on' })
    expect(refused).toMatchObject({ ok: false, code: 'policy' })
    expect(m.store.queued()).toHaveLength(0)
    // Commands are the owner's; an owner can make it the default, as the owner's chat can.
    expect(await conn.request({ type: 'command', text: 'defaults yolo' })).toMatchObject({ ok: false, code: 'forbidden' })
    expect(m.config().defaults.execMode).toBe('auto')

    m.setRemote({ allowBypass: true })
    const allowed = await conn.request({ type: 'chat.write', session: conversations[0]!.sessionId, text: 'Carry on' })
    expect(allowed.ok).toBe(true)
    expect(m.store.queued().map(j => [j.sessionId, j.execMode, j.prompt])).toEqual([[conversations[0]!.sessionId, 'bypassPermissions', 'Carry on']])
  })

  test('a reply to a chat left in plan mode runs in your usual mode, and says how it runs', async () => {
    const m = machine()
    const { conn } = await pairedApp(m)
    conversations = [
      { sessionId: '3f0c2a9e-0000-4000-8000-000000000002', cwd: m.project, title: 'Notion pages', lastPrompt: null, lastReply: null, updatedAt: Date.now(), model: 'claude-haiku-4-5', permissionMode: 'plan', limit: null, where: null, busy: false, running: false },
    ]
    const r = await conn.request({ type: 'chat.write', session: conversations[0]!.sessionId, text: 'Okay then do it' })
    expect(r.ok).toBe(true)
    const job = m.store.queued()[0]!
    expect([job.plan, job.review, job.execMode]).toEqual([m.config().defaults.plan, m.config().defaults.review, m.config().defaults.execMode])
    expect(r.text).toMatch(/^Sent to “Notion pages” as #\d+ · .+Haiku/)
  })

  test('an owner switches the Claude account: the link, the code (never audited), and others can’t', async () => {
    let state: SwitchState = { stage: 'idle' }
    const codes: string[] = []
    const m = machine({
      account: {
        current: () => state,
        status: async () => ({ loggedIn: true, email: 'me@example.com', plan: 'pro', method: 'claude.ai', endsAt: 5_000 }),
        start: async () => (state = { stage: 'link', url: 'https://claude.com/cai/oauth/authorize?state=x', since: 0 }),
        code: async c => (codes.push(c), (state = { stage: 'checking' })),
        cancel: async () => (state = { stage: 'failed', reason: 'Stopped.' }),
        signOut: async () => true,
      },
    })
    const owner = await pairedApp(m)
    const operator = await pairedApp(m, { role: 'operator', name: 'Other phone' })
    expect(await operator.conn.request({ type: 'account' })).toMatchObject({ ok: false, code: 'forbidden' })
    expect(await owner.conn.request({ type: 'account' })).toMatchObject({ ok: true, data: { loggedIn: true, plan: 'pro', switch: { stage: 'idle' } } })
    expect(await owner.conn.request({ type: 'account', action: 'switch' })).toMatchObject({ ok: true, data: { switch: { stage: 'link', url: 'https://claude.com/cai/oauth/authorize?state=x' } } })
    expect(await owner.conn.request({ type: 'account', action: 'code', code: 'SECRET-CODE' })).toMatchObject({ ok: true, data: { switch: { stage: 'checking' } } })
    expect(codes).toEqual(['SECRET-CODE'])
    const audit = (await owner.conn.request({ type: 'audit', limit: 20 })).data as { entries: { action: string; detail: string | null }[] }
    expect(JSON.stringify(audit)).not.toContain('SECRET-CODE')
    expect(audit.entries.filter(e => e.action === 'account').map(e => e.detail)).toEqual(expect.arrayContaining(['switch', 'code']))
  })

  test('signed out: every app hears it with the state, and the account says it whatever Claude Code thinks', async () => {
    let info: SignInInfo = { signedIn: true, since: null, endsAt: 5_000 }
    const m = machine({
      signIn: () => info,
      account: { current: () => ({ stage: 'idle' }), status: async () => ({ loggedIn: true, email: null, plan: 'pro', method: 'claude.ai', endsAt: 5_000 }), start: async () => ({ stage: 'idle' }), code: async () => ({ stage: 'idle' }), cancel: async () => ({ stage: 'idle' }), signOut: async () => true },
    })
    const { conn, snapshots } = await pairedApp(m)
    expect(snapshots[0]).toMatchObject({ signIn: info, features: expect.arrayContaining(['account.state', 'chat.name']) })
    m.remote.tick()
    const states: State[] = []
    conn.on('state', s => states.push(s))
    info = { signedIn: false, since: 7, endsAt: null }
    m.remote.tick()
    await until(() => states.some(s => s.signIn?.signedIn === false))
    expect(await conn.request({ type: 'account' })).toMatchObject({ ok: true, data: { loggedIn: false } })
  })

  test('a task names the chat it starts, and a folder says which chat is its last', async () => {
    const m = machine()
    const { conn } = await pairedApp(m)
    conversations = [{ sessionId: 'a', cwd: m.project, title: 'Checkout speed', lastPrompt: null, lastReply: null, updatedAt: 1, model: null, permissionMode: null, limit: null, where: null, busy: false, running: false }]
    expect(await conn.request({ type: 'chats', folder: m.project })).toMatchObject({ ok: true, data: { chats: [{ session: 'a' }], last: { session: 'a', title: 'Checkout speed' }, lastJob: null } })
    // Across every folder there's no last one.
    expect(Object.keys((await conn.request({ type: 'chats' })).data as object)).toEqual(['chats', 'more'])
    const sent = await conn.request({ type: 'queue', folder: m.project, prompt: 'Go', options: { policy: 'new', name: ' Dark mode ' } })
    expect(sent).toMatchObject({ ok: true, data: { job: { name: 'Dark mode' } } })
  })

  test('the digest: anyone sees it; an operator merges its PRs (audited); only an owner sets its time', async () => {
    const merged: string[] = []
    const digest = {
      at: 1,
      since: 0,
      counts: { done: 0, failed: 0, waiting: 0, prs: 1 },
      failed: [],
      waiting: [],
      prs: [{ url: 'https://github.com/me/shop/pull/7', repo: 'shop', number: 7, title: 'Change 7', draft: false }],
      done: [],
      limits: { fiveHour: null, sevenDay: null },
      prsNote: null,
    }
    const m = machine({ digest: { build: async () => digest, merge: async url => (merged.push(url), { ok: true, text: 'Merged shop #7.' }) } })
    const owner = await pairedApp(m)
    expect(owner.snapshots[0]!.features).toContain('digest')
    expect(owner.snapshots[0]!.digestAt).toBe('21:00')
    const viewer = await pairedApp(m, { role: 'viewer', name: 'TV' })
    expect(await viewer.conn.request({ type: 'digest' })).toMatchObject({ ok: true, data: digest })
    expect(await viewer.conn.request({ type: 'pr.merge', url: digest.prs[0]!.url })).toMatchObject({ ok: false, code: 'forbidden' })
    const operator = await pairedApp(m, { role: 'operator', name: 'Tablet' })
    expect(await operator.conn.request({ type: 'pr.merge', url: digest.prs[0]!.url })).toMatchObject({ ok: true, text: 'Merged shop #7.' })
    expect(merged).toEqual([digest.prs[0]!.url])
    expect(await operator.conn.request({ type: 'settings.digest', at: '22:30' })).toMatchObject({ ok: false, code: 'forbidden' })
    expect(await owner.conn.request({ type: 'settings.digest', at: '25:00' })).toMatchObject({ ok: false })
    expect(await owner.conn.request({ type: 'settings.digest', at: '22:30' })).toMatchObject({ ok: true, data: { at: '22:30' } })
    expect(m.config().digest.at).toBe('22:30')
    expect(await owner.conn.request({ type: 'settings.digest', at: null })).toMatchObject({ ok: true })
    expect(m.config().digest.at).toBeNull()

    // What its work is called: the owner's to say, and shown before it's saved.
    expect(owner.snapshots[0]!.features).toContain('naming')
    expect(owner.snapshots[0]!.naming).toEqual({ label: null, branches: null, example: { chat: 'Add a dark mode toggle', branch: 'add-a-dark-mode-toggle', commit: 'Add a dark mode toggle' } })
    expect(await operator.conn.request({ type: 'settings.naming', label: 'AH' })).toMatchObject({ ok: false, code: 'forbidden' })
    expect(await operator.conn.request({ type: 'command', text: 'label AH' })).toMatchObject({ ok: false, code: 'forbidden' })
    expect(await operator.conn.request({ type: 'command', text: 'Branches x/{words}' })).toMatchObject({ ok: false, code: 'forbidden' })
    expect(m.config().naming).toEqual({ label: null, branches: null })
    expect(await owner.conn.request({ type: 'settings.naming', branches: 'feature/{words}', dry: true })).toMatchObject({ ok: true, data: { example: { branch: 'feature/add-a-dark-mode-toggle' } } })
    expect(m.config().naming).toEqual({ label: null, branches: null })
    expect(await owner.conn.request({ type: 'settings.naming', branches: 'my feature' })).toMatchObject({ ok: false, code: 'invalid', error: expect.stringContaining('{words}') })
    expect(await owner.conn.request({ type: 'settings.naming', label: ' AH ' })).toMatchObject({ ok: true, data: { label: 'AH', example: { commit: 'AH #14: Add a dark mode toggle' } } })
    expect(await owner.conn.request({ type: 'settings.naming', branches: 'feature/{words}' })).toMatchObject({ ok: true, data: { label: 'AH', branches: 'feature/{words}' } })
    expect(await owner.conn.request({ type: 'settings.naming', label: '' })).toMatchObject({ ok: true, text: expect.stringContaining('No label') })
    expect(m.config().naming).toEqual({ label: null, branches: 'feature/{words}' })
    // Audited, the viewer's refused try included.
    const audit = (await owner.conn.request({ type: 'audit', limit: 20 })).data as { entries: { action: string; detail: string | null; ok: boolean }[] }
    expect(audit.entries.filter(e => e.action === 'pr.merge').map(e => `${e.detail}${e.ok ? '' : ' (refused)'}`).sort()).toEqual(['me/shop/pull/7', 'me/shop/pull/7 (refused)'])
  })

  test('chain reactions: an operator starts, answers and stops one; every app sees it live; its settings are the owner’s', async () => {
    const m = machine({ chains: true })
    const owner = await pairedApp(m)
    expect(owner.snapshots[0]).toMatchObject({ features: expect.arrayContaining(['chains']), chains: [], chainSettings: { wait: 10, build: 'plan', scout: 'plan', count: 0 } })
    const viewer = await pairedApp(m, { role: 'viewer', name: 'TV' })
    const operator = await pairedApp(m, { role: 'operator', name: 'Tablet' })
    m.remote.tick()
    const states: State[] = []
    viewer.conn.on('state', s => states.push(s))

    expect(await viewer.conn.request({ type: 'chain.start', folder: m.project, kind: 'controlled' })).toMatchObject({ ok: false, code: 'forbidden' })
    expect(await operator.conn.request({ type: 'chain.start', folder: m.outside, kind: 'controlled' })).toMatchObject({ ok: false, code: 'policy' })
    const started = await operator.conn.request({ type: 'chain.start', folder: m.project, kind: 'controlled', focus: 'ui', direction: 'keep this quiet' })
    expect(started).toMatchObject({ ok: true, data: { chain: { id: 1, kind: 'controlled', focus: 'ui', stage: 'finding', round: 1 } } })
    m.remote.tick()
    await until(() => states.some(s => s.chains?.length === 1))

    // Its list: an event for every app, and the whole of it in the live state.
    const scout = m.chains.running()[0]!.job!
    m.store.updateJob(scout, { status: 'done', finishedAt: Date.now(), lastMessage: 'IDEAS\n1. Dark mode\nWhy: Nights\nWhat: A switch in Settings\n2. Search\nWhy: Speed\nWhat: A field' })
    await m.chains.tick()
    m.remote.tick()
    await until(() => viewer.events.some(e => e.notice.type === 'chain'))
    expect(viewer.events.find(e => e.notice.type === 'chain')!.notice).toMatchObject({ event: 'ideas', waited: false, last: null, chain: { stage: 'asking', ask: { kind: 'pick' }, ideas: [{ n: 1, title: 'Dark mode', why: 'Nights', what: '' }, { n: 2 }] } })
    await until(() => states.some(s => s.chains?.[0]?.ideas[0]?.what === 'A switch in Settings'))

    expect(await viewer.conn.request({ type: 'chain.answer', chain: 1, round: 1, answer: 'all' })).toMatchObject({ ok: false, code: 'forbidden' })
    expect(await operator.conn.request({ type: 'chain.answer', chain: 1, round: 1, answer: 'pick', ideas: [2] })).toMatchObject({ ok: true, text: 'Building 2. Search.', data: { chain: { stage: 'building' } } })
    expect(await owner.conn.request({ type: 'chain.answer', chain: 1, round: 7, answer: 'all' })).toMatchObject({ ok: false, code: 'gone' })
    expect(await operator.conn.request({ type: 'chain.direct', chain: 1, focus: 'speed' })).toMatchObject({ ok: true, data: { chain: { focus: 'speed' } } })

    expect(await operator.conn.request({ type: 'settings.chain', wait: 5 })).toMatchObject({ ok: false, code: 'forbidden' })
    expect(await owner.conn.request({ type: 'settings.chain', wait: 5000 })).toMatchObject({ ok: false })
    expect(await owner.conn.request({ type: 'settings.chain', wait: 5, features: { model: 'sonnet', effort: null } })).toMatchObject({ ok: true, data: { wait: 5, build: 'plan', features: { model: 'sonnet', effort: null }, ideas: { model: null, effort: null } } })
    expect(m.config().chain).toMatchObject({ wait: 5, scout: 'plan', features: { model: 'sonnet', effort: null } })
    m.remote.tick()
    await until(() => states.some(s => s.chainSettings?.wait === 5))

    expect(await operator.conn.request({ type: 'chain.stop', chain: 1, now: true })).toMatchObject({ ok: true, data: { chain: { stage: 'ended', ending: 'You stopped it.' } } })
    expect(await operator.conn.request({ type: 'chain.stop', chain: 9, now: true })).toMatchObject({ ok: false, code: 'not-found' })
    expect(await viewer.conn.request({ type: 'chains' })).toMatchObject({ ok: true, data: { chains: [{ id: 1, stage: 'ended', earlier: [] }] } })
    m.remote.tick()
    await until(() => states.at(-1)!.chains?.length === 0)
    // Audited, without what was typed.
    const audit = (await owner.conn.request({ type: 'audit', limit: 30 })).data as { entries: { action: string; detail: string | null; ok: boolean }[] }
    expect(audit.entries.filter(e => e.action.includes('chain') && e.ok).map(e => `${e.action} ${e.detail}`).reverse()).toEqual([`chain.start controlled in ${m.project}`, 'chain.answer #1 pick 2', 'chain.direct #1 speed', 'settings.chain wait, features', 'chain.stop #1 now'])
    expect(JSON.stringify(audit)).not.toContain('keep this quiet')
  })

  test('steering a chain reaction: a note and files while it runs, long ones too; how much of the week it leaves', async () => {
    const m = machine({ chains: true })
    const owner = await pairedApp(m)
    expect(owner.snapshots[0]).toMatchObject({ features: expect.arrayContaining(['chains.steer']), chainSettings: { keepWeekly: 0 } })
    const operator = await pairedApp(m, { role: 'operator', name: 'Tablet' })
    const viewer = await pairedApp(m, { role: 'viewer', name: 'TV' })
    m.remote.tick()
    const states: State[] = []
    viewer.conn.on('state', s => states.push(s))
    const upload = async (name: string) => ((await operator.conn.request({ type: 'upload', name, data: 'aGk=' })).data as { path: string }).path

    expect(await operator.conn.request({ type: 'chain.start', folder: m.project, kind: 'uncontrolled', attachments: ['/etc/hosts'] })).toMatchObject({ ok: false, code: 'invalid' })
    const long = `First this. ${'Then more of it. '.repeat(600)}And last that.`
    const started = await operator.conn.request({ type: 'chain.start', folder: m.project, kind: 'uncontrolled', direction: long, attachments: [await upload('look.png')] })
    expect(started).toMatchObject({ ok: true, data: { chain: { direction: long, attachments: ['look.png'] } } })
    // Whole for the task, and where you look it up; the live state, sent on every change, has its beginning.
    expect(m.store.getJob(m.chains.running()[0]!.job!)!.prompt).toContain('And last that.')
    m.remote.tick()
    await until(() => states.some(s => s.chains?.length === 1))
    expect(states.at(-1)!.chains![0]!.direction).toHaveLength(2000)
    expect(await viewer.conn.request({ type: 'chains' })).toMatchObject({ data: { chains: [{ direction: long }] } })

    // Its search is at work: one that still waited would take the note in at once.
    m.store.updateJob(m.chains.running()[0]!.job!, { status: 'running' })
    expect(await viewer.conn.request({ type: 'chain.direct', chain: 1, note: 'hi' })).toMatchObject({ ok: false, code: 'forbidden' })
    expect(await operator.conn.request({ type: 'chain.direct', chain: 1, note: 'x', attachments: [join(dir, 'nope.png')] })).toMatchObject({ ok: false, code: 'invalid' })
    const noted = await operator.conn.request({ type: 'chain.direct', chain: 1, note: 'more for phones', attachments: [await upload('phone.png')] })
    expect(noted).toMatchObject({ ok: true, data: { chain: { direction: long, notes: [{ text: 'more for phones', used: false }], attachments: ['look.png', 'phone.png'] } } })
    m.remote.tick()
    await until(() => states.at(-1)!.chains?.[0]?.notes?.length === 1)
    const at = (noted.data as { chain: { notes: { at: number }[] } }).chain.notes[0]!.at
    expect(await operator.conn.request({ type: 'chain.direct', chain: 1, unnote: at })).toMatchObject({ ok: true, data: { chain: { notes: [] } } })

    expect(await owner.conn.request({ type: 'settings.chain', keepWeekly: 96 })).toMatchObject({ ok: false })
    expect(await owner.conn.request({ type: 'settings.chain', keepWeekly: 20 })).toMatchObject({ ok: true, data: { keepWeekly: 20, wait: 10 } })
    expect(m.config().chain.keepWeekly).toBe(20)
    const audit = (await owner.conn.request({ type: 'audit', limit: 30 })).data as { entries: { action: string; detail: string | null; ok: boolean }[] }
    expect(audit.entries.filter(e => e.action === 'chain.direct' && e.ok).map(e => e.detail).reverse()).toEqual(['#1 a note', '#1'])
    expect(JSON.stringify(audit)).not.toContain('more for phones')
  })

  test('limit resets nobody has used are in the live state; one used or found is an event; opening an app asks for the numbers', async () => {
    const asked: number[] = []
    const m = machine({ usage: { refresh: async olderThan => void asked.push(olderThan!) } })
    const held = { kind: 'weekly', left: 1, until: 'Jan 5', untilAt: Date.now() + 5 * 86_400_000 }
    m.store.kvSet('limits', { sevenDay: { usedPct: 97, resetsAt: null }, resets: [held] })
    const app = await pairedApp(m, { role: 'viewer' })
    expect(app.snapshots[0]!.limits).toMatchObject({ sevenDay: { usedPct: 97 }, resets: [held] })
    expect(asked).toEqual([2 * 60_000])
    m.remote.notice('reset_offer', { type: 'reset_offer', resets: [held], last: true })
    m.remote.notice('limit_reset', { type: 'limit_reset', window: 'seven_day', early: true, left: 100, resetsAt: null, jobs: [4], chats: 1 })
    await until(() => app.events.length === 2)
    expect(app.events.map(e => e.notice)).toEqual([
      { type: 'reset_offer', resets: [held], last: true },
      { type: 'limit_reset', window: 'seven_day', early: true, left: 100, resetsAt: null, jobs: [4], chats: 1 },
    ])
  })

  test("a task's log: the engine's lines about it, and its terminal only where screens are allowed", async () => {
    const m = machine({ remote: { allowScreens: false } })
    const spec = { projectDir: m.project, prompt: 'x', plan: false, review: false, execMode: 'auto' as const, model: 'haiku', effort: 'low' as const, sessionPolicy: 'new' as const, source: 'test' }
    const j = m.runner.enqueue(spec)
    writeFileSync(join(dir, 'cqd.log'), `2026-11-26T10:00:00.000Z #${j.id}: stalled: no events for 11m\n2026-11-26T10:00:01.000Z #${j.id + 1}: another\n`)
    const owner = await pairedApp(m)
    const operator = await pairedApp(m, { role: 'operator', name: 'Tablet' })
    const viewer = await pairedApp(m, { role: 'viewer', name: 'TV' })
    expect(await viewer.conn.request({ type: 'log', job: j.id })).toMatchObject({ ok: false, code: 'forbidden' })
    const r = await operator.conn.request({ type: 'log', job: j.id })
    expect(r).toMatchObject({ ok: true, data: { job: j.id, screen: null } })
    expect((r.data as { lines: string[] }).lines).toEqual([`2026-11-26T10:00:00.000Z #${j.id}: stalled: no events for 11m`])
    expect(await owner.conn.request({ type: 'log', job: 9999 })).toMatchObject({ ok: false, code: 'gone' })
  })

  test('playbooks: anyone sees them; an operator saves and runs them as a chain, within the machine’s folders; audited', async () => {
    const m = machine({ playbooks: true })
    const owner = await pairedApp(m)
    expect(owner.snapshots[0]!.features).toContain('playbooks')
    const viewer = await pairedApp(m, { role: 'viewer', name: 'TV' })
    const operator = await pairedApp(m, { role: 'operator', name: 'Tablet' })
    const step = (folder: string, prompt: string, model: string) => ({ folder, prompt, plan: false, review: false, mode: 'auto' as const, model, effort: 'low' as const })
    const steps = [step(m.project, 'Run the tests', 'sonnet'), step(m.project, 'Update the changelog', 'haiku')]
    expect(await viewer.conn.request({ type: 'playbook.save', name: 'Release', steps })).toMatchObject({ ok: false, code: 'forbidden' })
    // A folder outside the ones apps may use: refused, by step.
    expect(await operator.conn.request({ type: 'playbook.save', name: 'Out', steps: [steps[0]!, step(m.outside, 'x', 'opus')] })).toMatchObject({ ok: false, code: 'policy', error: expect.stringMatching(/^Step 2: /) })
    expect(await operator.conn.request({ type: 'playbook.save', name: 'Release', steps })).toMatchObject({ ok: true, data: { id: 'release' } })
    expect(await viewer.conn.request({ type: 'playbooks' })).toMatchObject({ ok: true, data: { playbooks: [{ id: 'release', name: 'Release' }] } })
    expect(await viewer.conn.request({ type: 'playbook.run', playbook: 'release' })).toMatchObject({ ok: false, code: 'forbidden' })
    const ran = await operator.conn.request({ type: 'playbook.run', playbook: 'release' })
    expect(ran).toMatchObject({ ok: true })
    const [a, b] = (ran.data as { jobs: number[] }).jobs
    expect(m.store.getJob(b!)).toMatchObject({ afterJob: a, model: 'haiku' })
    expect(await operator.conn.request({ type: 'playbook.remove', playbook: 'release' })).toMatchObject({ ok: true })
    expect(await operator.conn.request({ type: 'playbook.run', playbook: 'release' })).toMatchObject({ ok: false })
    const audit = (await owner.conn.request({ type: 'audit', limit: 30 })).data as { entries: { action: string; detail: string | null; ok: boolean }[] }
    expect(audit.entries.filter(e => e.action.startsWith('playbook') && e.ok).map(e => `${e.action} ${e.detail}`)).toEqual(expect.arrayContaining(['playbook.save Release (2 steps)', 'playbook.run release', 'playbook.remove release']))
  })

  test('retry from an app: a failed task runs again', async () => {
    const m = machine()
    const { conn } = await pairedApp(m)
    const spec = { projectDir: m.project, prompt: 'x', plan: false, review: false, execMode: 'auto' as const, model: 'haiku', effort: 'low' as const, sessionPolicy: 'new' as const, source: 'test' }
    const j = m.runner.enqueue(spec)
    m.store.updateJob(j.id, { status: 'failed', finishedAt: Date.now(), error: 'boom' })
    const r = await conn.request({ type: 'control', action: 'retry', job: j.id })
    expect(r).toMatchObject({ ok: true })
    expect(m.store.queued().map(q => q.prompt)).toEqual(['x'])
  })

  test('an owner sets what other devices may do; it is audited, and others can’t', async () => {
    const m = machine()
    const owner = await pairedApp(m)
    const operator = await pairedApp(m, { role: 'operator', name: 'Other phone' })
    expect(await operator.conn.request({ type: 'settings.remote', bypass: true })).toMatchObject({ ok: false, code: 'forbidden' })
    const r = await owner.conn.request({ type: 'settings.remote', bypass: true, typing: false })
    expect(r.ok).toBe(true)
    expect(r.data).toMatchObject({ allowBypass: true, other: { allowBypass: true, allowTyping: false, allowScreens: true } })
    expect(m.config().remote).toMatchObject({ allowBypass: true, allowTyping: false })
    expect(m.remote.auditLog(5).map(e => `${e.action}: ${e.detail}`)).toContain('settings.remote: bypass on, typing off')
    // The operator, on its next snapshot, goes by the new switches.
    const snap = await operator.conn.request({ type: 'snapshot' })
    expect(snap.data).toMatchObject({ policy: { allowBypass: true, allowTyping: false } })
  })

  test('a retried request is carried out once and answered the same', async () => {
    const m = machine()
    const app = await pairedApp(m)
    const router = (m.remote as unknown as { router: { handle(s: HostSession, r: Request): Promise<void> } }).router
    const sent: unknown[] = []
    const device = m.remote.devices()[0]!
    const session: HostSession = { device: device.id, hello: { v: 1, app: 'x', name: 'x', platform: 'x' }, role: 'owner', subscribed: false, lastActive: 0, send: msg => (sent.push(msg), true) }
    const request: Request = { id: 'retry-me-123', type: 'queue', folder: m.project, prompt: 'Only once' }
    await router.handle(session, request)
    await router.handle(session, request)
    expect(m.store.queued().filter(j => j.prompt === 'Only once')).toHaveLength(1)
    expect(sent).toHaveLength(2)
    expect(sent[1]).toEqual(sent[0])
    void app
  })

  test('notices reach the app in order, and an app that was away catches up', async () => {
    const m = machine()
    const app = await pairedApp(m)
    const warn = (message: string): Notice => ({ type: 'setup_warning', message })
    m.remote.notice('one', warn('one'))
    await until(() => app.events.length === 1)
    expect(app.events[0]).toMatchObject({ seq: 1, text: 'one', notice: { type: 'setup_warning', message: 'one' } })

    app.client.close()
    m.remote.notice('two', warn('two'))
    m.remote.notice('three', warn('three'))

    const again = new AppClient({ identity: app.id, device: { name: 'Test phone', platform: 'test', app: 'afterhours-test/0' }, timing: { retryMs: 50 } })
    cleanups.unshift(() => again.close())
    const events: Event[] = []
    const conn: MachineConnection = again.connect(app.record, { lastSeq: 1 })
    conn.on('event', e => events.push(e))
    await until(() => events.length === 2)
    expect(events.map(e => e.text)).toEqual(['two', 'three'])
    expect(conn.lastSeq).toBe(3)
  })

  test('plan with one model, work with another, from an app; changed while queued', async () => {
    const m = machine()
    const { conn, snapshots } = await pairedApp(m)
    expect(snapshots[0]!.features).toContain('models.split')
    const r = await conn.request({ type: 'queue', folder: m.project, prompt: 'x', options: { plan: true, model: 'opus', workModel: 'sonnet' } })
    const id = (r.data as { job: { id: number; workModel: string | null } }).job.id
    expect((r.data as { job: { workModel: string | null } }).job.workModel).toBe('sonnet')
    expect(m.store.getJob(id)).toMatchObject({ model: 'opus', workModel: 'sonnet' })
    await conn.request({ type: 'job', action: 'edit', job: id, options: { workModel: 'haiku' } })
    expect(m.store.getJob(id)!.workModel).toBe('haiku')
    // The same as the planner: one model does it all.
    await conn.request({ type: 'job', action: 'edit', job: id, options: { workModel: 'opus' } })
    expect(m.store.getJob(id)!.workModel).toBeNull()
  })

  test('a waiting task’s start and time limit can be changed, and cleared again', async () => {
    const m = machine()
    const { conn, snapshots } = await pairedApp(m)
    expect(snapshots[0]!.features).toContain('queue.edit.when')
    const later = Date.now() + 3 * 3600_000
    const r = await conn.request({ type: 'queue', folder: m.project, prompt: 'x', options: { notBefore: later, maxMinutes: 30 } })
    const id = (r.data as { job: { id: number } }).job.id
    expect(m.store.getJob(id)).toMatchObject({ notBefore: later, maxMinutes: 30 })
    // Edited with the schedule: what's given is what it has, so nothing given means right away.
    await conn.request({ type: 'job', action: 'edit', job: id, options: { schedule: true } })
    expect(m.store.getJob(id)).toMatchObject({ notBefore: null, maxMinutes: null })
    // Without it, an edit leaves the schedule alone.
    await conn.request({ type: 'job', action: 'edit', job: id, options: { notBefore: later, maxMinutes: 60 } })
    await conn.request({ type: 'job', action: 'edit', job: id, options: { model: 'haiku' } })
    expect(m.store.getJob(id)).toMatchObject({ notBefore: later, maxMinutes: 60, model: 'haiku' })
  })

  test('plan at one effort, work at another, from an app; changed while queued', async () => {
    const m = machine()
    const { conn, snapshots } = await pairedApp(m)
    expect(snapshots[0]!.features).toContain('effort.split')
    const r = await conn.request({ type: 'queue', folder: m.project, prompt: 'x', options: { plan: true, model: 'opus', effort: 'max', workModel: 'sonnet', workEffort: 'medium' } })
    const id = (r.data as { job: { id: number; workEffort: string | null } }).job.id
    expect((r.data as { job: { workEffort: string | null } }).job.workEffort).toBe('medium')
    expect(m.store.getJob(id)).toMatchObject({ effort: 'max', workEffort: 'medium' })
    await conn.request({ type: 'job', action: 'edit', job: id, options: { workEffort: 'low' } })
    expect(m.store.getJob(id)!.workEffort).toBe('low')
    // The same as the plan's, or the plan's changed to match: one effort does it all.
    await conn.request({ type: 'job', action: 'edit', job: id, options: { effort: 'low' } })
    expect(m.store.getJob(id)!.workEffort).toBeNull()
    // Without a plan there's nothing to hand over.
    await conn.request({ type: 'job', action: 'edit', job: id, options: { plan: false, workEffort: 'high' } })
    expect(m.store.getJob(id)!.workEffort).toBeNull()
  })

  test('the queue from an app: move, hold and release, remove and put back, clear', async () => {
    // (Editing has its own test below.)
    const m = machine()
    const { conn } = await pairedApp(m)
    const ids: number[] = []
    for (const prompt of ['one', 'two', 'three']) {
      const r = await conn.request({ type: 'queue', folder: m.project, prompt })
      ids.push((r.data as { job: { id: number } }).job.id)
    }
    expect(await conn.request({ type: 'job', action: 'move', job: ids[2]!, to: 0 })).toMatchObject({ ok: true })
    expect(m.store.queued().map(j => j.id)).toEqual([ids[2]!, ids[0]!, ids[1]!])
    expect(await conn.request({ type: 'job', action: 'hold', job: ids[2]! })).toMatchObject({ ok: true })
    expect(m.store.getJob(ids[2]!)!.onHold).toBe(true)
    expect(await conn.request({ type: 'job', action: 'release', job: ids[2]! })).toMatchObject({ ok: true })
    expect(await conn.request({ type: 'job', action: 'remove', job: ids[0]! })).toMatchObject({ ok: true })
    expect(await conn.request({ type: 'job', action: 'restore', job: ids[0]! })).toMatchObject({ ok: true, text: `#${ids[0]} is back in the queue.` })
    expect(await conn.request({ type: 'job', action: 'hold', job: 999 })).toMatchObject({ ok: false, code: 'gone' })
    const cleared = await conn.request({ type: 'control', action: 'clear' })
    expect(cleared).toMatchObject({ ok: true, data: { removed: [ids[2]!, ids[0]!, ids[1]!] } })
    expect(m.store.queued()).toEqual([])
    expect(await conn.request({ type: 'job', action: 'restore', job: ids[1]! })).toMatchObject({ ok: true })
  })

  test('an app sees a task waiting on its background commands, and finishes it; a viewer can’t', async () => {
    const m = machine()
    const phone = await pairedApp(m, { name: 'Phone' })
    const viewer = await pairedApp(m, { role: 'viewer', name: 'Tablet' })
    const job = m.runner.enqueue({ projectDir: m.project, prompt: 'x', plan: false, review: false, execMode: 'auto', model: 'haiku', effort: 'low', sessionPolicy: 'new', source: 'test' })
    await m.runner.tick()
    expect(await phone.conn.request({ type: 'control', action: 'finish', job: job.id })).toMatchObject({ ok: false, code: 'invalid' })
    await m.runner.onHook('Stop', job.id, { permission_mode: 'auto', background_tasks: [{ type: 'shell', status: 'running', description: 'npm run dev' }] })
    const snap = (await phone.conn.request({ type: 'snapshot' })).data as { running: { id: number; waiting: { commands: string[]; endsAt: number | null } | null }[] }
    expect(snap.running.find(j => j.id === job.id)!.waiting).toMatchObject({ commands: ['npm run dev'] })
    expect(await viewer.conn.request({ type: 'control', action: 'finish', job: job.id })).toMatchObject({ ok: false, code: 'forbidden' })
    expect(await phone.conn.request({ type: 'control', action: 'finish', job: job.id })).toMatchObject({ ok: true })
    expect(m.store.getJob(job.id)!.phase).toBe('finishing')
  })

  test('an app locks a waiting task while you edit it; Save (edit) or unlock lets it start; a started one refuses', async () => {
    const m = machine()
    const { conn } = await pairedApp(m)
    const r = await conn.request({ type: 'queue', folder: m.project, prompt: 'one' })
    const id = (r.data as { job: { id: number } }).job.id
    expect(await conn.request({ type: 'job', action: 'lock', job: id })).toMatchObject({ ok: true, data: { job: { id, editing: true } } })
    expect(m.store.getJob(id)!.editingUntil).not.toBeNull()
    expect(await conn.request({ type: 'job', action: 'edit', job: id, options: { model: 'haiku' } })).toMatchObject({ ok: true, data: { job: { editing: false, model: 'haiku' } } })
    expect(m.store.getJob(id)!.editingUntil).toBeNull()
    await conn.request({ type: 'job', action: 'lock', job: id })
    expect(await conn.request({ type: 'job', action: 'unlock', job: id })).toMatchObject({ ok: true })
    expect(m.store.getJob(id)!.editingUntil).toBeNull()
    expect(await conn.request({ type: 'job', action: 'lock', job: 999 })).toMatchObject({ ok: false, code: 'gone' })
    const audit = (await conn.request({ type: 'audit', limit: 20 })).data as { entries: { detail: string | null }[] }
    expect(audit.entries.map(e => e.detail)).toEqual(expect.arrayContaining([`lock #${id}`, `unlock #${id}`]))
  })

  test("an app kills the running task, and the other apps hear who did; a viewer can't", async () => {
    const m = machine()
    const phone = await pairedApp(m, { name: 'Phone' })
    const viewer = await pairedApp(m, { role: 'viewer', name: 'Tablet' })
    const job = m.runner.enqueue({ projectDir: m.project, prompt: 'x', plan: false, review: false, execMode: 'auto', model: 'haiku', effort: 'low', sessionPolicy: 'new', source: 'test' })
    await m.runner.tick()
    expect(m.store.getJob(job.id)!.status).toBe('running')
    expect(await viewer.conn.request({ type: 'control', action: 'kill', job: job.id })).toMatchObject({ ok: false, code: 'forbidden' })
    expect(await phone.conn.request({ type: 'control', action: 'kill', job: job.id })).toMatchObject({ ok: true, text: `Killed #${job.id}. Queue empty.` })
    expect(m.store.getJob(job.id)).toMatchObject({ status: 'cancelled', error: 'Killed by Phone' })
    m.remote.tick()
    await until(() => viewer.events.some(e => e.notice.type === 'killed'))
    expect(viewer.events.find(e => e.notice.type === 'killed')!.notice).toMatchObject({ by: 'Phone', job: { id: job.id, status: 'cancelled' } })
    expect(await phone.conn.request({ type: 'control', action: 'kill', job: job.id })).toMatchObject({ ok: false, code: 'gone' })
    expect(await phone.conn.request({ type: 'control', action: 'kill' })).toMatchObject({ ok: false, code: 'invalid' })
  })

  test('the first answer wins, and other apps hear who answered', async () => {
    const m = machine()
    const phone = await pairedApp(m, { name: 'Phone' })
    const laptop = await pairedApp(m, { name: 'Laptop' })
    const job = m.runner.enqueue({ projectDir: m.project, prompt: 'x', plan: false, review: false, execMode: 'auto', model: 'haiku', effort: 'low', sessionPolicy: 'new', source: 'test' })
    m.store.addApproval('ab12', job.id, 'permission', { tool: 'Bash' }, Date.now())
    m.remote.tick()
    const first = await phone.conn.request({ type: 'answer', code: 'ab12', decision: 'allow' })
    expect(first.ok).toBe(true)
    const second = await laptop.conn.request({ type: 'answer', code: 'ab12', decision: 'deny' })
    expect(second).toMatchObject({ ok: false, code: 'gone' })
    m.remote.tick()
    await until(() => laptop.events.some(e => e.notice.type === 'resolved'))
    const resolved = laptop.events.find(e => e.notice.type === 'resolved')!.notice
    expect(resolved).toMatchObject({ code: 'ab12', status: 'allowed', by: 'Phone' })
  })

  test('the snapshot has what an app needs to show requests and start tasks', async () => {
    const m = machine()
    const app = await pairedApp(m)
    const job = m.runner.enqueue({ projectDir: m.project, prompt: 'x', plan: true, review: true, execMode: 'auto', model: 'haiku', effort: 'low', sessionPolicy: 'new', source: 'test' })
    m.store.updateJob(job.id, { planText: '1. Do it' })
    const now = Date.now()
    m.store.addApproval('perma', job.id, 'permission', { tool: 'Bash', input: { command: 'npm test', description: 'Run the tests' } }, now)
    m.store.addApproval('quest', job.id, 'question', { questions: [{ question: 'Which?', options: [{ label: 'A' }] }] }, now)
    m.store.addApproval('revie', job.id, 'review', {}, now)
    m.store.addApproval('trust', job.id, 'trust', { dir: m.project }, now)
    const r = await app.conn.request({ type: 'snapshot' })
    const snap = r.data as Snapshot
    const by = Object.fromEntries(snap.approvals.map(a => [a.code, a]))
    expect(by.perma).toMatchObject({ kind: 'permission', tool: 'Bash' })
    expect(by.perma!.detail).toContain('npm test')
    expect(by.perma!.expiresAt).toBe(now + m.config().timeouts.approvalSec * 1000)
    expect(by.quest!.questions![0]!.question).toBe('Which?')
    expect(by.revie!.plan).toBe('1. Do it')
    expect(by.trust!.folder).toBe(m.project)
    expect(snap.defaults).toMatchObject({ model: 'haiku', mode: 'auto' })
    expect(snap.models).toContain('haiku')
  })

  test("a menu in Claude's terminal: a question any app can answer, marked as one for those that know", async () => {
    const m = machine()
    const app = await pairedApp(m)
    const viewer = await pairedApp(m, { role: 'operator', name: 'Other' })
    const job = m.runner.enqueue({ projectDir: m.project, prompt: 'x', plan: false, review: false, execMode: 'auto', model: 'haiku', effort: 'low', sessionPolicy: 'new', source: 'test' })
    m.store.updateJob(job.id, { status: 'running' })
    const now = Date.now()
    const questions = [{ question: 'Trust it?\nIt can run commands.', options: [{ label: 'No, exit' }, { label: 'Yes, add it' }] }]
    m.store.addApproval('menus', job.id, 'question', { questions, prompt: { title: 'Trust it?', lines: ['It can run commands.'], fallback: null, key: 'k' } }, now)
    const read = async (conn: typeof app.conn) => ((await conn.request({ type: 'snapshot' })).data as Snapshot).approvals.find(a => a.code === 'menus')!
    const a = await read(app.conn)
    expect(a).toMatchObject({ kind: 'question', questions, prompt: { title: 'Trust it?', lines: ['It can run commands.'], fallback: null } })
    expect(a.expiresAt).toBe(now + m.config().timeouts.questionSec * 1000)
    // What's on the screen stays there for a device that may not see screens; it can still answer.
    m.config().remote.allowScreens = false
    const b = await read(viewer.conn)
    expect(JSON.stringify(b)).not.toContain('run commands')
    expect(b.prompt).toEqual({ title: 'Trust it?', lines: [], fallback: null })
    // Paused at it: no countdown.
    m.store.updateJob(job.id, { status: 'held' })
    expect((await read(app.conn)).expiresAt).toBeUndefined()
    expect(await app.conn.request({ type: 'answer', code: 'menus', decision: 'answer', text: 'perhaps' })).toMatchObject({ ok: false, error: expect.stringContaining('1. No, exit') })
    expect(await app.conn.request({ type: 'answer', code: 'menus', decision: 'answer', text: '"Trust it?" → Yes, add it' })).toMatchObject({ ok: true, text: `Picking “Yes, add it” in #${job.id}.` })
  })

  test("a task in full, and the folders tasks ran in lately (only allowed ones)", async () => {
    const m = machine()
    const { conn } = await pairedApp(m)
    const inside = m.runner.enqueue({ projectDir: m.project, prompt: 'x', plan: true, review: false, execMode: 'auto', model: 'haiku', effort: 'low', sessionPolicy: 'new', source: 'test' })
    m.runner.enqueue({ projectDir: m.outside, prompt: 'y', plan: false, review: false, execMode: 'auto', model: 'haiku', effort: 'low', sessionPolicy: 'new', source: 'test' })
    m.store.updateJob(inside.id, { planText: '## Plan', lastMessage: 'Done: **all good**' })
    const task = await conn.request({ type: 'task', job: inside.id })
    expect(task.data).toMatchObject({ plan: '## Plan', answer: 'Done: **all good**', job: { id: inside.id } })
    expect(await conn.request({ type: 'task', job: 999 })).toMatchObject({ ok: false, code: 'not-found' })
    // Nothing typed: where you've worked, then the project folders.
    const folders = await conn.request({ type: 'folders', query: '' })
    expect((folders.data as { path: string; group: string }[]).map(f => [f.path, f.group])).toEqual([
      [m.project, 'recent'],
      [join(dir, 'projects'), 'root'],
    ])
  })

  test('folders: search the project folders, browse them live, never outside them', async () => {
    const m = machine()
    const { conn } = await pairedApp(m)
    const projects = join(dir, 'projects')
    for (const d of ['shop/.git', 'shop/web/src', 'notes/ideas']) mkdirSync(join(projects, d), { recursive: true })
    writeFileSync(join(projects, 'shop', 'web', 'package.json'), '{}')
    await m.folders.rebuild()
    const hit = await conn.request({ type: 'folders', query: 'shop web' })
    expect(hit.data).toEqual([{ path: join(projects, 'shop', 'web'), name: 'web', isRepo: false, kind: 'node', rel: 'shop/web' }])
    // Browsing is what's on disk now, not the snapshot.
    mkdirSync(join(projects, 'shop', 'brand-new'))
    const listed = await conn.request({ type: 'folders', query: '', parent: join(projects, 'shop') })
    expect((listed.data as { name: string; kind: string | null }[]).map(f => [f.name, f.kind])).toEqual([['brand-new', null], ['web', 'node']])
    // A search finds it after a rescan.
    expect((await conn.request({ type: 'folders', query: 'brand', rescan: true })).data).toMatchObject([{ name: 'brand-new' }])
    // Outside the project folders: refused.
    expect(await conn.request({ type: 'folders', query: '', parent: m.outside })).toMatchObject({ ok: false, code: 'policy' })
    expect(await conn.request({ type: 'folders', query: '', parent: join(projects, 'nothing') })).toMatchObject({ ok: false, code: 'not-found' })
  })

  test('project folders: anyone sees them; an owner browses from the top of the disk, adds, sets and removes them, audited', async () => {
    const m = machine()
    const home = mkdtempSync(join(tmpdir(), 'cq-home-'))
    m.setHome(home)
    try {
      for (const d of ['code/one/.git', 'code/two/.git', 'code/three/.git', 'Documents/old/stuff']) mkdirSync(join(home, d), { recursive: true })
      const projects = join(dir, 'projects')
      // The project folder is inside the shared folders here, and "home" is the test's own.
      const owner = await pairedApp(m, { name: 'Laptop' })
      const operator = await pairedApp(m, { role: 'operator', name: 'Tablet' })
      const info = (await operator.conn.request({ type: 'folders.roots' })).data as { roots: { path: string }[]; suggestions: { path: string; repos: number }[]; home: string }
      expect(info.roots.map(r => r.path)).toEqual([projects])
      expect(info.home).toBe(home)
      // An operator can see them but not change them.
      expect(await operator.conn.request({ type: 'folders.roots.set', action: 'add', path: join(home, 'code') })).toMatchObject({ ok: false, code: 'forbidden' })
      expect(await operator.conn.request({ type: 'folders.roots', browse: home })).toMatchObject({ ok: false, code: 'forbidden' })

      // The shared folders cover the home folder here.
      m.setRemote({ allowedRoots: [projects, home] })
      const suggested = (await owner.conn.request({ type: 'folders.roots' })).data as { suggestions: { path: string; repos: number }[] }
      expect(suggested.suggestions.map(x => [x.path, x.repos])).toEqual([[join(home, 'code'), 3]])
      const browsed = (await owner.conn.request({ type: 'folders.roots', browse: home })).data as { browse: { name: string }[]; browseInfo: { path: string; label: string; parent: string | null; canChoose: boolean } }
      expect(browsed.browse.map(b => b.name)).toEqual(['code', 'Documents'])
      expect(browsed.browseInfo).toMatchObject({ label: '~', canChoose: true })
      // Up goes above the home folder, to the top of the disk: nothing above that.
      const up = (await owner.conn.request({ type: 'folders.roots', browse: browsed.browseInfo.parent! })).data as { browseInfo: { parent: string | null } }
      expect(up.browseInfo.parent).not.toBeNull()
      // The top is "/" on Unix and This PC (the list of drives) on Windows, where "/" is just a drive.
      const top = (await owner.conn.request({ type: 'folders.roots', browse: process.platform === 'win32' ? ':pc' : '/' })).data as { browseInfo: { parent: string | null; canChoose: boolean } }
      expect(top.browseInfo).toMatchObject({ parent: null, canChoose: false })
      expect(await owner.conn.request({ type: 'folders.roots', browse: join(home, 'nope') })).toMatchObject({ ok: false, code: 'not-found' })

      const added = await owner.conn.request({ type: 'folders.roots.set', action: 'add', path: join(home, 'code') })
      expect(added).toMatchObject({ ok: true, text: 'code is a project folder.' })
      expect(m.config().folders.roots.map(p => p.replace(/^\/private/, ''))).toEqual([projects, join(home, 'code')].map(p => p.replace(/^\/private/, '')))
      expect((added.data as { roots: { path: string; folders: number }[] }).roots.map(r => r.folders)).toEqual([expect.any(Number), 4])
      // Already covered is said so; a folder that isn't one, and the top of the disk, are refused.
      expect((await owner.conn.request({ type: 'folders.roots.set', action: 'add', path: join(home, 'code', 'one') })).text).toContain('already covered')
      expect(await owner.conn.request({ type: 'folders.roots.set', action: 'add', path: join(home, 'nope') })).toMatchObject({ ok: false, code: 'not-found' })
      expect(await owner.conn.request({ type: 'folders.roots.set', action: 'add', path: '/' })).toMatchObject({ ok: false, code: 'policy' })
      expect(await owner.conn.request({ type: 'folders.roots.set', action: 'set', path: '/' })).toMatchObject({ ok: false, code: 'policy' })
      // Searching covers it now.
      expect((await owner.conn.request({ type: 'folders', query: 'two' })).data).toMatchObject([{ name: 'two', rel: 'two' }])

      // Set: this folder replaces the others.
      const set = await owner.conn.request({ type: 'folders.roots.set', action: 'set', path: join(home, 'Documents') })
      expect(set).toMatchObject({ ok: true, text: 'Documents is the project folder.' })
      expect(m.config().folders.roots.map(p => p.replace(/^\/private/, ''))).toEqual([join(home, 'Documents')].map(p => p.replace(/^\/private/, '')))
      expect(await owner.conn.request({ type: 'folders.roots.set', action: 'set', path: projects })).toMatchObject({ ok: true })
      expect(await owner.conn.request({ type: 'folders.roots.set', action: 'add', path: join(home, 'code') })).toMatchObject({ ok: true })
      expect(await owner.conn.request({ type: 'folders.roots.set', action: 'remove', path: join(home, 'code') })).toMatchObject({ ok: true })
      expect(await owner.conn.request({ type: 'folders.roots.set', action: 'remove', path: projects })).toMatchObject({ ok: false, code: 'invalid' })
      const audit = (await owner.conn.request({ type: 'audit', limit: 50 })).data as { entries: { action: string; detail: string | null }[] }
      expect(audit.entries.filter(e => e.action === 'folders.roots.set').map(e => e.detail?.split(' ')[0])).toEqual(expect.arrayContaining(['add', 'set']))
    } finally {
      m.setHome(undefined)
    }
  })

  test('any device may rename or remove itself, but only an owner may do that to others', async () => {
    const m = machine()
    const owner = await pairedApp(m, { name: 'Laptop' })
    const viewer = await pairedApp(m, { role: 'viewer', name: 'Tablet' })
    const ownerId = m.remote.devices().find(d => d.name === 'Laptop')!.id
    const viewerId = m.remote.devices().find(d => d.name === 'Tablet')!.id
    expect(await viewer.conn.request({ type: 'devices.rename', device: viewerId, name: 'Kitchen tablet' })).toMatchObject({ ok: true })
    expect(m.remote.devices().find(d => d.id === viewerId)!.name).toBe('Kitchen tablet')
    expect(await viewer.conn.request({ type: 'devices.rename', device: ownerId, name: 'Mine now' })).toMatchObject({ ok: false, code: 'forbidden' })
    expect(await viewer.conn.request({ type: 'devices.remove', device: ownerId })).toMatchObject({ ok: false, code: 'forbidden' })
    expect(await viewer.conn.request({ type: 'devices.remove', device: viewerId })).toMatchObject({ ok: true })
    await until(() => viewer.conn.status === 'refused')
    expect(m.remote.devices().map(d => d.id)).toEqual([ownerId])
    expect(owner.conn.status).toBe('connected')
  })

  test('a removed device is cut off at once', async () => {
    const m = machine()
    const app = await pairedApp(m)
    const id = m.remote.devices()[0]!.id
    expect(m.remote.removeDevice(id, 'test')).toBe(true)
    await until(() => app.conn.status === 'refused')
    expect(m.remote.devices()).toHaveLength(0)
  })

  test('the audit trail says what was done, never the prompt', async () => {
    const m = machine()
    const { conn } = await pairedApp(m)
    await conn.request({ type: 'queue', folder: m.project, prompt: 'Rotate the API keys in config/secrets.yml' })
    const trail = m.remote.auditLog(10)
    expect(trail.map(e => e.action)).toContain('paired')
    const queue = trail.find(e => e.action === 'queue')!
    expect(queue.deviceName).toBe('Test phone')
    expect(queue.detail).toContain('characters')
    expect(JSON.stringify(trail)).not.toContain('secrets.yml')
  })
})

describe('the event log', () => {
  test('after a long absence the newest events are replayed, oldest first', () => {
    const store = new Store(':memory:')
    const db = new RemoteDb(store.db)
    for (let i = 1; i <= 5; i++) db.addEvent(i, JSON.stringify({ type: 'empty' }), `#${i}`)
    expect(db.eventsAfter(0, 2).map(e => e.seq)).toEqual([4, 5])
    expect(db.eventsAfter(3, 10).map(e => e.seq)).toEqual([4, 5])
    expect(db.lastSeq()).toBe(5)
    store.close()
  })
})

describe('seeing the work', () => {
  const base = { plan: false, review: false, execMode: 'auto' as const, model: 'haiku', effort: 'low' as const, sessionPolicy: 'new' as const, source: 'remote' }
  const sh = (cwd: string, ...args: string[]) => {
    const r = Bun.spawnSync(['git', '-C', cwd, ...args], { stdout: 'pipe', stderr: 'pipe' })
    if (r.exitCode !== 0) throw new Error(r.stderr.toString())
    return r.stdout.toString().trim()
  }

  test('the snapshot lists what this machine can do', async () => {
    const m = machine()
    const app = await pairedApp(m)
    expect(app.snapshots[0]!.features).toEqual(FEATURES)
    expect(FEATURES).toContain('transcript')
  })

  test('a task’s conversation, a page at a time, only in shared folders', async () => {
    const m = machine()
    const { conn } = await pairedApp(m, { role: 'viewer' })
    const path = join(dir, 'conversation.jsonl')
    const lines = [
      { type: 'user', cwd: m.project, timestamp: new Date().toISOString(), message: { content: 'Add a CSV export' } },
      { type: 'assistant', cwd: m.project, message: { id: 'a', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test' } }] } },
      { type: 'user', cwd: m.project, message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: '12 passed' }] } },
      { type: 'assistant', cwd: m.project, message: { id: 'b', content: [{ type: 'text', text: 'Done.' }] } },
    ]
    require('node:fs').writeFileSync(path, lines.map(l => JSON.stringify(l)).join('\n') + '\n')
    const job = m.store.addJob({ ...base, projectDir: m.project, prompt: 'Add a CSV export' }, Date.now())
    m.store.updateJob(job.id, { transcriptPath: path, startedAt: Date.now() - 60_000 })

    const page = await conn.request({ type: 'transcript', job: job.id })
    expect(page.ok).toBe(true)
    const data = page.data as { items: { kind: string }[]; total: number; before: number | null }
    expect(data.items.map(i => i.kind)).toEqual(['you', 'tool', 'claude'])
    expect(data.items[1]).toMatchObject({ name: 'Bash', detail: 'npm test', result: '12 passed' })
    expect((await conn.request({ type: 'transcript', job: job.id, limit: 1 })).data).toMatchObject({ before: 2, total: 3 })

    // A task that hasn't started has an empty conversation; one outside the shared folders, none.
    const waiting = m.store.addJob({ ...base, projectDir: m.project, prompt: 'Later' }, Date.now())
    expect((await conn.request({ type: 'transcript', job: waiting.id })).data).toMatchObject({ items: [], total: 0 })
    const elsewhere = m.store.addJob({ ...base, projectDir: m.outside, prompt: 'x' }, Date.now())
    m.store.updateJob(elsewhere.id, { transcriptPath: path })
    expect(await conn.request({ type: 'transcript', job: elsewhere.id })).toMatchObject({ ok: false, code: 'policy' })
    expect(await conn.request({ type: 'transcript', session: '00000000-0000-4000-8000-000000000000' })).toMatchObject({ ok: false, code: 'not-found' })
    expect(await conn.request({ type: 'transcript' })).toMatchObject({ ok: false, code: 'invalid' })
  })

  test('a task’s exact changes and one file’s diff; secrets stay out', async () => {
    const m = machine()
    const { conn } = await pairedApp(m, { role: 'viewer' })
    sh(m.project, 'init', '-q', '-b', 'main')
    sh(m.project, 'config', 'user.email', 't@example.com')
    sh(m.project, 'config', 'user.name', 'T')
    const write = (rel: string, text: string) => require('node:fs').writeFileSync(join(m.project, rel), text)
    write('orders.ts', 'export const orders = []\n')
    sh(m.project, 'add', '-A')
    sh(m.project, 'commit', '-q', '-m', 'init')
    const job = m.store.addJob({ ...base, projectDir: m.project, prompt: 'Add CSV' }, Date.now())
    const startTree = await git.snapshot(m.project)
    write('orders.ts', 'export const orders = []\nexport const csv = true\n')
    write('csv.ts', 'export function toCsv() {}\n')
    write('.env', 'STRIPE_KEY=sk_live_x\n')
    const endTree = await git.snapshot(m.project)
    m.store.updateJob(job.id, { status: 'done', startTree, endTree, finishedAt: Date.now() })

    const summary = await conn.request({ type: 'diff', job: job.id })
    expect(summary.ok).toBe(true)
    expect(summary.data).toMatchObject({
      basis: 'exact',
      files: [
        { path: 'csv.ts', status: 'added', added: 1, removed: 0 },
        { path: 'orders.ts', status: 'modified', added: 1, removed: 0 },
      ],
    })
    const patch = await conn.request({ type: 'diff', job: job.id, file: 'orders.ts' })
    expect((patch.data as { patch: string }).patch).toContain('+export const csv = true')
    expect(await conn.request({ type: 'diff', job: job.id, file: '.env' })).toMatchObject({ ok: false, code: 'not-found' })
  })

  test('files: operators may browse and read inside shared folders; never secrets', async () => {
    const m = machine()
    const write = (rel: string, text: string) => require('node:fs').writeFileSync(join(m.project, rel), text)
    write('README.md', '# Shop\n')
    write('.env', 'SECRET=1\n')
    const viewer = await pairedApp(m, { role: 'viewer' })
    expect(await viewer.conn.request({ type: 'files', folder: m.project })).toMatchObject({ ok: false, code: 'forbidden' })

    const { conn } = await pairedApp(m, { role: 'operator' })
    const listed = await conn.request({ type: 'files', folder: m.project })
    expect((listed.data as { entries: { name: string }[] }).entries.map(e => e.name)).toEqual(['README.md'])
    expect((await conn.request({ type: 'files', folder: m.project, path: 'README.md', read: true })).data).toMatchObject({ file: { kind: 'text', text: '# Shop\n' } })
    expect(await conn.request({ type: 'files', folder: m.project, path: '.env', read: true })).toMatchObject({ ok: false, code: 'policy' })
    expect(await conn.request({ type: 'files', folder: m.project, path: '../../elsewhere', read: true })).toMatchObject({ ok: false })
    expect(await conn.request({ type: 'files', folder: m.outside })).toMatchObject({ ok: false, code: 'policy' })
    expect(((await conn.request({ type: 'files', folder: m.project, query: 'read' })).data as { entries: { path: string }[] }).entries.map(e => e.path)).toEqual(['README.md'])
  })

  test('a task’s timeline: every notice about it, and who answered', async () => {
    const m = machine()
    const { conn } = await pairedApp(m, { role: 'viewer' })
    const job = m.store.addJob({ ...base, projectDir: m.project, prompt: 'Add CSV' }, Date.now())
    const other = m.store.addJob({ ...base, projectDir: m.project, prompt: 'Something else' }, Date.now())
    m.remote.notice('started', { type: 'started', job } as Notice)
    m.remote.notice('started', { type: 'started', job: other } as Notice)
    m.remote.notice('done', { type: 'done', job, diff: '1 file changed', next: null } as Notice)
    const r = await conn.request({ type: 'timeline', job: job.id })
    const events = (r.data as { events: Event[] }).events
    expect(events.map(e => e.notice.type)).toEqual(['started', 'done'])
  })

  test('tool calls reach watching apps as they happen', async () => {
    const m = machine()
    const app = await pairedApp(m, { role: 'viewer' })
    const seen: unknown[] = []
    app.conn.on('activity', a => seen.push(a))
    m.remote.activity({ job: 4, at: 1, phase: 'start', tool: 'Bash', detail: 'npm test' })
    await until(() => seen.length === 1)
    expect(seen[0]).toEqual({ type: 'activity', job: 4, at: 1, phase: 'start', tool: 'Bash', detail: 'npm test' })
  })
})

describe('steering', () => {
  const base = { plan: false, review: false, execMode: 'auto' as const, model: 'haiku', effort: 'low' as const, sessionPolicy: 'new' as const, source: 'remote' }
  const sh = (cwd: string, ...args: string[]) => {
    const r = Bun.spawnSync(['git', '-C', cwd, ...args], { stdout: 'pipe', stderr: 'pipe' })
    if (r.exitCode !== 0) throw new Error(r.stderr.toString())
    return r.stdout.toString().trim()
  }

  test('answers: only a rule Claude Code offered; plan modes under the machine’s rules', async () => {
    const m = machine()
    const { conn } = await pairedApp(m, { role: 'operator' })
    const job = m.store.addJob({ ...base, projectDir: m.project, prompt: 'x' }, Date.now())
    m.store.addApproval('perma', job.id, 'permission', { tool: 'Bash', input: { command: 'ls' } }, Date.now())
    expect(await conn.request({ type: 'answer', code: 'perma', decision: 'allow', rule: 0 })).toMatchObject({ ok: false, code: 'invalid' })
    m.store.addApproval('plana', job.id, 'review', {}, Date.now())
    expect(await conn.request({ type: 'answer', code: 'plana', decision: 'allow', mode: 'bypassPermissions' })).toMatchObject({ ok: false, code: 'policy' })
    expect(await conn.request({ type: 'answer', code: 'plana', decision: 'allow', mode: 'plan' })).toMatchObject({ ok: false, code: 'invalid' })
    expect(await conn.request({ type: 'answer', code: 'plana', decision: 'allow', mode: 'acceptEdits' })).toMatchObject({ ok: true })
    expect(m.store.getJob(job.id)!.execMode).toBe('acceptEdits')
  })

  test('a queued task can be changed and moved; not one that started', async () => {
    const m = machine()
    const { conn } = await pairedApp(m, { role: 'operator' })
    const a = m.store.addJob({ ...base, projectDir: m.project, prompt: 'A' }, Date.now())
    const b = m.store.addJob({ ...base, projectDir: m.project, prompt: 'B' }, Date.now())
    const c = m.store.addJob({ ...base, projectDir: m.project, prompt: 'C' }, Date.now())
    const edited = await conn.request({ type: 'job', action: 'edit', job: b.id, prompt: 'B, but better', options: { model: 'opus', effort: 'max', maxMinutes: 30 } })
    expect(edited.ok).toBe(true)
    expect(m.store.getJob(b.id)).toMatchObject({ prompt: 'B, but better', model: 'opus', effort: 'max', maxMinutes: 30 })
    expect(await conn.request({ type: 'job', action: 'edit', job: b.id, options: { mode: 'bypassPermissions' } })).toMatchObject({ ok: false, code: 'policy' })
    await conn.request({ type: 'job', action: 'move', job: c.id, to: 0 })
    expect(m.store.queued().map(j => j.prompt)).toEqual(['C', 'A', 'B, but better'])
    await conn.request({ type: 'job', action: 'move', job: c.id, to: 9 })
    expect(m.store.queued().map(j => j.id)).toEqual([a.id, b.id, c.id])
    m.store.updateJob(a.id, { status: 'running' })
    expect(await conn.request({ type: 'job', action: 'edit', job: a.id, prompt: 'too late' })).toMatchObject({ ok: false, code: 'gone' })
  })

  test('scheduling: at a time, at the limit reset, after another task, every day', async () => {
    const m = machine()
    const { conn } = await pairedApp(m, { role: 'operator' })
    const at = Date.now() + 3_600_000
    const timed = await conn.request({ type: 'queue', folder: m.project, prompt: 'At a time', options: { notBefore: at } })
    expect((timed.data as { job: { notBefore: number } }).job.notBefore).toBe(at)
    expect(await conn.request({ type: 'queue', folder: m.project, prompt: 'Far', options: { notBefore: Date.now() + 30 * 86_400_000 } })).toMatchObject({ ok: false, code: 'invalid' })
    expect(await conn.request({ type: 'queue', folder: m.project, prompt: 'Reset', options: { atReset: true } })).toMatchObject({ ok: false, code: 'invalid' })
    const resets = Date.now() + 2 * 3_600_000
    m.store.kvSet('limits', { fiveHour: { usedPct: 91, resetsAt: resets } })
    const reset = await conn.request({ type: 'queue', folder: m.project, prompt: 'Reset', options: { atReset: true } })
    expect((reset.data as { job: { notBefore: number } }).job.notBefore).toBe(resets)
    expect(await conn.request({ type: 'queue', folder: m.project, prompt: 'After', options: { afterJob: 999 } })).toMatchObject({ ok: false, code: 'invalid' })
    const first = (timed.data as { job: { id: number } }).job.id
    const after = await conn.request({ type: 'queue', folder: m.project, prompt: 'After', options: { afterJob: first } })
    expect((after.data as { job: { afterJob: number } }).job.afterJob).toBe(first)
    const daily = await conn.request({ type: 'queue', folder: m.project, prompt: 'Nightly', options: { repeatDaily: 150 } })
    const next = new Date((daily.data as { job: { notBefore: number } }).job.notBefore)
    expect([next.getHours(), next.getMinutes()]).toEqual([2, 30])
  })

  test('a branch task is merged into a clean checkout or thrown away; a pull request needs an owner', async () => {
    const m = machine()
    sh(m.project, 'init', '-q', '-b', 'main')
    sh(m.project, 'config', 'user.email', 't@example.com')
    sh(m.project, 'config', 'user.name', 'T')
    require('node:fs').writeFileSync(join(m.project, 'app.js'), 'console.log(1)\n')
    sh(m.project, 'add', '-A')
    sh(m.project, 'commit', '-q', '-m', 'init')
    const branchTask = async (id: number) => {
      const wt = (await git.worktree(m.project, id, 'Add dark mode'))!
      require('node:fs').writeFileSync(join(wt.dir, `dark-${id}.css`), 'body { background: #000 }\n')
      await git.commitAll(wt.dir, 'Add dark mode')
      const job = m.store.addJob({ ...base, projectDir: m.project, prompt: 'Add dark mode' }, Date.now())
      return m.store.updateJob(job.id, { status: 'done', branch: wt.branch, workDir: wt.dir, finishedAt: Date.now() })
    }
    const operator = await pairedApp(m, { role: 'operator' })
    const one = await branchTask(101)
    expect(await operator.conn.request({ type: 'branch', job: one.id, action: 'pr' })).toMatchObject({ ok: false, code: 'forbidden' })
    // Your checkout has uncommitted changes: nothing is merged.
    require('node:fs').writeFileSync(join(m.project, 'app.js'), 'console.log(2)\n')
    expect(await operator.conn.request({ type: 'branch', job: one.id, action: 'merge' })).toMatchObject({ ok: false, error: expect.stringContaining('uncommitted') })
    sh(m.project, 'checkout', '--', 'app.js')
    const merged = await operator.conn.request({ type: 'branch', job: one.id, action: 'merge' })
    expect(merged).toMatchObject({ ok: true, text: `Merged ${one.branch} into main.` })
    expect(sh(m.project, 'log', '-1', '--format=%s')).toBe("Merge branch 'add-dark-mode'")
    expect(require('node:fs').existsSync(join(m.project, 'dark-101.css'))).toBe(true)
    expect(sh(m.project, 'branch', '--list', one.branch!)).toBe('')
    expect(m.store.getJob(one.id)!.branchNote).toBe(`Merged ${one.branch} into main.`)

    const two = await branchTask(102)
    expect(await operator.conn.request({ type: 'branch', job: two.id, action: 'discard' })).toMatchObject({ ok: true })
    expect(sh(m.project, 'branch', '--list', two.branch!)).toBe('')
    expect(require('node:fs').existsSync(two.workDir!)).toBe(false)
    expect(require('node:fs').existsSync(join(m.project, 'dark-102.css'))).toBe(false)

    const owner = await pairedApp(m, { role: 'owner' })
    const three = await branchTask(103)
    expect(await owner.conn.request({ type: 'branch', job: three.id, action: 'pr' })).toMatchObject({ ok: false, code: 'failed' })
    const plain = m.store.addJob({ ...base, projectDir: m.project, prompt: 'In place' }, Date.now())
    expect(await owner.conn.request({ type: 'branch', job: plain.id, action: 'merge' })).toMatchObject({ ok: false, code: 'invalid' })
  })

  test('a reply to a task on its own branch goes on there, as the project’s task, and is merged with it', async () => {
    const m = machine()
    sh(m.project, 'init', '-q', '-b', 'main')
    sh(m.project, 'config', 'user.email', 't@example.com')
    sh(m.project, 'config', 'user.name', 'T')
    sh(m.project, 'commit', '-q', '--allow-empty', '-m', 'init')
    const wt = (await git.worktree(m.project, 201, 'Add coupons'))!
    const first = m.store.addJob({ ...base, projectDir: m.project, prompt: 'Add coupons' }, Date.now())
    m.store.updateJob(first.id, { status: 'done', branch: wt.branch, workDir: wt.dir, sessionId: 's-1', finishedAt: Date.now() })
    conversations = [{ sessionId: 's-1', cwd: wt.dir, title: 'Add coupons', lastPrompt: null, lastReply: null, updatedAt: 1, model: null, permissionMode: null, limit: null, where: null, busy: false, running: false }]
    const { conn } = await pairedApp(m, { role: 'operator' })
    const reply = { type: 'queue', folder: m.project, prompt: 'And gift cards', options: { policy: 'session', session: 's-1' } } as const
    const { job } = (await conn.request(reply)).data as { job: Job }
    expect(m.store.getJob(job.id)).toMatchObject({ projectDir: m.project, sessionId: 's-1' })
    await m.runner.tick()
    // Where the conversation is, on its branch.
    expect(m.store.getJob(job.id)).toMatchObject({ status: 'running', workDir: wt.dir, branch: wt.branch, launchSpec: { cwd: wt.dir } })
    require('node:fs').writeFileSync(join(wt.dir, 'cards.js'), 'export {}\n')
    m.store.updateJob(job.id, { status: 'done', finishedAt: Date.now() })
    expect(await conn.request({ type: 'branch', job: job.id, action: 'merge' })).toMatchObject({ ok: true, text: `Merged ${wt.branch} into main. It has the work of #${first.id}–#${job.id}.` })
    expect(existsSync(join(m.project, 'cards.js'))).toBe(true)
    expect(m.store.getJob(first.id)!.branchNote).toBe(`Merged with #${job.id}`)
    // Merged, its copy is gone, and the conversation with it.
    expect(await conn.request({ ...reply, prompt: 'And wish lists' })).toMatchObject({ ok: false, code: 'not-found', error: expect.stringContaining('can’t go on') })
  })

  test('the features of a chain reaction share a branch: thrown away only when that was said, merged together', async () => {
    const m = machine({ chains: true })
    sh(m.project, 'init', '-q', '-b', 'main')
    sh(m.project, 'config', 'user.email', 't@example.com')
    sh(m.project, 'config', 'user.name', 'T')
    require('node:fs').writeFileSync(join(m.project, 'app.js'), 'console.log(1)\n')
    sh(m.project, 'add', '-A')
    sh(m.project, 'commit', '-q', '-m', 'init')
    const features = async (id: number) => {
      const wt = (await git.worktree(m.project, id, 'chain reaction'))!
      const jobs: Job[] = []
      for (const name of ['Dark mode', 'Search']) {
        const job = m.store.addJob({ ...base, projectDir: m.project, prompt: `${name}\n\nBuild it in ${m.project}`, group: 'chain-1', source: 'chain', stackedOn: jobs.at(-1)?.id }, Date.now())
        require('node:fs').writeFileSync(join(wt.dir, `${name}-${id}.txt`), 'x\n')
        await git.commitAll(wt.dir, name)
        jobs.push(m.store.updateJob(job.id, { status: 'done', branch: wt.branch, workDir: wt.dir, finishedAt: Date.now() }))
      }
      return { wt, jobs }
    }
    const operator = await pairedApp(m, { role: 'operator' })
    const one = await features(201)
    // An app that doesn't know they go together only throws one away in its own mind: nothing happens, and it's told why.
    expect(await operator.conn.request({ type: 'branch', job: one.jobs[0]!.id, action: 'discard' })).toMatchObject({ ok: false, code: 'invalid', error: expect.stringContaining('thrown away together') })
    expect(sh(m.project, 'branch', '--list', one.wt.branch)).not.toBe('')
    expect(await operator.conn.request({ type: 'branch', job: one.jobs[0]!.id, action: 'discard', all: true })).toMatchObject({ ok: true, text: `Threw away ${one.wt.branch}, with the work of 2 tasks.` })
    expect(sh(m.project, 'branch', '--list', one.wt.branch)).toBe('')

    const two = await features(202)
    expect(await operator.conn.request({ type: 'branch', job: two.jobs[0]!.id, action: 'merge' })).toMatchObject({ ok: true })
    expect(['Dark mode-202.txt', 'Search-202.txt', 'Search-201.txt'].map(f => require('node:fs').existsSync(join(m.project, f)))).toEqual([true, true, false])
    expect(two.jobs.map(j => m.store.getJob(j.id)!.branchNote)).toEqual([`Merged with #${two.jobs[1]!.id}`, expect.stringContaining('Merged')])
  })

  test('opening a conversation on the computer: says what came of it', async () => {
    let answer: 'opened' | 'missing' | 'failed' = 'opened'
    const m = machine({ openInVsCode: async () => answer })
    const { conn } = await pairedApp(m, { role: 'operator' })
    const job = m.store.addJob({ ...base, projectDir: m.project, prompt: 'x' }, Date.now())
    m.store.updateJob(job.id, { sessionId: '3f0c2a9e-0000-4000-8000-000000000008' })
    expect(await conn.request({ type: 'open', job: job.id })).toMatchObject({ ok: true, text: 'Opened in VS Code on build-box.' })
    answer = 'missing'
    expect(await conn.request({ type: 'open', job: job.id })).toMatchObject({ ok: false, error: expect.stringContaining('VS Code isn’t on build-box') })
    answer = 'failed'
    expect(await conn.request({ type: 'open', job: job.id })).toMatchObject({ ok: false, error: expect.stringContaining('didn’t start on build-box') })
  })

  test('opening a conversation on the computer needs a screen there', async () => {
    const m = machine()
    const { conn } = await pairedApp(m, { role: 'operator' })
    const job = m.store.addJob({ ...base, projectDir: m.project, prompt: 'x' }, Date.now())
    expect(await conn.request({ type: 'open', job: job.id })).toMatchObject({ ok: false, code: 'invalid' })
    m.store.updateJob(job.id, { sessionId: '3f0c2a9e-0000-4000-8000-000000000009' })
    expect(await conn.request({ type: 'open', job: job.id })).toMatchObject({ ok: false, code: 'failed', error: 'Nobody is logged in at build-box’s screen, so there’s nowhere to open it.' })
    // A task's own copy goes once it's merged, and the conversation is only found from there.
    m.store.updateJob(job.id, { workDir: join(m.project, 'gone', 'copy-1') })
    const gone = await conn.request({ type: 'open', job: job.id })
    expect(gone).toMatchObject({ ok: false, code: 'not-found' })
    expect(gone.error).toContain('copy-1, is gone')
  })
})

describe('prompts', () => {
  test('an upload comes back as a path; a task names its attachments, and only real uploads', async () => {
    const m = machine()
    const { conn } = await pairedApp(m, { role: 'operator' })
    const up = await conn.request({ type: 'upload', name: '../../Screen Shot 1.png', data: Buffer.from('png bytes').toString('base64') })
    expect(up.ok).toBe(true)
    const path = (up.data as { path: string }).path
    expect(path.startsWith(join(dir, 'uploads'))).toBe(true)
    expect(path.endsWith('-Screen-Shot-1.png')).toBe(true)
    expect(require('node:fs').readFileSync(path, 'utf8')).toBe('png bytes')
    const queued = await conn.request({ type: 'queue', folder: m.project, prompt: 'Why does this crash?', options: { attachments: [path], group: 'try-3' } })
    expect(queued.ok).toBe(true)
    expect(m.store.queued()[0]).toMatchObject({ attachments: [path], group: 'try-3' })
    expect((queued.data as { job: { attachments: string[] } }).job.attachments).toEqual([basename(path)])
    expect(await conn.request({ type: 'queue', folder: m.project, prompt: 'x', options: { attachments: ['/etc/hosts'] } })).toMatchObject({ ok: false, code: 'invalid' })
    const viewer = await pairedApp(m, { role: 'viewer' })
    expect(await viewer.conn.request({ type: 'upload', name: 'a.txt', data: 'aGk=' })).toMatchObject({ ok: false, code: 'forbidden' })
  })

  test('slash commands and skills: the project’s and yours, only in shared folders', async () => {
    const m = machine()
    const { conn } = await pairedApp(m, { role: 'viewer' })
    const fs = require('node:fs')
    fs.mkdirSync(join(m.project, '.claude', 'commands', 'frontend'), { recursive: true })
    fs.writeFileSync(join(m.project, '.claude', 'commands', 'review.md'), '---\ndescription: Review the diff for bugs\n---\nLook at...')
    fs.writeFileSync(join(m.project, '.claude', 'commands', 'frontend', 'component.md'), '# Make a component\nWith tests.')
    fs.mkdirSync(join(dir, 'claude', 'skills', 'release-notes'), { recursive: true })
    fs.writeFileSync(join(dir, 'claude', 'skills', 'release-notes', 'SKILL.md'), '---\nname: release-notes\ndescription: Write release notes from the log\n---\n')
    const r = await conn.request({ type: 'commands', folder: m.project })
    expect((r.data as { commands: unknown[] }).commands).toEqual([
      { name: 'frontend:component', description: 'Make a component', scope: 'project', kind: 'command' },
      { name: 'review', description: 'Review the diff for bugs', scope: 'project', kind: 'command' },
      { name: 'release-notes', description: 'Write release notes from the log', scope: 'user', kind: 'skill' },
    ])
    expect(await conn.request({ type: 'commands', folder: m.outside })).toMatchObject({ ok: false, code: 'policy' })
  })
})

describe('machines, money, safety', () => {
  const base = { plan: false, review: false, execMode: 'auto' as const, model: 'haiku', effort: 'low' as const, sessionPolicy: 'new' as const, source: 'remote' }

  test('history: paging back, a status, words in the prompt or the answer', async () => {
    const m = machine()
    const { conn } = await pairedApp(m, { role: 'viewer' })
    const ids: number[] = []
    for (const [i, p] of ['Add CSV export', 'Fix the 50% bug', 'Add dark mode', 'Fix flaky test'].entries()) {
      const j = m.store.addJob({ ...base, projectDir: m.project, prompt: p }, Date.now())
      m.store.updateJob(j.id, { status: i === 3 ? 'failed' : 'done', finishedAt: Date.now() + i, lastMessage: i === 2 ? 'The toggle is in Settings' : null })
      ids.push(j.id)
    }
    const page = async (o: object) => (await conn.request({ type: 'jobs', ...o })).data as { recent: { id: number }[]; more: boolean }
    expect(await page({ recent: 3 })).toMatchObject({ recent: [{ id: ids[3] }, { id: ids[2] }, { id: ids[1] }], more: true })
    expect((await page({ recent: 2, before: ids[3]! + 1 })).recent.map(j => j.id)).toEqual([ids[3]!, ids[2]!])
    expect((await page({ recent: 2, before: ids[3]! + 1 })).more).toBe(true)
    expect((await page({ recent: 2, before: ids[1] })).recent.map(j => j.id)).toEqual([ids[0]!])
    expect((await page({ status: 'failed' })).recent.map(j => j.id)).toEqual([ids[3]!])
    expect((await page({ query: 'add' })).recent.map(j => j.id)).toEqual([ids[2]!, ids[0]!])
    expect((await page({ query: 'settings toggle' })).recent.map(j => j.id)).toEqual([ids[2]!])
    expect((await page({ query: '50%' })).recent.map(j => j.id)).toEqual([ids[1]!])
    expect((await page({ query: '%' })).recent.map(j => j.id)).toEqual([ids[1]!])
  })

  test('chats: a search through titles and last messages, in shared folders', async () => {
    const m = machine()
    const { conn } = await pairedApp(m, { role: 'viewer' })
    const chat = (id: string, title: string, cwd: string) => ({ sessionId: id, cwd, title, lastPrompt: null, lastReply: 'Moved the price lookup', updatedAt: 1, model: null, permissionMode: null, limit: null, where: null, busy: false, running: false })
    conversations = [chat('a', 'Refactor the checkout', m.project), chat('b', 'Checkout notes', m.outside), chat('c', 'Dark mode', m.project)]
    const r = await conn.request({ type: 'chats', query: 'checkout price' })
    expect((r.data as { chats: { session: string }[] }).chats.map(c => c.session)).toEqual(['a'])
  })

  test('chats: pages and searches, in a folder and across them; never one outside the shared folders', async () => {
    const m = machine()
    const { conn } = await pairedApp(m, { role: 'viewer' })
    const other = join(m.project, '..', 'notes')
    const chat = (id: string, title: string, cwd: string) => ({ sessionId: id, cwd, title, lastPrompt: null, lastReply: null, updatedAt: 1, model: null, permissionMode: null, limit: null, where: null, busy: false, running: false })
    conversations = [chat('a', 'Checkout speed', m.project), chat('b', 'Ideas', other), chat('x', 'Checkout secrets', m.outside), chat('c', 'Dark mode', m.project), chat('d', 'Checkout tests', m.project), chat('e', 'Checkout copy', other)]
    const page = async (o: object) => {
      const r = (await conn.request({ type: 'chats', limit: 2, ...o })).data as { chats: { session: string }[]; more: boolean }
      return `${r.chats.map(c => c.session).join('')}${r.more ? '+' : ''}`
    }
    expect([await page({}), await page({ page: 1 }), await page({ page: 2 })]).toEqual(['ab+', 'cd+', 'e'])
    expect([await page({ folder: m.project }), await page({ folder: m.project, page: 1 })]).toEqual(['ac+', 'd'])
    expect([await page({ query: 'checkout' }), await page({ query: 'checkout', page: 1 })]).toEqual(['ad+', 'e'])
    expect([await page({ folder: other, query: 'checkout' }), await page({ query: 'notes ideas' })]).toEqual(['e', 'b'])
  })

  test('a chat from another folder, or on a task’s own branch, goes on where it belongs; tasks say its name', async () => {
    const m = machine()
    const { conn } = await pairedApp(m)
    const other = join(m.project, '..', 'notes')
    const tree = join(other, '.claude', 'worktrees', 'afterhours-1')
    require('node:fs').mkdirSync(tree, { recursive: true })
    const first = await conn.request({ type: 'queue', folder: other, prompt: 'Start' })
    m.store.updateJob((first.data as { job: { id: number } }).job.id, { workDir: tree, status: 'done', finishedAt: 1 })
    conversations = [{ sessionId: 'a', cwd: tree, title: 'Meeting notes', lastPrompt: null, lastReply: null, updatedAt: 1, model: null, permissionMode: null, limit: null, where: null, busy: false, running: false }]
    expect(await conn.request({ type: 'chats' })).toMatchObject({ data: { chats: [{ session: 'a', folder: tree, project: other }] } })
    // The folder sent along is still the one that was picked before.
    const sent = await conn.request({ type: 'queue', folder: m.project, prompt: 'Go on', options: { session: 'a' } })
    expect(sent).toMatchObject({ ok: true, data: { job: { folder: other, session: 'a', chatTitle: 'Meeting notes' } } })
    await conn.request({ type: 'chat.rename', session: 'a', title: 'Notes from May' })
    expect((await conn.request({ type: 'snapshot' })).data).toMatchObject({ queued: [{ chatTitle: 'Notes from May' }] })
  })

  test('folders: where tasks and chats were lately, newest first; a folder’s tasks; a chat renamed', async () => {
    const m = machine()
    const { conn } = await pairedApp(m)
    const now = Date.now()
    const chat = (id: string, title: string, cwd: string, updatedAt: number) => ({ sessionId: id, cwd, title, lastPrompt: null, lastReply: 'Done', updatedAt, model: null, permissionMode: null, limit: null, where: null, busy: false, running: false })
    const other = join(m.project, '..', 'notes')
    require('node:fs').mkdirSync(other, { recursive: true })
    conversations = [chat('a', 'Refactor the checkout', m.project, now - 60_000), chat('b', 'Ideas', other, now - 30_000), chat('c', 'Secrets', m.outside, now)]
    await conn.request({ type: 'queue', folder: m.project, prompt: 'Add a CSV export' })
    const list = (await conn.request({ type: 'projects' })).data as { projects: { path: string; name: string; tasks: number; chats: number }[] }
    // The folder outside the shared ones isn't listed; the one with a task just queued is first.
    expect(list.projects.map(p => [p.name, p.tasks, p.chats])).toEqual([
      [require('node:path').basename(m.project), 1, 1],
      ['notes', 0, 1],
    ])
    const r = await conn.request({ type: 'jobs', folder: other })
    expect((r.data as { recent: unknown[] }).recent).toEqual([])
    expect(await conn.request({ type: 'jobs', folder: m.outside })).toMatchObject({ ok: false, code: 'policy' })

    expect((await conn.request({ type: 'chat.rename', session: 'a', title: 'Checkout speed' })).text).toBe('Renamed to “Checkout speed”.')
    expect(conversations[0]!.title).toBe('Checkout speed')
    // By text as well, and there too only in the shared folders.
    expect((await conn.request({ type: 'command', text: 'rename @c Mine' })).text).not.toContain('Renamed')
    expect(await conn.request({ type: 'chat.rename', session: 'c', title: 'Mine' })).toMatchObject({ ok: false, code: 'policy' })
  })

  test('the snapshot lists every running task and what each queued one waits for; stop and say name a task', async () => {
    const m = machine()
    const { conn, snapshots } = await pairedApp(m)
    // Apps from before 0.9.0 show "Tasks at once" only where this is.
    expect(snapshots[0]!.features).not.toContain('parallel')
    expect(await conn.request({ type: 'settings.parallel', n: 2 } as never)).toMatchObject({ ok: false })
    const other = join(dir, 'projects', 'blog')
    mkdirSync(other, { recursive: true })
    const spec = (projectDir: string) => ({ projectDir, prompt: 'x', plan: false, review: false, execMode: 'auto' as const, model: 'haiku', effort: 'low' as const, sessionPolicy: 'new' as const, source: 'test' })
    const a = m.runner.enqueue(spec(m.project))
    const b = m.runner.enqueue(spec(other))
    const c = m.runner.enqueue(spec(other))
    await m.runner.tick()
    await m.runner.tick()
    const snap = (await conn.request({ type: 'snapshot' })).data as { active: { id: number }; running: { id: number }[]; queued: { id: number; waitsFor: number | null }[] }
    expect(snap.running.map(j => j.id)).toEqual([a.id, b.id])
    expect(snap.active.id).toBe(a.id)
    expect(snap.queued).toMatchObject([{ id: c.id, waitsFor: b.id }])
    // A control names its task: stopping #b holds only #b.
    expect(await conn.request({ type: 'control', action: 'stop', job: b.id })).toMatchObject({ ok: true })
    expect([a.id, b.id].map(id => m.store.getJob(id)!.status)).toEqual(['running', 'held'])
    // #c isn't running: refused, not done to another task.
    expect(await conn.request({ type: 'control', action: 'stop', job: 999 })).toMatchObject({ ok: false, code: 'gone' })
    expect(await conn.request({ type: 'say', text: 'hello', job: 999 })).toMatchObject({ ok: false, code: 'gone' })
  })

  test('updates, for owners: which version is out, putting it in, by itself on and off, and how it went', async () => {
    let info: UpdateInfo = { version: '0.7.0', latest: '0.8.0', stage: 'idle', error: null, byHand: null, auto: false }
    let [installs, reachable] = [0, true]
    const m = machine({
      updates: {
        info: () => info,
        install: async () => {
          installs++
          if (!reachable) return { ok: false, text: 'Couldn’t look for a new version: GitHub answered 503.' }
          info = { ...info, stage: 'installing' }
          return { ok: true, text: 'Updating to 0.8.0. A message follows when it’s done.' }
        },
        setAuto: on => {
          info = { ...info, auto: on }
          return { ok: true, text: 'Saved.' }
        },
      },
    })
    for (const role of ['viewer', 'operator'] as const) {
      const other = await pairedApp(m, { role, name: role })
      expect(await other.conn.request({ type: 'update', action: 'status' })).toMatchObject({ ok: false, code: 'forbidden' })
      expect(await other.conn.request({ type: 'update', action: 'install' })).toMatchObject({ ok: false, code: 'forbidden' })
    }
    expect(installs).toBe(0)
    const owner = await pairedApp(m)
    expect(owner.snapshots[0]!.features).toContain('update')
    expect((await owner.conn.request({ type: 'update', action: 'status' })).data).toEqual(info)
    expect((await owner.conn.request({ type: 'update', action: 'auto', on: true })).data).toMatchObject({ auto: true })
    reachable = false
    expect(await owner.conn.request({ type: 'update', action: 'install' })).toMatchObject({ ok: false, code: 'failed', error: 'Couldn’t look for a new version: GitHub answered 503.' })
    reachable = true
    expect(await owner.conn.request({ type: 'update', action: 'install' })).toMatchObject({ ok: true, text: 'Updating to 0.8.0. A message follows when it’s done.', data: { stage: 'installing' } })
    // Looking changes nothing and isn't audited; the rest is.
    expect(m.remote.auditLog(20).filter(e => e.action === 'update' && e.deviceName === 'Test phone').map(e => `${e.detail}${e.ok ? '' : ' (refused)'}`)).toEqual(['install', 'install (refused)', 'auto on'])
    // Where it can't update itself, the answer says what to run.
    info = { ...info, byHand: { say: 'It came with Homebrew. On the computer, run:', run: 'brew upgrade afterhours' } }
    reachable = false
    expect(await owner.conn.request({ type: 'update', action: 'install' })).toMatchObject({ ok: false, code: 'unsupported' })
    const done: Notice = { type: 'update', from: '0.7.0', to: '0.8.0', notes: '* Faster', error: null }
    m.remote.notice('Updated', done)
    await until(() => owner.events.some(e => e.notice.type === 'update'))
    expect(owner.events.find(e => e.notice.type === 'update')!.notice).toEqual(done)
  })

  test('an update asked for twice by the same request (its answer got lost) is asked for once', async () => {
    let installs = 0
    const info: UpdateInfo = { version: '0.7.0', latest: null, stage: 'idle', error: null, byHand: null, auto: false }
    const m = machine({ updates: { info: () => info, install: async () => (installs++, { ok: true, text: 'Updating.' }), setAuto: () => ({ ok: true, text: '' }) } })
    const request = { type: 'update', action: 'install', id: 'the-same-request-id' } as Request
    const one = await m.remote.ask(request)
    const two = await m.remote.ask(request)
    expect(one).toMatchObject({ ok: true, text: 'Updating.' })
    expect(two).toEqual(one)
    expect(installs).toBe(1)
  })

  test('health for everyone, the log only for owners; restart and invites for owners', async () => {
    const m = machine()
    require('node:fs').writeFileSync(join(dir, 'cqd.log'), 'line one\nline two\n')
    const viewer = await pairedApp(m, { role: 'viewer' })
    const h = (await viewer.conn.request({ type: 'health' })).data as { version: string; uptimeSec: number; logs?: string[]; load: number }
    expect(h.version).toBe('0.1.0-test')
    expect(h.uptimeSec).toBeGreaterThan(0)
    expect(h.logs).toBeUndefined()
    expect(await viewer.conn.request({ type: 'restart' })).toMatchObject({ ok: false, code: 'forbidden' })
    expect(await viewer.conn.request({ type: 'pair.offer', role: 'viewer' })).toMatchObject({ ok: false, code: 'forbidden' })
    expect(await viewer.conn.request({ type: 'audit' })).toMatchObject({ ok: false, code: 'forbidden' })

    const owner = await pairedApp(m, { role: 'owner' })
    expect(((await owner.conn.request({ type: 'health' })).data as { logs: string[] }).logs).toEqual(['line one', 'line two'])
    const invite = await owner.conn.request({ type: 'pair.offer', role: 'operator' })
    expect((invite.data as { link: string }).link).toStartWith('afterhours://pair?')
    const before = restarts
    expect(await owner.conn.request({ type: 'restart' })).toMatchObject({ ok: true })
    await until(() => restarts === before + 1)
    const audit = (await owner.conn.request({ type: 'audit', limit: 50 })).data as { entries: { action: string }[] }
    expect(audit.entries.map(e => e.action)).toContain('restart')
  })

  test('Claude Code: the account for owners, MCP servers by name only, and CLAUDE.md', async () => {
    const m = machine()
    const fs = require('node:fs')
    fs.writeFileSync(
      join(dir, 'claude.json'),
      JSON.stringify({
        oauthAccount: { emailAddress: 'me@example.com', organizationName: 'Me' },
        mcpServers: { github: { type: 'http', url: 'https://x', headers: { Authorization: 'Bearer secret' } } },
        projects: { [m.project]: { mcpServers: { db: { command: 'pg-mcp', env: { PGPASSWORD: 'secret' } } } } },
      }),
    )
    fs.writeFileSync(join(m.project, '.mcp.json'), JSON.stringify({ mcpServers: { linear: { type: 'sse', url: 'https://y' } } }))
    fs.writeFileSync(join(m.project, 'CLAUDE.md'), '# Shop\nUse bun.\n')
    const viewer = await pairedApp(m, { role: 'viewer' })
    const v = (await viewer.conn.request({ type: 'claude', folder: m.project })).data as Record<string, unknown>
    expect(v.account).toBeUndefined()
    expect(v.mcp).toEqual([
      { name: 'github', scope: 'user', type: 'http' },
      { name: 'db', scope: 'local', type: 'stdio' },
      { name: 'linear', scope: 'project', type: 'sse' },
    ])
    expect(JSON.stringify(v)).not.toContain('secret')
    expect(v.memory).toEqual({ path: join(m.project, 'CLAUDE.md'), exists: true, text: '# Shop\nUse bun.\n' })
    expect(await viewer.conn.request({ type: 'claude.md', folder: m.project, text: 'x' })).toMatchObject({ ok: false, code: 'forbidden' })
    const owner = await pairedApp(m, { role: 'owner' })
    expect(((await owner.conn.request({ type: 'claude' })).data as { account: unknown }).account).toEqual({ email: 'me@example.com', organization: 'Me' })
    expect(await owner.conn.request({ type: 'claude.md', folder: m.project, text: '# Shop\nUse bun. Run tests with bun test.\n' })).toMatchObject({ ok: true })
    expect(fs.readFileSync(join(m.project, 'CLAUDE.md'), 'utf8')).toContain('bun test')
    expect(await owner.conn.request({ type: 'claude.md', folder: m.outside, text: 'x' })).toMatchObject({ ok: false, code: 'policy' })
  })

  test('the limits over the last week, as sampled from the status line', async () => {
    const m = machine()
    const { conn } = await pairedApp(m, { role: 'viewer' })
    const job = m.store.addJob({ ...base, projectDir: m.project, prompt: 'x' }, Date.now())
    m.store.updateJob(job.id, { status: 'running' })
    const line = (five: number) => ({ rate_limits: { five_hour: { used_percentage: five, resets_at: Math.floor(Date.now() / 1000) + 3600 }, seven_day: { used_percentage: 20, resets_at: Math.floor(Date.now() / 1000) + 86400 } } })
    m.runner.onStatusline(job.id, line(40))
    m.runner.onStatusline(job.id, line(40.4))
    m.runner.onStatusline(job.id, line(55))
    const r = await conn.request({ type: 'limits.history' })
    expect((r.data as { samples: { fiveHour: number }[] }).samples.map(s => s.fiveHour)).toEqual([40, 55])
  })
})

describe('pushes and problem reports', () => {
  const prefs = { events: { requests: true, done: true, failed: true, limits: true }, quiet: null, details: true }

  test('each device registers its token and choices; a removed device gets nothing more', async () => {
    pushed = []
    const m = machine()
    const phone = await pairedApp(m, { name: 'Phone', role: 'viewer' })
    const tablet = await pairedApp(m, { name: 'Tablet' })
    expect((await phone.conn.request({ type: 'push.register', token: 'ExponentPushToken[phone]', prefs })).ok).toBe(true)
    expect((await tablet.conn.request({ type: 'push.register', token: 'ExponentPushToken[tablet]', prefs: { ...prefs, details: false, events: { ...prefs.events, done: false } } })).ok).toBe(true)
    const job = m.store.addJob({ plan: false, review: false, execMode: 'auto', model: 'haiku', effort: 'low', sessionPolicy: 'new', source: 'remote', projectDir: m.project, prompt: 'Run the tests' }, Date.now())
    m.remote.notice('🔐 #1 wants to use Bash: npm test', { type: 'permission', job, code: 'k3x9', tool: 'Bash', detail: 'npm test', minutes: 15 })
    await until(() => pushed.length === 2)
    expect(pushed.map(p => [p.to, p.title, p.body])).toEqual([
      ['ExponentPushToken[phone]', 'build-box', '#1 wants to use Bash: npm test'],
      ['ExponentPushToken[tablet]', 'build-box', `#${job.id} needs you.`],
    ])
    m.remote.notice('✅ done', { type: 'done', job, diff: null, next: null })
    await until(() => pushed.length === 3)
    expect(pushed[2]!.to).toBe('ExponentPushToken[phone]')
    // Off on the phone; the tablet removed: nothing more for either.
    await phone.conn.request({ type: 'push.register', token: null, prefs })
    await tablet.conn.request({ type: 'devices.remove', device: peerId(phone.id.publicKey) })
    const owner = await pairedApp(m, { name: 'Owner' })
    await owner.conn.request({ type: 'devices.remove', device: peerId(tablet.id.publicKey) })
    expect(m.remote.db.pushTargets()).toEqual([])
    m.remote.notice('🔐 again', { type: 'permission', job, code: 'k3y0', tool: 'Bash', detail: 'npm test', minutes: 15 })
    await Bun.sleep(100)
    expect(pushed.length).toBe(3)
    expect(m.remote.db.auditLog(20).filter(e => e.action === 'push.register').map(e => e.detail)).toEqual(['off', 'on', 'on, with details'])
  })

  test('a problem report lands in the app-reports log, with the device’s name', async () => {
    const m = machine()
    const { conn } = await pairedApp(m, { name: 'Pixel', role: 'viewer' })
    const r = await conn.request({ type: 'report', text: 'The diff screen is blank on a big file.', app: 'afterhours-app/0.2.0', platform: 'android' })
    expect(r).toMatchObject({ ok: true, text: 'Thanks. It’s in build-box’s app-reports log.' })
    const log = await Bun.file(join(dir, 'logs', 'app-reports.log')).text()
    expect(log).toContain('· Pixel · afterhours-app/0.2.0 · android\nThe diff screen is blank on a big file.')
  })
})

describe('this machine runs its own relay', () => {
  function servingMachine() {
    // The public address is Tailscale's; here only the local one exists.
    return machine({ remote: { relay: 'wss://mac.example.ts.net/v1', serve: { port: 0 }, publicUrl: 'https://mac.example.ts.net/' } })
  }

  test('it reaches its own relay locally, and links give the public address', async () => {
    const m = servingMachine()
    await until(() => m.remote.status().connected)
    const serving = m.remote.status().serving!
    expect(serving).toMatchObject({ port: 0, error: null, publicUrl: 'https://mac.example.ts.net/' })
    const offer = m.remote.openOffer({ role: 'owner', autoApprove: true })
    if (typeof offer === 'string') throw new Error(offer)
    expect(parsePairingLink(offer.link).relay).toBe('wss://mac.example.ts.net/v1')
    // It serves the relay and nothing else (no app pages).
    expect((await fetch(`http://127.0.0.1:${serving.listening}/machine/x`)).status).toBe(200)
    expect(await (await fetch(`http://127.0.0.1:${serving.listening}/machine/x`)).text()).toContain('Afterhours relay')
  })

  test('turned off: no relay here', async () => {
    const m = servingMachine()
    await until(() => m.remote.status().connected)
    const port = m.remote.status().serving!.listening!
    m.setRemote({ serve: null, publicUrl: null })
    m.remote.apply()
    expect(m.remote.status().serving).toBeNull()
    await expect(fetch(`http://127.0.0.1:${port}/health`)).rejects.toThrow()
  })
})

describe('the page on this computer (cq web)', () => {
  /** No relay, no key, no paired device: what somebody has who only uses the page. */
  const alone = (o: Parameters<typeof machine>[0] = {}) => machine({ ...o, remote: { enabled: false, relay: null, ...o.remote } })
  const base = { plan: false, review: false, execMode: 'auto' as const, model: 'haiku', effort: 'low' as const, sessionPolicy: 'new' as const, source: 'remote' }
  let asked = 0
  const ask = (m: ReturnType<typeof machine>, request: Parameters<MachineConnection['request']>[0]) => m.remote.ask({ ...request, id: `page-${String(++asked).padStart(4, '0')}` } as Request)

  test('it needs no remote access: an owner’s whole view, and no key is made for it', async () => {
    const m = alone()
    const snap = (await ask(m, { type: 'snapshot' })).data as Snapshot
    expect(snap).toMatchObject({ role: 'owner', machine: { name: 'build-box' }, policy: { allowBypass: true, allowScreens: true, allowTyping: true } })
    expect(snap.machine.id).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(existsSync(join(dir, 'identity.json'))).toBe(false)
    expect(m.remote.status()).toMatchObject({ enabled: false, machine: null })
    // There's nobody to invite over a relay that's off, and it says so.
    expect(await ask(m, { type: 'pair.offer', role: 'viewer' })).toMatchObject({ ok: false })
  })

  test('with a key from when remote access was on, it says the id apps knew', async () => {
    const m = machine()
    await until(() => m.remote.status().connected)
    const id = m.remote.machineId()
    const later = alone()
    expect(((await ask(later, { type: 'snapshot' })).data as Snapshot).machine.id).toBe(id!)
  })

  test('what it does is said to come from this computer', async () => {
    const m = alone({ mac: new FakePower() })
    const queued = await ask(m, { type: 'queue', folder: m.project, prompt: 'x', options: { plan: false, policy: 'new', isolate: false } })
    const { id } = (queued.data as { job: Job }).job
    await m.runner.tick()
    expect(m.store.getJob(id)!.status).toBe('running')
    m.store.addApproval('ab12', id, 'permission', { tool: 'Bash' }, Date.now())
    m.remote.tick()
    expect(await ask(m, { type: 'answer', code: 'ab12', decision: 'allow' })).toMatchObject({ ok: true })
    m.remote.tick()
    expect(m.remote.db.eventsForJob(id).map(e => e.text)).toContain(`#${id}'s request ab12 was allowed from this computer.`)
    expect(await ask(m, { type: 'control', action: 'kill', job: id })).toMatchObject({ ok: true })
    expect(m.store.getJob(id)).toMatchObject({ status: 'cancelled', error: 'Killed by this computer' })
    expect((await ask(m, { type: 'command', text: 'awake 2h' })).ok).toBe(true)
    expect(m.remote.auditLog(10).map(e => `${e.deviceName}: ${e.action} ${e.detail}`)).toEqual([
      'this computer: command awake',
      `this computer: control kill #${id}`,
      'this computer: answer ab12 allow',
      `this computer: queue ${m.project} · 1 characters`,
    ])
  })

  test('a permission request says what to look at twice; apps work that out themselves', async () => {
    const m = machine()
    const app = await pairedApp(m)
    const job = m.runner.enqueue({ ...base, projectDir: m.project, prompt: 'x' })
    m.store.addApproval('ab12', job.id, 'permission', { tool: 'Bash', input: { command: 'rm -rf build' } }, Date.now())
    m.store.addApproval('cd34', job.id, 'question', { questions: [{ question: 'Which?' }] }, Date.now())
    const approvals = async (snap: unknown) => (snap as Snapshot).approvals.map(a => [a.kind, a.risk?.level, a.risk?.reasons.length])
    expect(await approvals((await ask(m, { type: 'snapshot' })).data)).toEqual([['permission', 'high', 1], ['question', undefined, undefined]])
    expect(await approvals((await app.conn.request({ type: 'snapshot' })).data)).toEqual([['permission', undefined, undefined], ['question', undefined, undefined]])
  })

  test('Claude isn’t told that you’re away when you answer at the computer', async () => {
    const m = alone()
    const { id } = m.runner.enqueue({ ...base, projectDir: m.project, prompt: 'x' })
    await m.runner.tick()
    const asking = async (event: string, payload: Record<string, unknown>, answer: object) => {
      const told = m.runner.onHook(event, id, payload)
      await Bun.sleep(0)
      const { code } = m.store.pendingApprovals()[0]!
      expect(await ask(m, { type: 'answer', code, ...answer } as Parameters<typeof ask>[1])).toMatchObject({ ok: true })
      return JSON.stringify(await told)
    }
    const denied = await asking('PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'make deploy' } }, { decision: 'deny', text: 'Not today' })
    expect(denied).toContain('The user denied this. Their note: Not today')
    const answered = await asking('PreToolUse', { tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Which?', options: [{ label: 'red' }, { label: 'blue' }] }] } }, { decision: 'answer', text: 'b' })
    expect(answered).toContain('The user answered: ')
    expect(answered).not.toMatch(/phone|away/)
  })

  test('the same request sent twice is carried out once', async () => {
    const m = alone()
    const request: Request = { type: 'command', id: 'page-twice', text: 'default opus' }
    const first = await m.remote.ask(request)
    await m.remote.ask({ type: 'command', id: 'page-other', text: 'default haiku' })
    expect(await m.remote.ask(request)).toEqual(first)
    expect(m.config().defaults.model).toBe('haiku')
  })

  test('it hears how things stand when it opens, then every change, until it closes', async () => {
    const m = alone()
    m.remote.tick()
    const heard: MachineMessage[] = []
    const stop = m.remote.listen(message => heard.push(message))
    expect(heard.map(h => h.type)).toEqual(['snapshot'])
    await ask(m, { type: 'control', action: 'pause' })
    m.remote.tick()
    expect(heard.at(-1)).toMatchObject({ type: 'state', paused: true })
    m.remote.activity({ job: 4, at: 1, phase: 'start', tool: 'Bash', detail: 'npm test' })
    expect(heard.at(-1)).toEqual({ type: 'activity', job: 4, at: 1, phase: 'start', tool: 'Bash', detail: 'npm test' })
    m.remote.notice('empty', { type: 'empty' })
    expect(heard.at(-1)).toMatchObject({ type: 'event', notice: { type: 'empty' } })
    stop()
    m.remote.notice('empty', { type: 'empty' })
    expect(heard).toHaveLength(4)
  })

  test('apps go on hearing everything beside it, and who answered on the computer', async () => {
    const m = machine()
    const phone = await pairedApp(m)
    const heard: MachineMessage[] = []
    m.remote.listen(message => heard.push(message))
    const job = m.runner.enqueue({ projectDir: m.project, prompt: 'x', plan: false, review: false, execMode: 'auto', model: 'haiku', effort: 'low', sessionPolicy: 'new', source: 'test' })
    m.store.addApproval('ab12', job.id, 'permission', { tool: 'Bash' }, Date.now())
    m.remote.tick()
    await ask(m, { type: 'answer', code: 'ab12', decision: 'deny' })
    m.remote.tick()
    await until(() => phone.events.some(e => e.notice.type === 'resolved'))
    expect(phone.events.find(e => e.notice.type === 'resolved')!.notice).toMatchObject({ code: 'ab12', status: 'denied', by: 'this computer' })
    expect(heard.some(h => h.type === 'event' && h.notice.type === 'resolved')).toBe(true)
  })

  test('a request that’s answered at once is news all the same', async () => {
    const m = alone()
    m.remote.tick()
    const { id } = m.runner.enqueue({ ...base, projectDir: m.project, prompt: 'x' })
    const heard: string[] = []
    m.remote.listen(message => void (message.type === 'event' && heard.push(message.text)))
    m.store.addApproval('ab12', id, 'trust', { folder: m.project }, Date.now())
    m.remote.notice('Trust it?', { type: 'trust', job: m.store.getJob(id)!, code: 'ab12' })
    expect(await ask(m, { type: 'answer', code: 'ab12', decision: 'allow' })).toMatchObject({ ok: true })
    m.remote.tick()
    m.remote.tick()
    expect(heard).toEqual(['Trust it?', `#${id}'s request ab12 was allowed from this computer.`])
  })

  test('project folders outside your home are fine here, and still not for apps', async () => {
    // Nothing set for apps: they get the home folder, and these projects aren't in it (D:\\Code, say).
    const m = machine({ remote: { allowedRoots: [] } })
    // The temp folder itself can be in the home folder (it is on GitHub's Linux runners).
    const home = join(dir, 'home-elsewhere')
    mkdirSync(home, { recursive: true })
    m.setHome(home)
    const app = await pairedApp(m)
    expect(await app.conn.request({ type: 'queue', folder: m.project, prompt: 'x' })).toMatchObject({ ok: false, code: 'policy' })
    expect(await ask(m, { type: 'queue', folder: m.project, prompt: 'x' })).toMatchObject({ ok: true })
    expect((await ask(m, { type: 'folders', query: '' })).data).toContainEqual(expect.objectContaining({ path: join(dir, 'projects'), group: 'root' }))
    // Nor is any other folder, until it's one of them.
    const refused = await ask(m, { type: 'queue', folder: m.outside, prompt: 'y' })
    expect(refused).toMatchObject({ ok: false, code: 'policy' })
    expect(refused.error).toContain('project folders')
    expect(await ask(m, { type: 'folders.roots.set', action: 'add', path: m.outside })).toMatchObject({ ok: true })
    expect(await ask(m, { type: 'queue', folder: m.outside, prompt: 'y' })).toMatchObject({ ok: true })
    expect(await app.conn.request({ type: 'queue', folder: m.outside, prompt: 'z' })).toMatchObject({ ok: false, code: 'policy' })
  })

  test('how much the bot says is there to change only where there is a bot', async () => {
    const m = alone()
    expect(((await ask(m, { type: 'snapshot' })).data as Snapshot).notify).toBeUndefined()
    m.config().telegram = { enabled: true, token: 'x', ownerId: 1, ownerName: null }
    await ask(m, { type: 'command', text: 'notify important' })
    expect(((await ask(m, { type: 'snapshot' })).data as Snapshot).notify).toBe('important')
  })
})
