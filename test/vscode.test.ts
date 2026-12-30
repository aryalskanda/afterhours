// A conversation opens in the VS Code window of its own folder. VS Code is a stand-in.

import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { borrowDisplay } from '../src/platform/os'
import { linkOpener, linuxCode, openInVsCode, reopenInVsCode, vsCodeWindows, type Desktop } from '../src/platform/vscode'

const LINK = 'vscode://anthropic.claude-code/open?session=abc-1'
const FOLDER = '/work/my app'

/** VS Code with these windows; a folder it's told to open is there `ready` looks later (never: null). */
function vsCode(windows: string[][], o: { display?: boolean; ready?: number | null; opens?: Awaited<ReturnType<Desktop['openFolder']>> } = {}) {
  const { display = true, ready = 2, opens = 'opened' } = o
  const did: string[] = []
  const logs: string[] = []
  let now = 0
  let coming: { folder: string; at: number } | null = null
  const d: Desktop = {
    display: () => display,
    windows: () => (coming && now >= coming.at ? [...windows, [coming.folder]] : windows),
    openFolder: async folder => {
      did.push(`folder ${folder}`)
      if (ready !== null) coming = { folder, at: now + ready * 300 }
      return opens
    },
    openLink: (url, quiet) => {
      did.push(`${quiet ? 'quiet ' : ''}link ${url}`)
      return true
    },
    sleep: async ms => void (now += ms),
    now: () => now,
  }
  return { d, did, logs, log: (line: string) => void logs.push(line), time: () => now }
}
const settle = () => Bun.sleep(5)

describe('asked for from an app', () => {
  test('the folder’s window first, and the link once Claude runs in it', async () => {
    const v = vsCode([['/work/other']], { ready: 5 })
    expect(await openInVsCode('abc-1', FOLDER, v.log, v.d)).toBe('opened')
    await settle()
    expect(v.did).toEqual([`folder ${FOLDER}`, `link ${LINK}`])
    expect(v.time()).toBeGreaterThanOrEqual(1500)
    expect(v.logs).toEqual([`opened chat abc-1 in VS Code, in ${FOLDER}, as an app asked`])
  })

  test('a window that has the folder open is used, without the wait for a new one', async () => {
    const v = vsCode([['/work/other'], [FOLDER]], { ready: null })
    openInVsCode('abc-1', FOLDER, v.log, v.d)
    await settle()
    expect(v.did).toEqual([`folder ${FOLDER}`, `link ${LINK}`])
    expect(v.time()).toBeLessThan(1500)
  })

  test('a window that never says it’s ready still gets the link, after 15 seconds', async () => {
    const v = vsCode([], { ready: null })
    openInVsCode('abc-1', FOLDER, v.log, v.d)
    await settle()
    expect(v.did.at(-1)).toBe(`link ${LINK}`)
    expect(v.time()).toBeLessThan(17_000)
  })

  test('no VS Code, or one that doesn’t start: says which, and no link either, which would go to another window', async () => {
    for (const opens of ['missing', 'failed'] as const) {
      const v = vsCode([['/work/other']], { opens })
      expect(await openInVsCode('abc-1', FOLDER, v.log, v.d)).toBe(opens)
      await settle()
      expect(v.did).toEqual([`folder ${FOLDER}`])
      expect(v.logs).toEqual([`couldn't open ${FOLDER} in VS Code for chat abc-1: ${opens}`])
    }
  })

  test('no screen', async () => {
    const v = vsCode([], { display: false })
    expect(await openInVsCode('abc-1', FOLDER, v.log, v.d)).toBe('no-screen')
    expect(v.did).toEqual([])
  })
})

