import { Database } from 'bun:sqlite'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Health } from '../daemon/main'
import { parseAuthStatus } from '../daemon/account'
import { updateNews } from '../daemon/updates'
import { isTrusted } from '../daemon/sessions'
import { ruleThere } from './awake'
import { BRAND } from '../shared/brand'
import { findHost } from '../daemon/winterm'
import { codeRoots, DEFAULT_CONFIG, findClaude, findExecutable, findGitBash, loadConfig, paths, readToken, type Config } from '../shared/config'
import { VERSION } from '../shared/self'
import { installHint, isMac, isWindows, MIN_WINDOWS_BUILD, osLabel, packageLine, windowsBuild } from '../platform/os'
import { desktopLid, polkitVersion } from '../platform/linux-lid'
import { powerSystem, systemSleepSwitch, windowsLidSwitch } from '../platform/power'
import { wifiSystem } from '../platform/network'
import { service } from '../platform/service'
import { freeBytes, gb, LOW_BYTES } from '../daemon/disk'
import { tmuxInUse } from '../daemon/tmux'
import { cqCommand, hasDevTools, installerLine, launcherPath, updateLine } from './install'
import { relayHealth } from './remote'
import { daemonHealth, daemonPort, portTaken, run, runAsync, shellQuote } from './util'

/** Something to paste in a terminal, as the page `cq web` opens shows it. */
export interface Line {
  run: string
  /** What it does, or what to do with it. */
  say?: string
  /** Something only you know, typed on the page; it goes at the end of `run`. */
  blank?: 'token' | 'folder' | 'network'
}

export interface Check {
  level: 'ok' | 'bad' | 'warn' | 'info'
  /** What was found. */
  text: string
  /** How to deal with it, in words: what the terminal adds after `text`. */
  hint?: string
  /** The same as lines to paste, for the page. */
  fix?: Line[]
  /** Another problem's fix deals with this one too, so the page doesn't make a second problem of it. */
  follows?: boolean
}

export interface ClaudeStatus {
  path: string | null
  version: string | null
  loggedIn: boolean
  authMethod: string | null
}

/** Claude Code's own installer, to paste in a terminal. */
export const CLAUDE_INSTALLER = isWindows ? 'irm https://claude.ai/install.ps1 | iex' : 'curl -fsSL https://claude.ai/install.sh | bash'

export async function claudeStatus(config: Config = loadConfig()): Promise<ClaudeStatus> {
  const path = findClaude(config.claudePath)
  if (!path) return { path: null, version: null, loggedIn: false, authMethod: null }
  const [about, auth] = await Promise.all([runAsync([path, '--version']), runAsync([path, 'auth', 'status'])])
  const version = about.out.split('\n')[0] ?? null
  const status = parseAuthStatus(auth.out)
  // No answer (an older Claude Code without `auth status`): assume signed in, the first job will tell.
  return { path, version, loggedIn: status?.loggedIn ?? true, authMethod: status?.method ?? null }
}

/** How to call a program found at `path`: by its name where that's enough, else by the path (just installed, say). */
export function called(name: string, path: string): string {
  if (Bun.which(name)) return name
  const quoted = shellQuote(path, isWindows)
  if (quoted !== path) return isWindows ? `& ${quoted}` : quoted
  return isWindows ? path : path.replace(homedir() + '/', '~/')
}

/** What opens config.json to correct it. */
function editLine(): string {
  const file = shellQuote(paths.config, isWindows)
  return isMac ? `open -t ${file}` : isWindows ? `notepad ${file}` : `nano ${file}`
}

