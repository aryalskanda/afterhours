import { existsSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import hookScript from '../../bin/cq-hook.sh' with { type: 'text' }
import statusScript from '../../bin/cq-statusline.sh' with { type: 'text' }
import { basename, join } from 'node:path'
import { checks } from '../cli/doctor'
import { updateByHand } from '../cli/install'
import { attributionIn } from './attribution'
import { localHost, pageInfo, Web } from '../cli/web'
import { BRAND } from '../shared/brand'
import {
  cleanEnv,
  codeRoots,
  CQ_HOME,
  ensureHome,
  ensureToken,
  findClaude,
  findExecutable,
  loadConfig,
  paths,
  saveConfig,
  TMUX_SOCKET,
  writeFileAtomic,
  type Config,
} from '../shared/config'
import { localFetch } from '../shared/local'
import { selfCommand, VERSION } from '../shared/self'
import { TelegramApi } from '../telegram/api'
import { TelegramBridge, type TelegramStatus } from '../telegram/bot'
import { claudeVersion } from './health'
import { offeredModels, watchModels } from './models'
import { DigestClock, DigestSource } from './digest'
import { mergePr, systemGh } from './prs'
import { Chains } from './chains'
import { Playbooks } from './playbooks'
import { projectLabel } from './format'
import { chatSource, continueSpec } from './chats'
import { runCommand } from './commands'
import { FolderMap } from './folders'
import { LidAwake } from './awake'
import { PowerControl, queueDone } from './power'
import { Notifier } from './notify'
import { Remote, type RemoteStatus } from './remote'
import { allowedRoots, isAllowed } from './remote/router'
import { Runner, waitsForSignIn, type HookPayload, type ToolActivity } from './runner'
import { deliverToInbox } from './inbox'
import { CLAUDE_DIR, CLAUDE_JSON, findConversation, liveConversation, liveSessions, sessionHolders } from './sessions'
import { pruneUploads } from './uploads'
import { askUsage, bothWait, Usage } from './usage'
import { Store } from './store'
import { accountSwitched, claudeAccount, claudeProfileAt } from './claude-info'
import { AccountSwitch, authLogout, authStatus, dropRetiredToken, retireToken } from './account'
import { SignIn } from './signin'
import { CHECK_EVERY_MS as DISK_CHECK_MS, DiskWatch, freeBytes, isDiskFull } from './disk'
import { startUpdateChecks, Updates } from './updates'
import { git } from './system'
import { hasFullDiskAccess, KeepAwake } from '../platform/desktop'
import { desktopLid, lidShut } from '../platform/linux-lid'
import { openInVsCode, reopenInVsCode } from '../platform/vscode'
import { linuxPluggedIn, powerSystem, systemSleepSwitch, windowsLidSwitch } from '../platform/power'
import { reachable, wifiSystem } from '../platform/network'
import { NetworkWatch } from './network'
import { isMac, isWindows, osLabel } from '../platform/os'
import { systemProcs } from './procs'
import { Tmux, TMUX_CONF, tmuxInUse, type TmuxDriver } from './tmux'
import { WinTerm } from './winterm'
import { SessionWatcher } from './watch'

export function log(line: string): void {
  console.log(`${new Date().toISOString()} ${line}`)
}

export interface Health {
  ok: true
  version: string
  pid: number
  home: string
  claude: string
  tmux: string
  telegram: TelegramStatus | { ok: false; error: string }
  remote: RemoteStatus
  /** Whether this process may read Full-Disk-Access-protected files (and so ~/Documents without prompts). */
  fullDiskAccess: boolean
}

export async function runDaemon(): Promise<void> {
  ensureHome()
  const token = ensureToken()
  let config = loadConfig()
  // Before anything of it runs: two of these would both answer the bot. Right after a restart, the
  // daemon before this one can still hold the port for a moment.
  if (!(await portFree(config.port, 10_000))) await noPort(config.port)
  let configMtime = mtime(paths.config)
  const getConfig = () => config
  const putConfig = (next: Config) => {
    config = next
    saveConfig(next)
    configMtime = mtime(paths.config)
  }

  // Windows has no sh or tmux: hooks run `cq hook`, and tasks run in cq's own terminal host.
  if (!isWindows) {
    // On a full disk the copies from the last start do: staying up is what lets it say the disk is full.
    const keep = (path: string, text: string, mode?: number) => {
      try {
        writeFileAtomic(path, text, mode)
      } catch (err) {
        if (!isDiskFull(err) || !existsSync(path)) throw err
        log(`disk full: keeping the ${basename(path)} already in place`)
      }
    }
    keep(paths.hookScript, hookScript, 0o755)
    keep(paths.statusScript, statusScript, 0o755)
    keep(paths.tmuxConf, TMUX_CONF)
  } else {
    removeOldBinaries()
  }

  const claudePath = findClaude(config.claudePath)
  const tmuxPath = isWindows ? 'conpty' : tmuxInUse(findExecutable('tmux', config.tmuxPath))
  if (!claudePath || !tmuxPath) {
    const what = !claudePath ? (isWindows ? 'claude.exe' : 'claude') : 'tmux'
    log(`can't start: ${what} not found (${claudePath ? `cq install gets it, or set tmuxPath in ${paths.config}` : `set claudePath in ${paths.config}`})`)
    process.exit(1)
  }
  const store = new Store(paths.db)
  // Before anything takes its environment from here.
  if (dropRetiredToken(store)) log('the sign-in token this was started with was replaced by a later sign-in here, so it isn’t used')
  const terminals: TmuxDriver = isWindows ? new WinTerm(selfCommand(), cleanEnv()) : new Tmux(tmuxPath, TMUX_SOCKET, paths.tmuxConf, cleanEnv())

  store.pruneEvents(Date.now() - 30 * 24 * 3600_000)
  store.pruneLimitSamples(Date.now() - 8 * 86_400_000)
  // Hooks that were waiting on these lost their connection when the daemon stopped.
  store.expirePendingApprovals(Date.now())

  const notifier = new Notifier({ level: () => config.notify, aliases: () => config.aliases, now: Date.now, log })
  // Tool calls go to the apps once remote access is set up below.
  let onActivity: (a: ToolActivity) => void = () => {}
  const runner = new Runner({
    diskFull: () => disk.check({ full: true }),
    store,
    tmux: terminals,
    notify: notice => notifier.send(notice),
    config: getConfig,
    saveConfig: putConfig,
    now: Date.now,
    claudePath,
    selfCommand: selfCommand(),
    port: config.port,
    home: CQ_HOME,
    jobsDir: paths.jobs,
    scripts: { hook: paths.hookScript, status: paths.statusScript, ...(isWindows ? { program: selfCommand() } : {}) },
    writeFile: (path, text) => writeFileAtomic(path, text, 0o600),
    sessionHolders,
    git,
    killPid: pid => {
      try {
        process.kill(pid, 'SIGTERM')
      } catch {
        // already gone
      }
    },
    log,
    // Only into a window that has the chat's folder open: none is opened just for this.
    reopenInVsCode: (sessionId, folder) => void reopenInVsCode(sessionId, folder, log),
    activity: a => onActivity(a),
    // Folders an "allow" rule from an app may add: only ones the machine shares with apps.
    allowedDir: dir => isAllowed(dir, allowedRoots(config)),
    uploadsDir: paths.uploads,
    procs: systemProcs,
    models: () => offeredModels(getConfig()),
    attribution: dir => attributionIn(dir).commit,
    conversationExists: sessionId => findConversation(sessionId) !== null,
    resuming: sessionId => {
      try {
        chats.dropOldName(sessionId)
      } catch (err) {
        log(`couldn't name conversation ${sessionId}: ${err instanceof Error ? err.message : err}`)
      }
    },
    signIn: {
      get out() {
        return signIn.out
      },
      refused: job => signIn.refused(job),
      works: since => signIn.works(since),
    },
  })
  // Whether Claude Code is signed in: with nobody signed in, tasks wait instead of failing one by one.
  const signIn: SignIn = new SignIn({
    status: () => authStatus(claudePath),
    profile: () => `${claudeAccount(CLAUDE_JSON)} ${claudeProfileAt(CLAUDE_JSON)}`,
    // Only an account's own numbers: without any, there's no telling a refusal from being offline.
    answers: async () => {
      const r = await askUsage(claudePath)
      return r !== null && [r.fiveHour, r.sevenDay].some(w => w?.usedPct != null)
    },
    store,
    held: () => store.running().filter(waitsForSignIn).map(j => j.id),
    goOn: () => {
      // Signed out, Claude Code only names the families: now it knows the versions again.
      refreshModels()
      void runner.signedIn().catch(err => log(`going on after the sign-in failed: ${err instanceof Error ? err.message : err}`))
    },
    switching: () => accounts.switching,
    notify: notice => notifier.send(notice),
    now: Date.now,
    log,
  })
  // Asks Claude Code for its models again (set below, once it's watching).
  let refreshModels = () => {}

  const chats = chatSource({ store, liveSessions: () => liveSessions(), label: () => config.naming.label })
  const watcher = new SessionWatcher({
    liveSessions: () => liveSessions(),
    conversation: s => liveConversation(s),
    findConversation: sessionId => findConversation(sessionId),
    queued: sessionId => store.running().some(j => j.sessionId === sessionId) || store.pendingForSession(sessionId) !== null,
    limits: () => runner.limits(),
    store,
    notify: notice => notifier.send(notice),
    enabled: () => config.watchSessions,
    autoContinue: () => config.watchSessions && config.autoContinueChats,
    graceMs: () => config.timeouts.limitGraceSec * 1000,
    deliver: (s, text) => deliverToInbox(s, text),
    enqueue: (chat, takeover) => {
      // The same model and effort the bot would pick: your last choices, else your defaults.
      const last = store.kvGet<{ model?: string; effort?: Config['defaults']['effort'] }>('telegram.last') ?? {}
      return runner.enqueue(
        continueSpec(chat, { model: last.model ?? config.defaults.model, effort: last.effort ?? config.defaults.effort, takeover, source: 'watch' }),
      )
    },
    log,
    now: Date.now,
  })

  // Staying awake and sleeping, with the system's own tools, from the apps, the bot and text commands.
  const power = powerSystem()
  // Back online by itself when the Wi-Fi or a hotspot drops (never while someone uses the computer).
  const wifi = wifiSystem()
  const network = wifi
    ? new NetworkWatch({
        wifi,
        online: () => reachable(['https://api.telegram.org', 'https://github.com']),
        idleSeconds: () => power?.idleSeconds() ?? Promise.resolve(null),
        config: () => config.network,
        backOnline: o => void telegram?.backOnline(o).catch(err => log(`telegram: couldn't say it's back online: ${err instanceof Error ? err.message : err}`)),
        now: Date.now,
        log,
      })
    : null
  const networkTimer = network ? setInterval(() => void network.tick(), 30_000) : null
  const keepAwake = new KeepAwake({ log })
  /** Linux: put to sleep for a lid that's closed, so nothing holds it awake until then. */
  let sleepingUntil = 0
  const linuxLid = power?.kind === 'linux' && Bun.which('systemd-inhibit') ? desktopLid({ log, lock: () => keepAwake.lidLock() }) : null
  const lidSwitch = power?.kind === 'mac' ? systemSleepSwitch : power?.kind === 'wsl' ? windowsLidSwitch : linuxLid
  const lidAwake =
    power && lidSwitch
      ? new LidAwake({
          system: power,
          sleep: lidSwitch,
          store,
          now: Date.now,
          log,
          // Said where the person will see it, not only in the log: at most once a day.
          // Always reachable alone says it where it's turned on, and works with the lid open.
          graceMs: 10_000,
          needsSetup: () => {
            if (!config.keepAwakeLidClosed) return
            if (Date.now() - (store.kvGet<number>('warned.lid') ?? 0) < 24 * 3600_000) return
            store.kvSet('warned.lid', Date.now())
            notifier.send({
              type: 'setup_warning',
              message:
                power.kind === 'mac'
                  ? 'Closing the lid will put the Mac to sleep, tasks or not: awake with the lid closed isn’t set up. At the Mac, in Terminal, run: cq awake lid on (it asks for your password once).'
                  : 'Closing the lid will put the PC to sleep: Windows wouldn’t let Afterhours change what closing the lid does. In Windows’ power settings, set “When I close the lid: Do nothing”.',
            })
          },
          // logind looks at a closed lid again once our lock is gone. A desktop that handles it itself
          // doesn't: left alone, a closed laptop would stay awake until its battery is empty.
          released: () => {
            if (!linuxLid?.leftAwake(linuxPluggedIn()) || !lidShut()) return
            log('awake: the lid is closed, so it sleeps now')
            sleepingUntil = Date.now() + 30_000
            void keepAwake.release().then(async () => {
              const r = await power.sleepNow()
              if (r.ok) return
              sleepingUntil = 0
              log(`awake: it didn't sleep: ${r.error}`)
            })
          },
        })
      : null
  // A desktop's setting that couldn't be put back before.
  if (linuxLid && !lidAwake?.holds) linuxLid.setNow(false)
  const mac = power
    ? new PowerControl({
        system: power,
        store,
        runner,
        config: getConfig,
        saveConfig: putConfig,
        notify: notice => notifier.send(notice),
        now: Date.now,
        log,
        lid: lidAwake && lidSwitch ? { awake: lidAwake, sleep: lidSwitch } : undefined,
        canInhibitLid: power.kind === 'linux' && Bun.which('systemd-inhibit') !== null,
        holdingAwake: () => keepAwake.holding,
        refusedAwake: () => keepAwake.refused,
        letGo: () => keepAwake.release(),
        lidDesktop: async () => (await linuxLid?.blocked()) ?? null,
        chained: () => chains.busy,
      })
    : null

  // The account's limits as Claude Code has them now: for whoever looks at them, and to go on as
  // soon as one is reset early (a limit reset used on claude.ai).
  const usage = new Usage({
    ask: () => askUsage(claudePath),
    store,
    limits: () => runner.limits(),
    read: (r, back) => runner.readLimits(r, back),
    waiting: () => bothWait(runner.limitWait(), watcher.waiting()),
    goOn: () => {
      const chats = watcher.waiting()?.chats ?? 0
      return { jobs: runner.limitFreed(), chats }
    },
    notify: notice => notifier.send(notice),
    now: Date.now,
    log,
  })

  // Chain reactions: features found, picked and built one after another.
  const chains = new Chains({
    store,
    runner,
    git,
    config: getConfig,
    notify: notice => notifier.send(notice),
    now: Date.now,
    log,
    weekly: async () => {
      await usage.refresh(2 * 60_000)
      return runner.limits().sevenDay?.usedPct ?? null
    },
  })
  pruneUploads(paths.uploads, Date.now(), chains.filesInUse)

  const commandContext = (source: 'cli' | 'remote', cwd?: string) => ({
    runner,
    store,
    config: getConfig,
    saveConfig: putConfig,
    now: Date.now,
    cwd,
    source,
    chats,
    mac,
    chains,
    usage,
  })
  const command = (text: string, source: 'cli', cwd?: string) => runCommand(text, commandContext(source, cwd))

  const folders = new FolderMap({
    roots: () => codeRoots(config),
    store,
    now: Date.now,
    log,
  })
  folders.refreshIfStale()

  // Prompts saved under a name, queued together, each after the one before.
  const playbooks = new Playbooks({ store, runner, now: Date.now, log, isolate: () => config.isolate })

  // The daily "Today" digest: built on request, and sent once each evening by the clock below.
  const digests = new DigestSource({ store, runner, gh: () => systemGh(), label: dir => projectLabel(dir, config.aliases), now: Date.now })
  const digest = {
    build: () => digests.build(),
    merge: async (url: string) => {
      const r = await mergePr(url, systemGh(60_000))
      if (r.ok) digests.forget(url)
      log(`digest: ${r.text}`)
      return r
    },
  }
  const digestClock = new DigestClock({
    at: () => config.digest.at,
    now: Date.now,
    get: key => store.kvGet(key),
    set: (key, value) => store.kvSet(key, value),
    send: async since => notifier.send({ type: 'digest', digest: await digests.build(since) }),
    log,
  })

  // New versions: put in when someone asks for it, or by itself (autoUpdate). It restarts into them.
  const byHand = updateByHand()
  const updates = new Updates({
    current: VERSION,
    byHand,
    store,
    auto: () => config.autoUpdate,
    setAuto: on => putConfig({ ...config, autoUpdate: on }),
    busy: () => accounts.switching || !queueDone({ store, runner, chained: () => chains.busy, now: Date.now }),
    tell: outcome => notifier.send({ type: 'update', ...outcome }),
    restart: () => shutdown(75), // non-zero, so launchd starts us again
    now: Date.now,
    log,
  })

  const remote = new Remote({
    updates,
    usage,
    digest,
    playbooks,
    chains,
    signIn: () => signIn.state(),
    account: {
      current: () => accounts.current,
      status: () => authStatus(claudePath),
      start: () => accounts.start(),
      code: code => accounts.code(code),
      cancel: () => accounts.cancel(),
      signOut: () => accounts.signOut(),
    },
    store,
    runner,
    chats,
    folders,
    config: getConfig,
    saveConfig: putConfig,
    command: (text, guard, sees, here) => runCommand(text, { ...commandContext(here ? 'cli' : 'remote'), guard, sees }),
    version: VERSION,
    git,
    openInVsCode: (sessionId, folder) => openInVsCode(sessionId, folder, log),
    uploadsDir: paths.uploads,
    claudeDir: CLAUDE_DIR,
    claudeJson: CLAUDE_JSON,
    claudePath,
    logPath: paths.log,
    reportsPath: paths.appReports,
    // A stand-in for Expo's push service, for private test runs.
    push: process.env.CQ_PUSH_URL ? { url: process.env.CQ_PUSH_URL, receiptsUrl: process.env.CQ_PUSH_RECEIPTS_URL } : undefined,
    restart: () => {
      log('restarting, as an owner asked from an app')
      process.exit(75)
    },
    // Every new device, said in your Telegram chat (telegram is set below).
    onPaired: (device, role) => void telegram?.devicePaired(device, role),
    mac,
    log,
    now: Date.now,
  })
  onActivity = a => remote.activity(a)
  remote.apply()
  notifier.addSink((text, notice) => remote.notice(text, notice), { unfiltered: true })

  let telegram: TelegramBridge | null = null
  const telegramKey = () => JSON.stringify([config.telegram.enabled, config.telegram.token])
  let telegramStarted = ''
  const startTelegram = () => {
    telegram?.stop()
    telegram = null
    telegramStarted = telegramKey()
    const { enabled, token } = config.telegram
    if (!enabled || !token) return
    telegram = new TelegramBridge({
      api: new TelegramApi(token),
      updates,
      usage,
      digest,
      playbooks,
      chains,
      logPath: paths.log,
      store,
      runner,
      folders,
      chats,
      config: getConfig,
      saveConfig: putConfig,
      commandContext: () => commandContext('cli'),
      signedOut: () => signIn.out,
      account: {
        current: () => accounts.current,
        status: () => authStatus(claudePath),
        start: () => accounts.start(),
        code: code => accounts.code(code),
        cancel: () => accounts.cancel(),
        signOut: () => accounts.signOut(),
      },
      mac,
      wifi: wifi !== null,
      git,
      uploadsDir: paths.uploads,
      now: Date.now,
      log,
    })
    void telegram.start()
  }
  startTelegram()
  notifier.addSink((_text, notice) => telegram?.notify(notice))

  // A full disk loses answers quietly (Claude can't save its conversation): said while it's low.
  const disk = new DiskWatch({
    free: () => freeBytes(CQ_HOME),
    notify: message => notifier.send({ type: 'setup_warning', message }),
    word: isMac ? 'Mac' : isWindows ? 'PC' : 'computer',
    now: Date.now,
    log,
  })
  setTimeout(() => disk.check(), 30_000)
  const diskTimer = setInterval(() => disk.check(), DISK_CHECK_MS)

  // Without Full Disk Access a task can stop on a macOS prompt nobody is there to click: say so, once a day.
  setTimeout(() => {
    if (!isMac || hasFullDiskAccess() || Date.now() - (store.kvGet<number>('warned.fullDiskAccess') ?? 0) < 24 * 3600_000) return
    store.kvSet('warned.fullDiskAccess', Date.now())
    notifier.send({
      type: 'setup_warning',
      message:
        'Full Disk Access is missing, so a task can stop on a macOS prompt nobody is there to click. ' +
        `On the Mac: System Settings → Privacy & Security → Full Disk Access → add ${join(paths.bin, 'cq-launcher').replace(homedir(), '~')}, then run cq restart.`,
    })
  }, 20_000)

  // A newer release: say so on Telegram once per version (not when it goes in by itself: then it says that it
  // did), and save it for the terminal to mention.
  const stopUpdateChecks = startUpdateChecks({
    current: VERSION,
    announced: { get: () => store.kvGet<string>('update.announced'), set: v => store.kvSet('update.announced', v) },
    announce: async latest => (!updates.auto && (await telegram?.updateAvailable(latest, VERSION, byHand))) || false,
    log,
  })

  /** What `cq pair`, `cq devices`, `cq remote` and `cq audit` ask the daemon. */
  async function remoteApi(req: Request, url: URL): Promise<Response> {
    const body = req.method === 'POST' ? ((await req.json().catch(() => ({}))) as Record<string, unknown>) : {}
    if (url.pathname === '/api/remote' && req.method === 'GET') return Response.json(remote.status())
    if (url.pathname === '/api/remote/pair' && req.method === 'POST') {
      const role = body.role === 'viewer' || body.role === 'operator' ? body.role : 'owner'
      const result = remote.openOffer({ role, autoApprove: body.yes === true, ttlMs: typeof body.ttlMs === 'number' ? body.ttlMs : undefined })
      if (typeof result === 'string') return Response.json({ error: result }, { status: 409 })
      return Response.json({ ...result, status: remote.status() })
    }
    const pair = /^\/api\/remote\/pair\/([A-Za-z0-9_-]{22})$/.exec(url.pathname)
    if (pair) {
      const view = req.method === 'POST' ? remote.decide(pair[1]!, body.approve === true) : remote.offer(pair[1]!)
      return view ? Response.json(view) : Response.json({ error: 'no such pairing' }, { status: 404 })
    }
    if (url.pathname === '/api/remote/devices' && req.method === 'GET') {
      return Response.json(remote.devices({ revoked: url.searchParams.get('all') === '1' }))
    }
    if (url.pathname === '/api/remote/devices/remove' && req.method === 'POST') {
      const found = remote.findDevice(String(body.device ?? ''))
      if (typeof found === 'string') return Response.json({ error: found }, { status: 404 })
      remote.removeDevice(found.id, 'this machine')
      return Response.json({ removed: found.name })
    }
    if (url.pathname === '/api/remote/devices/rename' && req.method === 'POST') {
      const found = remote.findDevice(String(body.device ?? ''))
      const name = String(body.name ?? '').trim()
      if (typeof found === 'string') return Response.json({ error: found }, { status: 404 })
      if (!name) return Response.json({ error: 'Give the new name.' }, { status: 400 })
      remote.renameDevice(found.id, name)
      return Response.json({ renamed: found.name, to: name })
    }
    if (url.pathname === '/api/remote/audit' && req.method === 'GET') {
      return Response.json(remote.auditLog(Math.min(500, Number(url.searchParams.get('limit') ?? 50) || 50)))
    }
    return new Response('not found', { status: 404 })
  }

  const health = (): Health => ({
    ok: true,
    version: VERSION,
    pid: process.pid,
    home: CQ_HOME,
    claude: claudePath,
    tmux: tmuxPath,
    telegram: telegram ? { ...telegram.status(), pairCode: null } : { ok: false, error: 'not set up (cq telegram <token>)' },
    remote: remote.status(),
    fullDiskAccess: hasFullDiskAccess(),
  })
  // The page `cq web` opens. Its cookies are signed with the token, so an open page outlives a restart.
  const web = new Web({ secret: token, info: () => pageInfo(config, false), checks: () => checks({ health: health() }), control: remote })

  let server: ReturnType<typeof Bun.serve>
  try {
    server = Bun.serve({
      hostname: '127.0.0.1',
      port: config.port,
      idleTimeout: 30,
      async fetch(req, srv) {
        // A website can point its own name at 127.0.0.1, and would then reach this from your browser.
        if (!localHost(req.headers.get('host'))) return new Response('not here', { status: 403 })
        const url = new URL(req.url)
        if (url.pathname === '/api/health') return Response.json(health())
        if (url.pathname === '/web' || url.pathname.startsWith('/web/')) {
          // The checks ask Claude Code and the relay, which can take a while. What the page asks for can
          // take longer (a merge, a pull request), and its news go on while it's open.
          srv.timeout(req, req.method === 'POST' ? 0 : 120)
          return web.handle(req, srv.port)
        }
        if (req.headers.get('x-cq-token') !== token) return new Response('unauthorized', { status: 401 })

        if (url.pathname === '/api/web' && req.method === 'POST') return Response.json({ path: web.link() })
        if (url.pathname === '/api/telegram' && req.method === 'GET') {
          return Response.json(telegram?.status() ?? { ok: false, bot: null, paired: false, owner: null, pairCode: null, error: 'not set up' })
        }

        const hook = /^\/hook\/([A-Za-z]+)$/.exec(url.pathname)
        if (hook && req.method === 'POST') {
          srv.timeout(req, 0) // permission and question hooks wait for your reply
          const payload = (await req.json().catch(() => ({}))) as HookPayload
          const response = await runner.onHook(hook[1]!, Number(url.searchParams.get('job')), payload)
          return Response.json(response)
        }
        if (url.pathname === '/statusline' && req.method === 'POST') {
          const payload = (await req.json().catch(() => ({}))) as { rate_limits?: unknown }
          return new Response(runner.onStatusline(Number(url.searchParams.get('job')), payload))
        }
        if (url.pathname === '/api/command' && req.method === 'POST') {
          const body = (await req.json().catch(() => ({}))) as { text?: string; cwd?: string }
          const text = (body.text ?? '').trim()
          const reply = await command(text, 'cli', body.cwd)
          return Response.json({ reply: reply ?? `Unknown command "${text.split(/\s+/)[0]}". Try: cq help` })
        }
        if (url.pathname.startsWith('/api/remote')) return remoteApi(req, url)
        const launch = /^\/api\/jobs\/(\d+)\/launch$/.exec(url.pathname)
        if (launch && req.method === 'GET') {
          const spec = runner.launchSpec(Number(launch[1]))
          return spec ? Response.json(spec) : new Response('no such job', { status: 404 })
        }
        return new Response('not found', { status: 404 })
      },
    })
  } catch (err) {
    return noPort(config.port, err)
  }

  // Another Claude account signed in (claude /login): its own usage limits, so nothing waits on the old one's.
  // Only a stable id is kept, never the email.
  // Switching the Claude account from a phone: one account at a time, as at the computer.
  const accounts: AccountSwitch = new AccountSwitch({
    term: terminals,
    claudePath,
    cwd: CQ_HOME,
    status: () => authStatus(claudePath),
    logout: () => authLogout(claudePath),
    // Signed out, nothing can be working; and a paused task has no use for the account until it goes on.
    running: () => (signIn.out ? [] : store.running().filter(j => j.status === 'running').map(j => j.id)),
    paused: () => runner.paused,
    setPaused: on => runner.setPaused(on),
    signedOut: () => signIn.signedOut(),
    accountChanged: endsAt => {
      if (retireToken(store)) log('account: the token this was started with (CLAUDE_CODE_OAUTH_TOKEN) isn’t used any more: this sign-in is')
      // Asks for the models too: another account may offer others.
      signIn.signedIn(endsAt)
      runner.accountChanged()
      usage.accountChanged()
      // Noted as the account now, so the check below doesn't announce it a second time.
      const id = claudeAccount(CLAUDE_JSON)
      if (id) store.kvSet('claude.account', id)
    },
    tell: state => void telegram?.accountSwitch(state).catch(err => log(`telegram: couldn't follow the account switch: ${err instanceof Error ? err.message : err}`)),
    now: Date.now,
    log,
  })

  const checkAccount = () => {
    if (!accountSwitched({ claudeJson: CLAUDE_JSON, kv: { get: k => store.kvGet(k), set: (k, v) => store.kvSet(k, v) }, now: Date.now() })) return
    const continued = runner.accountChanged()
    usage.accountChanged()
    refreshModels()
    const waiting = store.queued().length
    notifier.send({
      type: 'setup_warning',
      message:
        'Claude Code is signed in to a different account now. The old account’s usage limit no longer holds tasks back' +
        (continued.length ? `: #${continued.join(', #')} continues now` : '') +
        (runner.paused && waiting > 0 ? `. The queue is paused, with ${waiting} waiting: tap Resume (or /resume) to start them.` : '.') +
        ' Its own chats and usage show from here on.',
    })
  }
  checkAccount()

  // When an update replaces the installed binary (brew upgrade, cq update), restart into it.
  const startedAs = selfCommand().length === 1 ? binaryStamp() : null
  let ticks = 0
  let watchTicks = 0
  // The names older versions gave chats go from the ones there are, too: once, and not while a label is wanted.
  try {
    const n = chats.dropOldNames()
    if (n > 0) log(`took “${BRAND.name}:” off the names of ${n} chat${n === 1 ? '' : 's'} an older version started`)
  } catch (err) {
    log(`couldn't rename the chats an older version started: ${err instanceof Error ? err.message : err}`)
  }

  const timer = setInterval(async () => {
    if (startedAs && ++ticks % 30 === 0 && binaryStamp() !== startedAs) {
      log('a new version was installed; restarting into it')
      shutdown(75) // non-zero, so launchd starts us again
      return
    }
    const m = mtime(paths.config)
    if (m !== configMtime) {
      configMtime = m
      try {
        config = loadConfig()
        log('reloaded config.json')
        if (telegramKey() !== telegramStarted) startTelegram()
        remote.apply()
      } catch (err) {
        log(`ignoring config.json change: ${err instanceof Error ? err.message : err}`)
      }
    }
    folders.refreshIfStale()
    // About every 30 s: did one of your other chats (VS Code, a terminal) stop on a usage limit?
    if (++watchTicks % 15 === 0) {
      watcher.check().catch(err => log(`watching other chats failed: ${err instanceof Error ? err.message : err}`))
      checkAccount()
      chats.settleNames()
      signIn.tick().catch(err => log(`sign-in: ${err instanceof Error ? err.message : err}`))
      usage.tick().catch(err => log(`usage: ${err instanceof Error ? err.message : err}`))
    }
    await runner.tick()
    // A chain's task has ended, or its time to wait is up. Not awaited: a slow git never holds up the queue.
    void chains.tick()
    remote.tick()
    void mac?.tick()
    void accounts.tick()
    // About once a minute: the evening digest, when it's time, and a new version, when it goes in by itself.
    if (watchTicks % 30 === 0) {
      digestClock.tick().catch(err => log(`digest: couldn't send: ${err instanceof Error ? err.message : err}`))
      updates.tick().catch(err => log(`update: ${err instanceof Error ? err.message : err}`))
    }
    // Not awaited: Telegram being slow must never hold up the queue.
    telegram?.tick().catch(err => log(`telegram: tidying up failed: ${err instanceof Error ? err.message : err}`))
    // Awake while tasks run, for a while you asked for with nothing running, or whenever it's plugged
    // in (always reachable, which holds the lid too). With the lid closed it takes more (awake.ts): on
    // Linux the same lock then holds off the lid switch too. Told to sleep, nothing holds it.
    const reachable = mac?.reachable() ?? false
    const wanted = (config.keepAwake && (runner.hasWork() || chains.busy)) || (mac?.awakeHeld() ?? false) || reachable
    const hold = () => {
      const may = !mac?.leaving && Date.now() >= sleepingUntil
      // On Linux the lock on the lid switch stays until the desktop has its own setting back.
      const lid = linuxLid?.holding ?? false
      keepAwake.set(may && (wanted || lid), { lid })
      return may && wanted && (config.keepAwakeLidClosed || reachable)
    }
    // Again once that's settled: the lock on the lid switch goes with it.
    void lidAwake
      ?.tick(hold())
      .then(hold)
      .catch(err => log(`awake: ${err instanceof Error ? err.message : err}`))
    if (!lidAwake) hold()
  }, 2000)

  function shutdown(code = 0): void {
    log('stopping (Claude sessions in tmux keep running and are picked up on the next start)')
    clearInterval(timer)
    if (networkTimer) clearInterval(networkTimer)
    clearInterval(diskTimer)
    stopUpdateChecks()
    // Sleep turned off for tasks goes back on; started again with work, it goes off again.
    lidAwake?.releaseNow()
    keepAwake.set(false)
    folders.stopWatching()
    telegram?.stop()
    remote.stop()
    server.stop(true)
    store.close()
    process.exit(code)
  }
  process.on('SIGTERM', () => shutdown())
  process.on('SIGINT', () => shutdown())

  // The models Claude Code offers this account: the buttons in the bot and the apps.
  const models = watchModels({
    claudePath,
    version: () => claudeVersion(claudePath, Date.now()),
    kept: { get: () => store.kvGet('claude.models'), set: found => store.kvSet('claude.models', found) },
    log,
  })
  refreshModels = () => void models.refresh()

  const where = isWindows ? 'terminal host (ConPTY)' : `tmux -L ${TMUX_SOCKET}`
  log(`${BRAND.name} ${VERSION} listening on 127.0.0.1:${config.port} · ${osLabel()} · claude ${claudePath} · ${where} · state ${CQ_HOME}`)
  updates.started()
}

/**
 * Something has the port. Another of these: exit 0, so that nothing keeps starting a duplicate.
 * Something else: it's tried again, until that's gone.
 */
async function noPort(port: number, err?: unknown): Promise<never> {
  log(`can't listen on 127.0.0.1:${port}${err ? ` (${err instanceof Error ? err.message : err})` : ': something else does'}. Is another cq daemon running?`)
  const other = await localFetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(3000) })
    .then(r => r.json() as Promise<Partial<Health> | null>)
    .catch(() => null)
  process.exit(other?.ok && other.pid ? 0 : 1)
}

