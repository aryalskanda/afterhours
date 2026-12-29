// Shows a conversation in VS Code, in the window of the folder it belongs to. A vscode:// link can't
// name a folder: VS Code gives it to the window used last, and Claude there only finds the chats of
// its own folder. So the folder's window comes first, then the link.

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { samePath } from '../shared/paths'
import { borrowDisplay, hasDisplay, isMac, isWindows } from './os'

/** How long a new window gets until Claude's extension runs in it. */
const READY_MS = 15_000

export interface Desktop {
  /** Whether there's a screen to open it on. */
  display: () => boolean
  /** The folders open in VS Code windows where Claude's extension runs, a list per window. */
  windows: () => string[][]
  /** Brings the folder's window to the front, or opens one; done once VS Code has been told. */
  openFolder: (folder: string) => Promise<boolean>
  /** Opens a link; `quiet`: without bringing VS Code to the front, where the system can. */
  openLink: (url: string, quiet: boolean) => boolean
  sleep: (ms: number) => Promise<unknown>
  now: () => number
}

const link = (sessionId: string) => `vscode://anthropic.claude-code/open?session=${encodeURIComponent(sessionId)}`
const has = (windows: string[][], folder: string) => windows.some(w => w.some(f => samePath(f, folder)))

async function openIn(folder: string, sessionId: string, d: Desktop): Promise<boolean> {
  if (!(await d.openFolder(folder))) return false
  const until = d.now() + READY_MS
  while (!has(d.windows(), folder) && d.now() < until) await d.sleep(300)
  // The window can be there while VS Code is still bringing it to the front.
  await d.sleep(700)
  return d.openLink(link(sessionId), false)
}

/** Opens a conversation of `folder` in VS Code on this machine's screen, starting VS Code if it isn't running. False without a screen. */
export function openInVsCode(sessionId: string, folder: string, log: (line: string) => void, d: Desktop = desktop): boolean {
  if (!d.display()) return false
  void openIn(folder, sessionId, d)
    .catch(() => false)
    .then(ok => log(ok ? `opened chat ${sessionId} in VS Code, in ${folder}, as an app asked` : `couldn't open ${folder} in VS Code for chat ${sessionId}`))
  return true
}

/**
 * After a task: shows what it did with a conversation, in the VS Code window that has its folder
 * open. Without such a window it does nothing: nobody asked for one, and in any other window the
 * link only makes an empty chat.
 */
export async function reopenInVsCode(sessionId: string, folder: string, log: (line: string) => void, d: Desktop = desktop): Promise<void> {
  if (!d.display()) return
  const windows = d.windows()
  if (!has(windows, folder)) return
  // The only window gets the link in any case, so VS Code can stay in the background.
  const ok = windows.length === 1 ? d.openLink(link(sessionId), true) : await openIn(folder, sessionId, d).catch(() => false)
  if (ok) log(`opened chat ${sessionId} in VS Code again, in ${folder}`)
}

// --- this computer ------------------------------------------------------------------------------

/** Each window's extension says in a lock file which folders it has open. */
export function vsCodeWindows(claudeDir = process.env.CQ_CLAUDE_DIR ?? join(homedir(), '.claude')): string[][] {
  const dir = join(claudeDir, 'ide')
  let files: string[]
  try {
    files = readdirSync(dir).filter(f => f.endsWith('.lock'))
  } catch {
    return []
  }
  const windows: string[][] = []
  for (const file of files) {
    try {
      const w = JSON.parse(readFileSync(join(dir, file), 'utf8')) as { pid?: number; ideName?: string; workspaceFolders?: string[] }
      if (w.ideName !== 'Visual Studio Code' || !w.pid || !Array.isArray(w.workspaceFolders)) continue
      process.kill(w.pid, 0) // throws when it's gone: a lock file left behind
      windows.push(w.workspaceFolders)
    } catch {
      // Gone, or being written.
    }
  }
  return windows
}

/** What opens a folder in VS Code. The app's own first: another editor can have taken the name `code`. */
function folderOpener(): string[] | null {
  if (isMac) {
    const inApp = ['/Applications', join(homedir(), 'Applications')].map(d => join(d, 'Visual Studio Code.app/Contents/Resources/app/bin/code')).find(p => existsSync(p))
    return inApp ? [inApp] : ['open', '-a', 'Visual Studio Code']
  }
  const code = Bun.which('code')
  if (!code) return null
  // On Windows `code` is a batch file, which reads some characters of a path as its own.
  const exe = isWindows ? join(dirname(code), '..', 'Code.exe') : code
  return [existsSync(exe) ? exe : code]
}

const desktop: Desktop = {
  display: () => {
    borrowDisplay()
    return hasDisplay()
  },
  windows: () => vsCodeWindows(),
  openFolder: async folder => {
    const opener = folderOpener()
    if (!opener) return false
    // The environment as it is now: Bun starts programs with the one it started with, without the display.
    const proc = Bun.spawn([...opener, folder], { env: process.env, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' })
    // It answers once VS Code has taken it over; where it stays with the window instead, that's enough.
    const code = await Promise.race([proc.exited, Bun.sleep(10_000).then(() => 0)])
    return code === 0
  },
  openLink: (url, quiet) => {
    // Windows hands a link to the app registered for it (VS Code registers vscode://).
    const opener = isMac ? (quiet ? ['open', '-g', url] : ['open', url]) : isWindows ? ['rundll32.exe', 'url.dll,FileProtocolHandler', url] : Bun.which('xdg-open') ? ['xdg-open', url] : null
    if (!opener) return false
    Bun.spawn(opener, { env: process.env, stdout: 'ignore', stderr: 'ignore' })
    return true
  },
  sleep: ms => Bun.sleep(ms),
  now: Date.now,
}
