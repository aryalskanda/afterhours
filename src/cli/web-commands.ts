// The commands on the page `cq web` opens: for every day, for setting up and for removing it, each in
// the form this system (sh or PowerShell) and this install (a release, Homebrew, a checkout) need.

import { realpathSync } from 'node:fs'
import { findClaude, findExecutable, findGitBash, paths } from '../shared/config'
import { wifiSystem } from '../platform/network'
import { isMac, isWindows, packageLine } from '../platform/os'
import { powerSystem } from '../platform/power'
import { service, type Service } from '../platform/service'
import type { Line } from './doctor'
import { cqByPath, cqCommand, installKind, updateLine } from './install'

export interface Card {
  title: string
  /** What the title and the command don't say. */
  say?: string
  /** What can't be undone. */
  warn?: string
  lines: Line[]
}

export interface Group {
  title: string
  cards: Card[]
}

/** What the commands depend on. */
export interface Env {
  /** The computer they're for. */
  name: string
  os: 'mac' | 'linux' | 'windows'
  service: Service['kind']
  /** What runs cq in a terminal here (cqCommand). */
  cq: string
  /** The same by its full path: `cq uninstall` takes cq off the PATH. */
  fullPath: string
  update: string
  /** Closing the lid can be held off here; there may be Wi-Fi to reconnect. */
  lid: boolean
  wifi: boolean
  /** What removes the tools it needs; null when they aren't here, or came some other way. */
  removeTool: string | null
  removeClaude: string | null
}

/** The system and install this is, on the computer called `name`. */
export function here(name: string): Env {
  const install = installKind()
  const power = powerSystem()
  return {
    name,
    os: isMac ? 'mac' : isWindows ? 'windows' : 'linux',
    service: service().kind,
    cq: cqCommand(),
    fullPath: cqByPath(install),
    update: updateLine(install),
    lid: power !== null && (power.kind !== 'linux' || Bun.which('systemd-inhibit') !== null),
    wifi: wifiSystem() !== null,
    removeTool: toolRemoval(),
    removeClaude: claudeRemoval(realProgram(findClaude()), isWindows),
  }
}

/** tmux, or on Windows Git: only if it's here, and a package manager this knows put it there. */
export function toolRemoval(): string | null {
  if (isWindows) return findGitBash() && packageLine('remove', 'git')
  const tmux = findExecutable('tmux')
  return tmux && tmux !== paths.tmux && (!isMac || findExecutable('brew')) ? packageLine('remove', 'tmux') : null
}

export function realProgram(path: string | null): string | null {
  try {
    return path && realpathSync(path)
  } catch {
    return path
  }
}

