// A conversation opens in the VS Code window of its own folder. VS Code is a stand-in.

import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openInVsCode, reopenInVsCode, vsCodeWindows, type Desktop } from '../src/platform/vscode'

const LINK = 'vscode://anthropic.claude-code/open?session=abc-1'
const FOLDER = '/work/my app'

/** VS Code with these windows; a folder it's told to open is there `ready` looks later (never: null). */
function vsCode(windows: string[][], o: { display?: boolean; ready?: number | null; opens?: boolean } = {}) {
  const { display = true, ready = 2, opens = true } = o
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
    expect(openInVsCode('abc-1', FOLDER, v.log, v.d)).toBe(true)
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

  test('no VS Code to open the folder with: no link either, which would go to another window', async () => {
    const v = vsCode([['/work/other']], { opens: false })
    openInVsCode('abc-1', FOLDER, v.log, v.d)
    await settle()
    expect(v.did).toEqual([`folder ${FOLDER}`])
    expect(v.logs[0]).toContain(`couldn't open ${FOLDER}`)
  })

  test('no screen', () => {
    const v = vsCode([], { display: false })
    expect(openInVsCode('abc-1', FOLDER, v.log, v.d)).toBe(false)
    expect(v.did).toEqual([])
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