describe('on Linux', () => {
  test('VS Code is found where the App Center, a package or Flatpak puts it', () => {
    const only = (path: string) => linuxCode(p => p === path, '/home/ana')
    for (const path of ['/snap/bin/code', '/usr/bin/code', '/usr/share/code/bin/code', '/var/lib/flatpak/exports/bin/com.visualstudio.code', '/home/ana/.local/share/flatpak/exports/bin/com.visualstudio.code']) {
      expect(only(path)).toBe(path)
    }
    expect(only('/opt/other')).toBeNull()
  })

  test('VS Code gets the link itself; the desktop’s own way only without it', () => {
    const linux = { mac: false, windows: false, wsl: false, which: () => '/usr/bin/xdg-open' }
    expect(linkOpener(LINK, true, { ...linux, code: () => ['/snap/bin/code'] })).toEqual(['/snap/bin/code', '--open-url', LINK])
    expect(linkOpener(LINK, true, { ...linux, code: () => null })).toEqual(['xdg-open', LINK])
    expect(linkOpener(LINK, true, { ...linux, code: () => null, which: () => null })).toBeNull()
    // There `code` is the one on Windows.
    expect(linkOpener(LINK, true, { ...linux, wsl: true, code: () => ['/mnt/c/code'] })).toEqual(['xdg-open', LINK])
  })

  test('Mac and Windows open it as they did', () => {
    expect(linkOpener(LINK, true, { mac: true })).toEqual(['open', '-g', LINK])
    expect(linkOpener(LINK, false, { mac: true })).toEqual(['open', LINK])
    expect(linkOpener(LINK, false, { mac: false, windows: true })).toEqual(['rundll32.exe', 'url.dll,FileProtocolHandler', LINK])
  })

  test('the service opens it on the screen of whoever is logged in now, not when it started', () => {
    const env: Record<string, string | undefined> = { HOME: '/home/ana', SYSTEMD_EXEC_PID: String(process.pid), DISPLAY: ':0', XAUTHORITY: '/run/old' }
    borrowDisplay(env, () => 'DISPLAY=:1\nWAYLAND_DISPLAY=wayland-0\nXAUTHORITY=/run/new\n', true)
    expect(env).toMatchObject({ HOME: '/home/ana', DISPLAY: ':1', WAYLAND_DISPLAY: 'wayland-0', XAUTHORITY: '/run/new' })
    // Logged out, and the screen it started with is gone too.
    borrowDisplay(env, () => 'HOME=/home/ana\n', true, () => false)
    expect(env.DISPLAY ?? env.WAYLAND_DISPLAY ?? env.XAUTHORITY).toBeUndefined()
    // systemd doesn't answer: what it knew stays.
    const kept = { SYSTEMD_EXEC_PID: String(process.pid), DISPLAY: ':0' }
    borrowDisplay(kept, () => null, true)
    expect(kept.DISPLAY).toBe(':0')
  })

  test('a screen you gave the service yourself is used where the desktop tells systemd nothing', () => {
    const env: Record<string, string | undefined> = { SYSTEMD_EXEC_PID: String(process.pid), DISPLAY: ':0', XAUTHORITY: '/home/ana/.Xauthority' }
    const x0 = (path: string) => path === '/tmp/.X11-unix/X0'
    for (let i = 0; i < 2; i++) {
      borrowDisplay(env, () => 'HOME=/home/ana\n', true, x0)
      expect(env).toMatchObject({ DISPLAY: ':0', XAUTHORITY: '/home/ana/.Xauthority' })
    }
    const wayland: Record<string, string | undefined> = { SYSTEMD_EXEC_PID: String(process.pid), WAYLAND_DISPLAY: 'wayland-1', XDG_RUNTIME_DIR: '/run/user/1000' }
    borrowDisplay(wayland, () => '', true, path => path === '/run/user/1000/wayland-1')
    expect(wayland.WAYLAND_DISPLAY).toBe('wayland-1')
    borrowDisplay(wayland, () => '', true, () => false)
    expect(wayland.WAYLAND_DISPLAY).toBeUndefined()
  })

  test('started in a terminal, it keeps that one’s screen; without one, it asks each time', () => {
    const own = { SYSTEMD_EXEC_PID: '1', DISPLAY: ':5' }
    borrowDisplay(own, () => 'DISPLAY=:0\n', true)
    expect(own.DISPLAY).toBe(':5')
    const none: Record<string, string | undefined> = {}
    borrowDisplay(none, () => 'DISPLAY=:0\n', true)
    expect(none.DISPLAY).toBe(':0')
    borrowDisplay(none, () => 'DISPLAY=:1\n', true)
    expect(none.DISPLAY).toBe(':1')
  })
})

describe('by itself, after a task', () => {
  test('nothing when no window has the folder open', async () => {
    const v = vsCode([['/work/other']])
    await reopenInVsCode('abc-1', FOLDER, v.log, v.d)
    expect(v.did).toEqual([])
  })

  test('the only window gets it in the background; one of several comes first', async () => {
    const one = vsCode([[FOLDER]])
    await reopenInVsCode('abc-1', FOLDER, one.log, one.d)
    expect(one.did).toEqual([`quiet link ${LINK}`])
    const two = vsCode([['/work/other'], [FOLDER]])
    await reopenInVsCode('abc-1', FOLDER, two.log, two.d)
    expect(two.did).toEqual([`folder ${FOLDER}`, `link ${LINK}`])
  })
})

test('the open windows, from the extension’s lock files', () => {
  const root = mkdtempSync(join(tmpdir(), 'cq-ide-'))
  afterAll(() => rmSync(root, { recursive: true, force: true }))
  expect(vsCodeWindows(root)).toEqual([])
  mkdirSync(join(root, 'ide'))
  const lock = (name: string, content: unknown) => writeFileSync(join(root, 'ide', name), typeof content === 'string' ? content : JSON.stringify(content))
  lock('1.lock', { pid: process.pid, ideName: 'Visual Studio Code', workspaceFolders: [FOLDER] })
  lock('2.lock', { pid: 2 ** 22 + 1, ideName: 'Visual Studio Code', workspaceFolders: ['/gone'] })
  lock('3.lock', { pid: process.pid, ideName: 'Cursor', workspaceFolders: ['/elsewhere'] })
  lock('4.lock', '{')
  expect(vsCodeWindows(root)).toEqual([[FOLDER]])
})