/** `health`: what the daemon says of itself, when it's the one asking; otherwise it's asked. */
export async function checks(o: { health?: Health | null } = {}): Promise<Check[]> {
  const out: Check[] = []
  type More = Omit<Check, 'level' | 'text'>
  const ok = (text: string) => out.push({ level: 'ok', text })
  const bad = (text: string, more: More = {}) => out.push({ level: 'bad', text, ...more })
  const info = (text: string, more: More = {}) => out.push({ level: 'info', text, ...more })
  const warn = (text: string, more: More = {}) => out.push({ level: 'warn', text, ...more })
  const cq = cqCommand()

  let config = DEFAULT_CONFIG
  let readable = true
  try {
    config = loadConfig()
  } catch (err) {
    // A typo in config.json is a problem like any other. What it says is left out below, the rest is checked.
    readable = false
    bad(err instanceof Error ? err.message : String(err), {
      hint: ' (correct it, or start over with cq reset)',
      fix: [
        { say: 'Open it and correct it (a comma or a quote too many, or missing):', run: editLine() },
        { say: 'Or start over. This asks first, and saves a copy:', run: `${cq} reset` },
      ],
    })
  }

  const claude = await claudeStatus(config)
  if (!claude.path) bad('Claude Code not found', { hint: ': install it from https://claude.com/claude-code', fix: [{ say: 'Its own installer, from Anthropic:', run: CLAUDE_INSTALLER }] })
  else if (!claude.loggedIn) bad(`Claude Code ${claude.version} is not signed in`, { hint: ': run `claude auth login`', fix: [{ run: `${called('claude', claude.path)} auth login` }] })
  else ok(`Claude Code: ${claude.version}, signed in${claude.authMethod ? ` (${claude.authMethod})` : ''}`)

  // Without Claude Code, or tmux, it doesn't start: those come first.
  let ready = claude.path !== null
  if (isWindows) {
    // No tmux here: tasks run in pseudo consoles in cq's own terminal host, and Claude Code needs Git Bash.
    const build = windowsBuild()
    if (build >= MIN_WINDOWS_BUILD) ok(`${osLabel()}: runs tasks in its own terminals (ConPTY)`)
    else bad(`${osLabel()} is too old: tasks need Windows 10 version 1809 (build ${MIN_WINDOWS_BUILD}) or newer`)
    const bash = findGitBash()
    if (bash) ok(`Git Bash: ${bash}`)
    else {
      // Not every PC has winget; our own installer gets Git without it.
      const line = Bun.which('winget') ? installHint('git') : installerLine()
      bad('Git for Windows not found (Claude Code needs its bash)', { hint: `: ${line}`, fix: [{ run: line }] })
    }
    const host = await findHost()
    info(host ? `Terminal host: running (pid ${host.pid})` : 'Terminal host: starts with the first task')
  } else {
    const tmux = tmuxInUse(findExecutable('tmux', config.tmuxPath))
    if (tmux) ok(`tmux: ${run([tmux, '-V']).out}`)
    else bad('tmux not found', { hint: ' (cq install gets it)', fix: [{ say: `This gets it, and starts ${BRAND.name}:`, run: `${cq} install` }] })
    ready &&= tmux !== null
    const git = findExecutable('git')
    if (!git) {
      const line = packageLine('install', 'git')
      warn('git not found: tasks change your files directly, not on a branch of their own', { hint: ` (${installHint('git')})`, fix: line ? [{ run: line }] : undefined })
    } else if (isMac && git === '/usr/bin/git' && !hasDevTools()) {
      bad('Apple’s command line tools (git and a compiler) are missing', { hint: ' (cq install gets them)', fix: [{ say: 'This opens Apple’s installer. Click Install there, and the rest is done for you:', run: `${cq} install` }] })
    }
  }

  const svc = service()
  const health = o.health === undefined ? await daemonHealth() : o.health
  if (!health) {
    const first = ready ? 'This' : 'After the above, this'
    const start: Line =
      svc.kind === 'none'
        ? { say: `${first} runs it in a terminal you leave open (there’s no background service here):`, run: `${cq} daemon` }
        : { say: `${first} starts it in the background:`, run: `${cq} install` }
    const why: Line[] = existsSync(paths.log) ? [{ say: 'If it doesn’t stay running, its log says why:', run: `${cq} logs` }] : []
    const port = daemonPort()
    const taken = await portTaken(port)
    if (taken) {
      bad(`${BRAND.name} doesn’t answer: something runs on its port (${port})`, {
        hint: `. If it’s ${BRAND.name}, it’s busy or stuck: cq restart. If it’s another program, stop it, or change "port" in ${paths.config}, then: cq restart`,
        fix: [{ say: `If it’s ${BRAND.name} itself, busy or stuck, this starts it again:`, run: `${cq} restart` }, { say: `If it’s another program, stop it, or change "port" to another number, like ${port + 1}, and then restart:`, run: editLine() }],
      })
    } else bad(`${BRAND.name} is not running`, { hint: ' (cq install, or cq daemon to run it in this terminal)', fix: [start, ...why] })
  } else {
    ok(`${BRAND.name} ${health.version} is running (pid ${health.pid}, ${health.home})`)
    if (isMac && health.fullDiskAccess) ok('Full Disk Access: yes (Claude sessions can work in your folders unattended)')
    else if (isMac) {
      const program = existsSync(launcherPath) ? launcherPath : paths.binary
      bad('Full Disk Access: missing', {
        hint: `. Add ${program} in System Settings → Privacy & Security → Full Disk Access, then cq restart`,
        fix: [
          { say: 'Without it, a task can stop on a macOS prompt nobody is there to click. Open the list in System Settings:', run: 'open "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles"' },
          { say: 'Click +, press ⌘⇧G, paste this and switch it on:', run: program },
          { say: 'Then restart it:', run: `${cq} restart` },
        ],
      })
    }
    const r = health.remote
    const relayAnswers = r?.enabled && r.relay ? await relayHealth(r.relay) : null
    const answers = relayAnswers?.ok ? `, which answers in ${relayAnswers.ms} ms` : ''
    if (r?.enabled && r.connected) ok(`Remote access: connected to ${r.relay}${answers} · ${r.devices} device(s) paired`)
    else if (r?.enabled) bad(`Remote access: not connected to ${r.relay}${r.error ? ` (${r.error})` : ''}${relayAnswers && !relayAnswers.ok ? `; it doesn't answer (${relayAnswers.error})` : answers}`, { fix: [{ say: 'It keeps trying by itself. To see how it’s set up:', run: `${cq} remote` }] })
    const tg = health.telegram
    if ('bot' in tg && tg.ok && tg.paired) ok(`Telegram: ${tg.bot} · paired with ${tg.owner ?? 'you'}`)
    else if ('bot' in tg && tg.ok) bad(`Telegram: ${tg.bot} is running but not paired yet`, { hint: ' (cq telegram shows the link to open)', fix: [{ say: 'This shows a link to open on your phone. Tap Start there:', run: `${cq} telegram` }] })
    else if (config.telegram.enabled) {
      // Telegram's words for a token that was revoked, or mistyped.
      const refused = /unauthorized|not found/i.test(tg.error ?? '')
      bad(`Telegram: ${tg.error ?? 'not running'}`, {
        fix: [refused ? { say: 'Telegram refuses this token. Ask @BotFather for the bot’s token again (/mybots) and paste it here:', run: `${cq} telegram`, blank: 'token' } : { say: 'It keeps trying by itself. Its log says more:', run: `${cq} logs` }],
      })
    } else if (readable) info('Telegram: not set up', { hint: ' (cq telegram <token>)', fix: [{ say: 'In Telegram, send /newbot to @BotFather and paste the token it gives you:', run: `${cq} telegram`, blank: 'token' }] })
  }

  // Linux: a desktop that handles the lid itself, and whose setting can't be changed from here.
  const linux = (config.alwaysReachable || config.keepAwakeLidClosed) && powerSystem()?.kind === 'linux'
  if (linux) {
    const laptop = (await powerSystem()!.battery()) !== null
    const desktop = laptop ? await desktopLid().blocked() : null
    if (desktop) warn(`Closing the lid still sleeps it: ${desktop} decides that, and ${BRAND.name} can't change it here. In its power settings, set it to do nothing`)
    else if (laptop && config.keepAwakeLidClosed) ok('Awake with the lid closed: on')
    if (polkitVersion() && !ruleThere()) info('Staying awake works while you’re logged in, also with the screen locked', { hint: '. At the login screen too: run cq awake lid on', fix: [{ say: 'To have it at the login screen too, after a restart, say. It asks for your password once:', run: `${cq} awake ${config.keepAwakeLidClosed ? 'lid' : 'always'} on` }] })
  }
  const reach = config.alwaysReachable ? powerSystem() : null
  if (reach) {
    const lid = reach.kind === 'linux' || (await reach.battery()) === null || (await (reach.kind === 'mac' ? systemSleepSwitch : windowsLidSwitch).allowed())
    if (lid) ok(`Always reachable: on, awake whenever it's plugged in`)
    else if (reach.kind === 'mac') warn('Always reachable is on, but closing the lid still sleeps the Mac', { hint: ': run cq awake always on (asks for your password once)', fix: [{ say: 'It asks for your password once:', run: `${cq} awake always on` }] })
    else warn('Always reachable is on, but closing the lid still sleeps the PC: set "When I close the lid: Do nothing" in Windows’ power settings')
  }
  const power = config.keepAwakeLidClosed ? powerSystem() : null
  if (power?.kind === 'mac' || power?.kind === 'wsl') {
    const allowed = await (power.kind === 'mac' ? systemSleepSwitch : windowsLidSwitch).allowed()
    if (allowed) ok('Awake with the lid closed: on, and set up')
    else if (power.kind === 'mac') bad('Awake with the lid closed is on but not set up, so closing the lid sleeps the Mac', { hint: ': run cq awake lid on (asks for your password once)', fix: [{ say: 'It asks for your password once:', run: `${cq} awake lid on` }] })
    else bad('Awake with the lid closed is on but Windows wouldn’t let Afterhours change it: set "When I close the lid: Do nothing" in Windows’ power settings')
  }

  const news = updateNews(VERSION)
  if (news) warn(news, { hint: `. Run: ${updateLine()}`, fix: [{ run: updateLine() }] })

  const wifi = wifiSystem()
  if (readable && wifi && (await wifi.device())) info(`Wi-Fi: ${config.network.reconnect ? 'reconnected by itself when it drops' : 'left alone when it drops (cq network reconnect on)'}`)
  const free = freeBytes(paths.home)
  if (free !== null && free < LOW_BYTES) bad(`Disk: only ${gb(free)} free. When it's full, Claude can't save its conversations and answers go missing: free some space`)
  else if (free !== null) ok(`Disk: ${gb(free)} free`)

  if (!svc.installed()) {
    if (svc.kind === 'none') info(`Not started by itself: there's no service manager here`, { hint: ', so run cq daemon (cq install says how)' })
    // While nothing runs, "is not running" above has the same fix. If something does, that's `cq daemon` in a terminal.
    else info('Not set to start by itself', { hint: ': run cq install', ...(health ? { fix: [{ say: 'First press Ctrl-C where cq daemon runs. Then:', run: `${cq} install` }] } : {}) })
  } else if (svc.kind === 'launchd') ok('Starts at login')
  else if (svc.kind === 'windows') ok(`Starts when you sign in to Windows (${svc.name}, in Settings → Apps → Startup)`)
  else if (svc.lingers?.()) ok(`Runs in the background (${svc.name}): starts at boot, keeps running after you log out`)
  else info(`Runs in the background (${svc.name}) while you're logged in`, { hint: '. To keep it running after you log out: sudo loginctl enable-linger $USER', fix: [{ say: 'To keep it running after you log out:', run: 'sudo loginctl enable-linger $USER' }] })
  if (!readToken()) bad(`no token at ${paths.token}`, { hint: ' (the daemon creates it)', ...(health ? { fix: [{ say: 'It makes a new one when it starts:', run: `${cq} restart` }] } : { follows: true }) })

  if (!readable) return out
  info(`Project folders: ${codeRoots(config).map(r => r.replace(homedir(), '~')).join(', ')}`)
  for (const [name, dir] of Object.entries(config.aliases)) {
    const trusted = config.trustedDirs.includes(dir) || isTrusted(dir)
    info(`project ${name} → ${dir}${existsSync(dir) ? '' : ' (missing!)'}${trusted ? '' : ' (Claude will ask to trust it on first run)'}`)
  }
  const d = config.defaults
  info(
    `New tasks: ${d.review ? 'review' : d.plan ? 'plan' : 'no plan'} → ${d.execMode} · ${d.model}/${d.effort} · ` +
      `${config.isolate ? 'own branch' : 'in your checkout'} · notifications ${config.notify}`,
  )
  return out
}

const SYMBOL = { ok: '✔', bad: '✖', warn: '▲', info: '•' }

export function formatChecks(list: Check[]): string {
  return list.map(c => `${SYMBOL[c.level]} ${c.text}${c.hint ?? ''}`).join('\n')
}

export async function doctor(): Promise<void> {
  console.log(formatChecks(await checks()))
}

/** Hides bot tokens and your home path. */
export function redact(text: string): string {
  const home = homedir()
  // On Windows the home path also shows up JSON-escaped (C:\\Users\\me) and with forward slashes.
  const forms = [...new Set([home.replace(/\\/g, '\\\\'), home, home.replace(/\\/g, '/')])]
  return forms.reduce((t, form) => t.split(form).join('~'), text.replace(/\d{6,}:[A-Za-z0-9_-]{25,}/g, '<telegram-token>'))
}

/**
 * A log line without what quotes your prompts or Claude's replies: notices keep only their type,
 * and older "launched" lines lose the session name.
 */
export function redactLogLine(line: string): string {
  return line
    .replace(/(notice \w+):.*$/, '$1: <text left out>')
    .replace(/(--name ).*?(?= --)/, '$1<left out>')
    .replace(/(paired with) .*$/, '$1 <you>')
}

/** A text file for support: versions, checks, settings and recent activity, but no prompts or code. */
export async function report(): Promise<void> {
  const config = loadConfig()
  const sections: string[] = []
  sections.push(`${BRAND.name} ${VERSION} report · ${new Date().toISOString()}`)
  sections.push(`${osLabel()} · ${process.arch}`)
  sections.push(`== Checks ==\n${formatChecks(await checks())}`)

  const safeConfig = {
    ...config,
    telegram: { ...config.telegram, token: config.telegram.token ? '<set>' : null, ownerId: config.telegram.ownerId ? '<set>' : null, ownerName: null },
  }
  sections.push(`== Settings ==\n${JSON.stringify(safeConfig, null, 2)}`)

  if (existsSync(paths.db)) {
    const db = new Database(paths.db, { readonly: true })
    try {
      const jobs = db
        .query(
          `SELECT id, status, phase, plan, review, exec_mode, model, effort, isolate, launches, source,
                  substr(hold_reason, 1, 80) AS hold_reason, substr(error, 1, 80) AS error,
                  datetime(created_at / 1000, 'unixepoch') AS created, datetime(finished_at / 1000, 'unixepoch') AS finished
           FROM jobs ORDER BY id DESC LIMIT 20`,
        )
        .all()
      sections.push(`== Recent jobs (prompts left out) ==\n${jobs.map(j => JSON.stringify(j)).join('\n')}`)
      const events = db
        .query(`SELECT job_id, datetime(ts / 1000, 'unixepoch') AS at, type, data FROM events ORDER BY id DESC LIMIT 80`)
        .all()
      sections.push(`== Recent events ==\n${events.map(e => JSON.stringify(e)).join('\n')}`)
    } finally {
      db.close()
    }
  }
  if (existsSync(paths.log)) {
    const lines = readFileSync(paths.log, 'utf8').split('\n').slice(-300).map(redactLogLine)
    sections.push(`== Log (last 300 lines) ==\n${lines.join('\n')}`)
  }

  const desktop = join(homedir(), 'Desktop')
  const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '')
  const file = join(existsSync(desktop) ? desktop : paths.home, `${BRAND.slug}-report-${stamp}.txt`)
  writeFileSync(file, redact(sections.join('\n\n')) + '\n')
  console.log(`Wrote ${file}\nIt has no prompts or code (bot tokens and your home path are hidden), but skim it before sharing.`)
}