/** What removes Claude Code the way it was installed here (code.claude.com/docs/en/setup); null when that can't be told. */
export function claudeRemoval(program: string | null, windows: boolean): string | null {
  const p = (program ?? '').replace(/\\/g, '/')
  if (p.includes('/node_modules/@anthropic-ai/claude-code/') || (windows && /\/npm\/claude(\.\w+)?$/i.test(p))) return 'npm uninstall -g @anthropic-ai/claude-code'
  const cask = /\/Caskroom\/(claude-code(?:@latest)?)\//.exec(p)?.[1]
  if (cask) return `brew uninstall --cask ${cask}`
  if (windows) {
    if (/\/WinGet\//i.test(p)) return 'winget uninstall Anthropic.ClaudeCode'
    return /\/\.local\/bin\/claude\.exe$/i.test(p) ? 'Remove-Item -Force "$env:USERPROFILE\\.local\\bin\\claude.exe"; Remove-Item -Recurse -Force "$env:USERPROFILE\\.local\\share\\claude"' : null
  }
  return p.includes('/.local/share/claude/') ? 'rm -f ~/.local/bin/claude; rm -rf ~/.local/share/claude' : null
}

/** Every command on the page, by what it's for. */
export function groups(env: Env): Group[] {
  return [
    { title: 'Every day', cards: everyDay(env) },
    { title: 'Setting up', cards: settingUp(env) },
    { title: 'Starting over or removing it', cards: removing(env) },
  ]
}

function everyDay(env: Env): Card[] {
  const { cq } = env
  // Without a background service (a container, WSL without systemd) it runs in a terminal, and logs there.
  const inTerminal = env.service === 'none'
  return [
    { title: 'See what it’s doing', say: 'The running task, how many wait, and your usage limits.', lines: [{ run: `${cq} st` }] },
    { title: 'List the queue', lines: [{ run: `${cq} ls` }] },
    { title: 'Watch the running task', say: `Live, and read-only. ${env.os === 'windows' ? 'Ctrl-C' : 'Ctrl-b, then d,'} to leave.`, lines: [{ run: `${cq} attach` }] },
    { title: 'Pause the queue', say: 'What’s running finishes. Nothing new starts.', lines: [{ run: `${cq} pause` }, { say: 'To go on:', run: `${cq} go` }] },
    ...(inTerminal
      ? [{ title: 'Start it', say: 'There’s no background service here, so it runs in a terminal you leave open. Ctrl-C stops it.', lines: [{ run: `${cq} daemon` }] }]
      : [
          { title: 'Follow its log', say: 'Ctrl-C to stop.', lines: [{ run: `${cq} logs -f` }] },
          { title: 'Restart it', say: 'Running tasks keep going.', lines: [{ run: `${cq} restart` }] },
        ]),
    { title: 'Update it', say: inTerminal ? 'Then start it again.' : 'It restarts by itself.', lines: [{ run: env.update }] },
    { title: 'Write a file for support', say: 'Versions, checks, settings and the log. No prompts or code.', lines: [{ run: `${cq} report` }] },
  ]
}

function settingUp(env: Env): Card[] {
  const { cq } = env
  return [
    { title: 'Set it up, step by step', say: 'Claude Code, the background service, your phone. Safe to repeat.', lines: [{ run: `${cq} setup` }] },
    {
      title: 'Connect Telegram',
      lines: [
        { say: 'Send /newbot to @BotFather and paste the token it gives you:', run: `${cq} telegram`, blank: 'token' },
        { say: 'Then this shows the link that pairs your phone, or who it’s paired with:', run: `${cq} telegram` },
      ],
    },
    {
      title: 'Choose your project folders',
      lines: [
        { say: 'The ones it uses, and others it found:', run: `${cq} folders` },
        { say: 'Add one:', run: `${cq} folders add`, blank: 'folder' },
        { say: 'Stop using one:', run: `${cq} folders remove`, blank: 'folder' },
      ],
    },
    ...(env.lid
      ? [
          {
            title: 'Keep working with the lid closed',
            say: `Only while tasks run.${env.os === 'mac' ? ' It asks for your password once.' : env.os === 'linux' ? ' It can ask for your password once, to work at the login screen too.' : ''}`,
            lines: [{ run: `${cq} awake lid on` }, { say: 'Back to sleeping when it closes:', run: `${cq} awake lid off` }],
          },
        ]
      : []),
    ...(env.lid
      ? [
          {
            title: 'Always reach it from your phone',
            say: 'It stays awake whenever it’s plugged in, tasks or not.',
            lines: [{ run: `${cq} awake always on` }, { say: 'Back to sleeping as usual:', run: `${cq} awake always off` }],
          },
        ]
      : []),
    ...(env.wifi
      ? [
          {
            title: 'Reconnect the Wi-Fi when it drops',
            say: 'It does this by itself.',
            lines: [
              { say: 'Whether that’s on, and the networks it knows:', run: `${cq} network` },
              { say: 'The network to try first:', run: `${cq} network prefer`, blank: 'network' as const },
              { say: 'Leave the Wi-Fi alone:', run: `${cq} network reconnect off` },
            ],
          },
        ]
      : []),
  ]
}

function removing(env: Env): Card[] {
  const { cq } = env
  // Without a background service, stopping it is Ctrl-C where it runs ("Start it" says so).
  const stop: Card[] =
    env.service === 'none'
      ? []
      : [
          {
            title: 'Stop it',
            say: 'It no longer runs or starts by itself. Your queue and settings stay.',
            lines: [{ run: `${cq} uninstall` }, { say: 'To bring it back:', run: `${env.fullPath} install` }],
          },
        ]
  const tools: Line[] = [
    ...(env.removeTool ? [{ say: env.os === 'windows' ? 'Git for Windows:' : 'tmux:', run: env.removeTool }] : []),
    ...(env.removeClaude ? [{ say: 'Claude Code (your chats in ~/.claude stay):', run: env.removeClaude }] : []),
  ]
  // By name: seen through a tunnel, this could end up in the wrong computer's terminal.
  const clears = (more: string) => `Clears the queue, history and settings on ${env.name}${more}.`
  return [
    ...stop,
    {
      title: 'Start from scratch',
      warn: clears(', and ends its tasks'),
      say: 'It asks first and saves a copy. Then it sets itself up again, with the same Telegram bot if you like. Your projects and Claude’s chats stay.',
      lines: [{ run: `${cq} reset` }],
    },
    {
      title: 'Remove it completely',
      warn: clears(' for good, and ends its tasks'),
      say: 'It lists what goes and asks first. Your projects and Claude’s chats stay.',
      lines: [
        { run: `${cq} uninstall --all` },
        ...(env.os === 'mac' ? [{ say: 'macOS may keep cq-launcher in this list. Select it and click −:', run: 'open "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles"' }] : []),
      ],
    },
    ...(tools.length > 0 ? [{ title: 'Remove what it was installed with', say: 'Only if nothing else of yours uses it.', lines: tools }] : []),
  ]
}
