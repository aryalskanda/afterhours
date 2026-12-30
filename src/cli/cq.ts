#!/usr/bin/env bun
import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { HELP } from '../daemon/commands'
import { runDaemon } from '../daemon/main'
import { namingCommand } from '../daemon/naming'
import { updateNotice } from '../daemon/updates'
import { findHost, runTermHost } from '../daemon/winterm'
import { BRAND } from '../shared/brand'
import { CQ_HOME, expandHome, findExecutable, loadConfig, paths, readToken, saveConfig, TMUX_SESSION, TMUX_SOCKET } from '../shared/config'
import { localFetch } from '../shared/local'
import { VERSION } from '../shared/self'
import type { LaunchSpec } from '../shared/types'
import { doctor, report } from './doctor'
import { install, nextSteps, uninstall, update, updateLine } from './install'
import { awakeCommand } from './awake'
import { foldersCommand } from './folders'
import { networkCommand } from './network'
import { reset, uninstallAll } from './remove'
import { auditCommand, devicesCommand, pairCommand, remoteCommand } from './remote'
import { chooseFolder, setup, telegramStep } from './setup'
import { isWindows } from '../platform/os'
import { runService } from '../platform/service'
import { tmuxInUse } from '../daemon/tmux'
import { telegramCommand } from './telegram'
import { web } from './web'
import { ask, daemonUrl, restartAgent } from './util'

const CLI_HELP = `${BRAND.name} ${VERSION}: queue Claude Code tasks from your phone; they run on this computer while you're away.

Getting started:
  cq setup             sign in to Claude, make your Telegram bot and tap Start; it does the rest (--custom asks about folders and defaults)
  cq web               ${BRAND.name} in your browser: send tasks, answer Claude, change settings, and every handy command to copy

Setup and service:
  cq telegram <token>  connect your Telegram bot (from @BotFather) and pair your account
  cq telegram off      stop using Telegram
  cq folders           the project folders the bot searches; cq folders add|remove <path>
  cq stack on|off      whether queued tasks in one project build on each other's branches (on: no merge conflicts)
  cq label <text>|off  put a label in front of new tasks' chats, commits and branches (off: nothing in them says ${BRAND.name})
  cq branches <form>   how branches are named, like 'feature/{words}', with {user} and {ticket} too; off: after the task
  cq awake             whether this computer stays awake while tasks run (cq awake on|off); cq awake lid on: with the lid closed too
  cq awake always on   stay awake whenever it's plugged in, tasks or not, so your phone can always reach it
  cq network           whether the Wi-Fi is reconnected when it drops (cq network reconnect on|off; cq network prefer "<network>")
  cq install           (re)install and run it in the background (a LaunchAgent on macOS, a systemd user service on Linux, a startup app on Windows)
  cq restart           restart it (on macOS, after granting Full Disk Access)
  cq update            update to the latest release
  cq reset             start over: ends the tasks, clears the queue, history and settings (after saving a copy) and runs cq setup again
  cq uninstall         stop it and stop it starting by itself (keeps ${CQ_HOME.replace(homedir(), '~')})
  cq uninstall --all   remove all of it from this computer: it lists what goes and asks first
  cq doctor            check that everything is in place
  cq report            write a support file (no prompts or code)
  cq attach            watch the running job live (read-only; detach with ${isWindows ? 'Ctrl-C' : 'Ctrl-b d'})
  cq logs [-f]         the background service's log
  cq daemon            run it in this terminal instead of in the background

Queue commands (jobs default to the current folder):
${HELP.split('\n').slice(1).map(l => '  ' + l).join('\n')}

${BRAND.name} runs Claude Code with your own sign-in and plan. It is not made by or affiliated with Anthropic.`

async function remote(text: string): Promise<void> {
  const token = readToken()
  try {
    if (!token) throw new Error('no token yet')
    const res = await localFetch(daemonUrl('/api/command'), {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-cq-token': token },
      body: JSON.stringify({ text, cwd: process.cwd() }),
    })
    if (!res.ok) throw new Error(`${res.status} ${await res.text()}`)
    console.log(((await res.json()) as { reply: string }).reply)
  } catch (err) {
    console.error(`${BRAND.name} isn't reachable (${err instanceof Error ? err.message : err}).`)
    console.error('Set it up with `cq setup`, or run it in this terminal with `cq daemon`.')
    process.exit(1)
  }
}

/** Runs inside the job's tmux window: fetches the exact claude command from the daemon and runs it. */
async function launch(id: number): Promise<void> {
  const token = readToken() ?? ''
  let spec: LaunchSpec | null = null
  for (let i = 0; i < 20 && !spec; i++) {
    try {
      const res = await localFetch(daemonUrl(`/api/jobs/${id}/launch`), { headers: { 'x-cq-token': token } })
      if (res.ok) spec = (await res.json()) as LaunchSpec
    } catch {
      // daemon busy or restarting
    }
    if (!spec) await Bun.sleep(500)
  }
  if (!spec) {
    console.error(`couldn't get job #${id} from ${BRAND.name}.`)
    process.exit(70)
  }
  process.on('SIGINT', () => {}) // Claude handles its own Ctrl-C
  const child = Bun.spawn(spec.argv, { cwd: spec.cwd, stdio: ['inherit', 'inherit', 'inherit'] })
  for (const signal of ['SIGHUP', 'SIGTERM'] as const) process.on(signal, () => child.kill(signal))
  process.exit(await child.exited)
}

