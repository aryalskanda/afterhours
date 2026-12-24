// The Telegram bot token without copy-paste trouble: after you copy it in Telegram, setup reads it
// from the clipboard, and opens BotFather for you. Both are conveniences: typing still works.

import { spawn } from 'node:child_process'
import { hasDisplay, isMac, isWindows, isWsl } from '../platform/os'

/** A bot token (123456789:AAH4…) found anywhere in `text`, or null. */
export function findToken(text: string): string | null {
  return /\b\d{6,}:[A-Za-z0-9_-]{30,}\b/.exec(text)?.[0] ?? null
}

/** "123456789:AAH4…xyz" → "123456789:AAH4…xyz" with the middle hidden. */
export function maskToken(token: string): string {
  const [id, secret = ''] = token.split(':')
  return `${id}:${secret.slice(0, 4)}…${secret.slice(-3)}`
}

function out(argv: string[]): string {
  try {
    const r = Bun.spawnSync(argv, { stdout: 'pipe', stderr: 'ignore', stdin: 'ignore' })
    return r.exitCode === 0 ? r.stdout.toString() : ''
  } catch {
    return ''
  }
}

/** What's on the clipboard, as text ('' when it can't be read here). */
export function readClipboard(): string {
  if (isMac) return out(['pbpaste'])
  if (isWindows || isWsl()) return out([Bun.which('powershell.exe') ?? 'powershell.exe', '-NoProfile', '-Command', 'Get-Clipboard'])
  if (Bun.which('wl-paste')) return out(['wl-paste', '--no-newline'])
  if (Bun.which('xclip')) return out(['xclip', '-selection', 'clipboard', '-o'])
  if (Bun.which('xsel')) return out(['xsel', '--clipboard', '--output'])
  return ''
}

/** Puts `text` on a Mac's clipboard, ready to paste into System Settings; false when it couldn't. */
export function copyText(text: string): boolean {
  try {
    // pbcopy goes by the terminal's language settings, and a home folder's name can have an accent in it.
    return Bun.spawnSync(['pbcopy'], { stdin: Buffer.from(text), stdout: 'ignore', stderr: 'ignore', env: { ...process.env, LC_ALL: 'en_US.UTF-8' } }).exitCode === 0
  } catch {
    return false
  }
}

/** Whether a link opened here shows up in front of you: not over SSH, nor without a desktop. */
export function canOpenLinks(): boolean {
  return !(process.env.SSH_CONNECTION || process.env.SSH_TTY) && (hasDisplay() || isWsl())
}

/** What opens a link in the person's browser here; null when nothing can. */
export function linkCommand(url: string): string[] | null {
  if (isMac) return ['open', url]
  if (isWindows) return ['cmd.exe', '/c', 'start', '', url]
  if (isWsl()) return [Bun.which('powershell.exe') ?? 'powershell.exe', '-NoProfile', '-Command', `Start-Process '${url}'`]
  return Bun.which('xdg-open') ? ['xdg-open', url] : null
}

/** Opens a link in the person's browser (Telegram, for t.me links); false when nothing here can. */
export async function openLink(url: string): Promise<boolean> {
  const argv = canOpenLinks() ? linkCommand(url) : null
  if (!argv) return false
  // On its own: a browser that wasn't running yet can start inside xdg-open, and Ctrl-C here isn't meant for it.
  const child = spawn(argv[0]!, argv.slice(1), { stdio: 'ignore', windowsHide: true, detached: !isWindows && !isMac })
  child.unref()
  const failed = new Promise<boolean>(resolve => {
    child.on('error', () => resolve(true))
    child.on('exit', code => resolve(code !== 0))
  })
  // Still going after a moment: that's a browser.
  return !(await Promise.race([failed, Bun.sleep(3000).then(() => false)]))
}