/** Waits up to `ms` for nothing to be listening on the port; false if something still is. */
async function portFree(port: number, ms: number): Promise<boolean> {
  for (const end = Date.now() + ms; ; await Bun.sleep(500)) {
    try {
      Bun.serve({ hostname: '127.0.0.1', port, fetch: () => new Response() }).stop(true)
      return true
    } catch {
      if (Date.now() > end) return false
    }
  }
}

/** Windows: an update renames the running cq.exe aside (it can't be replaced); once nothing runs it, it goes. */
function removeOldBinaries(): void {
  let names: string[] = []
  try {
    names = readdirSync(paths.bin)
  } catch {
    return
  }
  for (const name of names) {
    if (!name.startsWith(`${basename(paths.binary)}.old-`)) continue
    try {
      rmSync(join(paths.bin, name), { force: true })
    } catch {
      // still in use by a process that hasn't ended yet: next time
    }
  }
}

function mtime(path: string): number {
  try {
    return statSync(path).mtimeMs
  } catch {
    return 0
  }
}

/** Identifies the installed binary's current version (following a Homebrew link). */
function binaryStamp(): string | null {
  try {
    const real = realpathSync(paths.binary)
    const st = statSync(real)
    return `${real}:${st.size}:${st.mtimeMs}`
  } catch {
    return null
  }
}