/**
 * What bin/cq-hook.sh and bin/cq-statusline.sh do, for Windows, which has neither sh nor (always)
 * curl: passes Claude Code's JSON on stdin to the daemon and prints its answer. Never fails: if
 * the daemon is unreachable, Claude Code carries on as if there were no hook.
 */
async function relay(path: string, o: { maxSec: number; fallback?: string }): Promise<void> {
  const job = process.env.CQ_JOB_ID
  if (!job) return
  const token = readToken()
  let out = ''
  try {
    if (!token) throw new Error('no token')
    const res = await localFetch(`http://127.0.0.1:${process.env.CQ_PORT || 7787}${path}?job=${encodeURIComponent(job)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-cq-token': token },
      body: await Bun.stdin.text(),
      signal: AbortSignal.timeout(o.maxSec * 1000),
    })
    out = await res.text()
  } catch {
    // unreachable: say nothing
  }
  process.stdout.write(out || (o.fallback ?? '').replace('#', `#${job}`))
}

/** Windows: the running task's screen, streamed from the terminal host. */
async function attachWindows(): Promise<void> {
  const host = await findHost()
  if (!host) {
    console.error('Nothing to watch right now (no job is running).')
    process.exit(0)
  }
  const ws = new WebSocket(`${host.url.replace('http', 'ws')}/attach?token=${encodeURIComponent(readToken() ?? '')}`)
  ws.binaryType = 'arraybuffer'
  let opened = false
  ws.onopen = () => {
    opened = true
    process.stdout.write('\x1b[2J\x1b[H')
  }
  ws.onmessage = e => process.stdout.write(typeof e.data === 'string' ? e.data : new Uint8Array(e.data as ArrayBuffer))
  ws.onclose = () => {
    process.stdout.write('\x1b[0m\n')
    if (!opened) console.error('Nothing to watch right now (no job is running).')
    process.exit(0)
  }
  process.on('SIGINT', () => ws.close())
  await new Promise(() => {})
}

function attach(): Promise<void> | void {
  if (isWindows) return attachWindows()
  const tmux = tmuxInUse(findExecutable('tmux', loadConfig().tmuxPath))
  if (!tmux) {
    console.error('tmux not found. This gets it: cq install')
    process.exit(1)
  }
  const env = { ...process.env }
  delete env.TMUX // allow attaching from inside your own tmux
  const r = Bun.spawnSync([tmux, '-L', TMUX_SOCKET, 'attach', '-r', '-t', `=${TMUX_SESSION}`], {
    env,
    stdio: ['inherit', 'inherit', 'inherit'],
  })
  if (r.exitCode !== 0) console.error('Nothing to watch right now (no job is running).')
  process.exit(0)
}

function logs(follow: boolean): Promise<void> | void {
  if (!existsSync(paths.log)) {
    console.error(`No log at ${paths.log} yet (the background service writes it; \`cq daemon\` logs to the terminal).`)
    process.exit(1)
  }
  if (isWindows) return tailWindows(paths.log, 60, follow)
  Bun.spawnSync(['tail', ...(follow ? ['-f'] : []), '-n', '60', paths.log], { stdio: ['inherit', 'inherit', 'inherit'] })
}

/** `tail -n <lines> [-f]`, which Windows doesn't have. */
async function tailWindows(path: string, lines: number, follow: boolean): Promise<void> {
  const read = (from: number, to: number): string => {
    const fd = openSync(path, 'r')
    try {
      const buf = Buffer.alloc(to - from)
      readSync(fd, buf, 0, buf.length, from)
      return buf.toString('utf8')
    } finally {
      closeSync(fd)
    }
  }
  let size = statSync(path).size
  // The last 256 KB hold far more than 60 lines of this log.
  const text = read(Math.max(0, size - 256 * 1024), size)
  process.stdout.write(text.split('\n').slice(-lines - 1).join('\n'))
  while (follow) {
    await Bun.sleep(500)
    const now = statSync(path).size
    if (now < size) size = 0 // the log was started over
    if (now > size) process.stdout.write(read(size, now))
    size = now
  }
}

/** Just `cq`, at a terminal: the few things people do after setup, by number, so no command has to be remembered. */
async function menu(): Promise<void> {
  console.log(`${BRAND.name} ${VERSION}\n`)
  const news = updateNotice(updateLine(), VERSION)
  // Yellow, where the terminal does colors.
  if (news) console.log(`${process.stdout.isTTY && !process.env.NO_COLOR ? `\x1b[33m${news}\x1b[0m` : news}\n`)
  const items: [string, () => Promise<void> | void][] = [
    ['Open it in your browser: tasks, settings and everyday commands', () => web()],
    ['Check that everything works', () => doctor()],
    [
      'Choose the folder Claude works in',
      () => {
        const config = loadConfig()
        config.folders.roots = [chooseFolder(config.folders.roots.map(expandHome)[0])]
        saveConfig(config)
        console.log('Saved. It picks it up within a few seconds.')
      },
    ],
    ['Keep working with the lid closed', async () => void (await awakeCommand(['lid', 'on']))],
    ['Connect my Telegram bot again', async () => void (await telegramStep())],
    ['Update to the newest version', () => update()],
    ['Restart it', () => console.log(restartAgent() ? `Restarted ${BRAND.name}.` : `Couldn't restart: ${BRAND.name} isn't installed. Run cq setup.`)],
    ['Show what it has been doing', () => logs(false)],
    ['Start over with a clean setup', () => reset()],
    ['Remove it from this computer', () => uninstallAll()],
    ['Every command (for the curious)', () => console.log(CLI_HELP)],
  ]
  items.forEach(([label], i) => console.log(`  ${i + 1}) ${label}`))
  const pick = Number(ask('\nWhich one? (Enter to leave)'))
  const chosen = items[pick - 1]
  if (chosen) await chosen[1]()
}

// Dispatch last, so every declaration above is initialized before a command runs.
async function main(): Promise<void> {
  if (process.argv.length <= 2 && process.stdin.isTTY && process.stdout.isTTY) return menu()
  const [cmd = 'help', ...rest] = process.argv.slice(2)
  switch (cmd) {
    case 'daemon':
      return runDaemon()
    case 'launch':
      return launch(Number(rest[0]))
    // Run by Claude Code and by the service, not by people: the Windows stand-ins for the hook
    // scripts, tmux's server, and launchd/systemd keeping the daemon running.
    case 'hook':
      return relay(`/hook/${rest[0] ?? ''}`, { maxSec: Number(process.env.CQ_HOOK_MAX_TIME || 4000) })
    case 'statusline':
      return relay('/statusline', { maxSec: 2, fallback: `${BRAND.slug} #` })
    case 'term-host':
      return runTermHost()
    case 'service':
      return runService()
    case 'setup':
      return setup({ custom: rest.includes('--custom') })
    case 'install': {
      const result = await install()
      if (result) console.log(nextSteps(result))
      if (result && !result.started) process.exitCode = 1
      return
    }
    case 'uninstall':
      return rest.includes('--all') ? uninstallAll() : uninstall()
    case 'reset':
      return reset()
    case 'restart':
      console.log(restartAgent() ? `Restarted ${BRAND.name}.` : `Couldn't restart: ${BRAND.name} isn't installed. Run cq setup.`)
      return
    case 'update':
      return update()
    case 'telegram':
      if (!(await telegramCommand(rest))) process.exitCode = 1
      return
    case 'pair':
      if (!(await pairCommand(rest))) process.exitCode = 1
      return
    case 'devices':
      if (!(await devicesCommand(rest))) process.exitCode = 1
      return
    case 'remote':
      if (!(await remoteCommand(rest))) process.exitCode = 1
      return
    case 'audit':
      if (!(await auditCommand(rest))) process.exitCode = 1
      return
    case 'folders':
      if (!foldersCommand(rest)) process.exitCode = 1
      return
    case 'awake':
      if (!(await awakeCommand(rest))) process.exitCode = 1
      return
    case 'network':
      if (!(await networkCommand(rest))) process.exitCode = 1
      return
    case 'label':
    case 'branches': {
      const config = loadConfig()
      const r = namingCommand(cmd, rest.join(' '), config.naming)
      if (r.naming) saveConfig({ ...config, naming: r.naming })
      if (!r.ok) process.exitCode = 1
      console.log(r.text)
      return
    }
    case 'stack': {
      const config = loadConfig()
      if (rest[0] === 'on' || rest[0] === 'off') saveConfig({ ...config, stack: rest[0] === 'on' })
      const on = rest[0] ? rest[0] === 'on' : config.stack
      console.log(
        on
          ? 'Tasks on their own branch build on the last unmerged task’s branch in the same project, so their work stacks instead of conflicting. Merge the newest to merge them all.'
          : 'Each task on its own branch starts from your checkout (cq stack on to build on the last one).',
      )
      return
    }
    case 'web':
      return web()
    case 'doctor':
      return doctor()
    case 'report':
      return report()
    case 'attach':
      return attach()
    case 'logs':
      return logs(rest.includes('-f'))
    case 'help':
    case '--help':
    case '-h':
      console.log(CLI_HELP)
      return
    case 'version':
    case '--version':
    case '-v':
      console.log(VERSION)
      return
    default:
      return remote([cmd, ...rest].join(' '))
  }
}

await main()
