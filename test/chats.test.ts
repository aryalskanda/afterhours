import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chatSource } from '../src/daemon/chats'
import { projectStoreDir, type LiveSession } from '../src/daemon/sessions'
import { Store } from '../src/daemon/store'
import type { JobSpec } from '../src/shared/types'

function setup(naming: { label: string | null } = { label: null }) {
  const claudeDir = mkdtempSync(join(tmpdir(), 'cq-chats-'))
  const project = mkdtempSync(join(tmpdir(), 'cq-shop-'))
  const store = new Store(':memory:')
  let live: LiveSession[] = []
  const chats = chatSource({ store, liveSessions: () => live, claudeDir, label: () => naming.label })
  const path = (id: string) => join(projectStoreDir(project, claudeDir), `${id}.jsonl`)
  const write = (id: string, title: string) => {
    mkdirSync(projectStoreDir(project, claudeDir), { recursive: true })
    const lines = [{ type: 'user', cwd: project, timestamp: '2026-05-12T10:00:00.000Z', message: { role: 'user', content: 'Hello' } }, { type: 'ai-title', aiTitle: title, sessionId: id }]
    writeFileSync(path(id), lines.map(l => JSON.stringify(l)).join('\n') + '\n')
    utimesSync(path(id), 1_700_000_000, 1_700_000_000)
  }
  const queue = (over: Partial<JobSpec> = {}) =>
    store.addJob({ projectDir: project, prompt: 'Go', plan: false, review: false, execMode: 'auto', model: 'opus', effort: 'low', sessionPolicy: 'continue', source: 'test', ...over }, Date.now())
  return { claudeDir, store, chats, project, path, write, queue, open: (id: string | null) => (live = id ? [{ pid: 1, sessionId: id, cwd: project, status: 'busy' } as LiveSession] : []) }
}

describe('the last chat in a folder', () => {
  test('is the one a task there goes on with, by name; none before the first', () => {
    const h = setup()
    expect(h.chats.next(h.project)).toEqual({ chat: null, job: null })
    h.write('a', 'Checkout speed')
    h.write('b', 'Dark mode')
    h.store.setThread(h.project, 'a', Date.now())
    expect(h.chats.next(h.project).chat).toMatchObject({ sessionId: 'a', title: 'Checkout speed' })
  })

  test('is the new one a waiting task starts first, or the one it goes on with', () => {
    const h = setup()
    h.write('a', 'Checkout speed')
    h.write('b', 'Dark mode')
    h.store.setThread(h.project, 'a', Date.now())
    const j = h.queue({ sessionPolicy: 'new', name: 'Search' })
    expect(h.chats.next(h.project)).toMatchObject({ chat: null, job: { id: j.id, name: 'Search' } })
    // The one after goes on with that, so it's still that one.
    h.queue()
    expect(h.chats.next(h.project).job?.id).toBe(j.id)
    h.queue({ sessionPolicy: 'session', sessionId: 'b' })
    expect(h.chats.next(h.project)).toMatchObject({ chat: { sessionId: 'b' }, job: null })
  })
})

describe('renaming a chat', () => {
  test('a closed one: written once, without making it look new', () => {
    const h = setup()
    h.write('a', 'Dark mode')
    expect(h.chats.rename('a', 'Night colours')).toBe(true)
    expect(h.chats.get('a')!.title).toBe('Night colours')
    expect(Math.round(statSync(h.path('a')).mtimeMs)).toBe(1_700_000_000_000)
    expect(h.chats.rename('gone', 'x')).toBe(false)
  })

  test('one that’s open keeps your name, though Claude Code goes on writing the one it knows', () => {
    const h = setup()
    h.write('a', 'Dark mode')
    h.open('a')
    h.chats.rename('a', 'Night colours')
    const claudeWrites = () => writeFileSync(h.path('a'), readFileSync(h.path('a'), 'utf8') + JSON.stringify({ type: 'custom-title', customTitle: 'Old name', sessionId: 'a' }) + '\n')
    claudeWrites()
    expect(h.chats.get('a')!.title).toBe('Night colours')
    expect(h.chats.list(h.project, 5)[0]!.title).toBe('Night colours')
    h.chats.settleNames()
    claudeWrites()
    // Closed: written once more, and from then on the transcript says it.
    h.open(null)
    h.chats.settleNames()
    expect(readFileSync(h.path('a'), 'utf8').trim().split('\n').slice(-2).join()).toContain('Night colours')
    expect(h.store.kvGet<object>('chat.names')).toEqual({})
    expect(h.chats.get('a')!.title).toBe('Night colours')
  })
})

describe('finding any chat', () => {
  const across = () => {
    const h = setup()
    const at = (folder: string, id: string, title: string, minutes: number) => {
      const store = projectStoreDir(folder, h.claudeDir)
      mkdirSync(store, { recursive: true })
      writeFileSync(join(store, `${id}.jsonl`), [{ type: 'user', cwd: folder, message: { role: 'user', content: 'Hello' } }, { type: 'ai-title', aiTitle: title }].map(l => JSON.stringify(l)).join('\n') + '\n')
      utimesSync(join(store, `${id}.jsonl`), 1_700_000_000 + minutes * 60, 1_700_000_000 + minutes * 60)
    }
    return { ...h, at }
  }

  test('a folder’s, newest first, with the ones on its tasks’ own branches', () => {
    const h = across()
    const tree = join(h.project, '.claude', 'worktrees', 'afterhours-1')
    mkdirSync(tree, { recursive: true })
    h.store.updateJob(h.queue().id, { workDir: tree })
    h.at(h.project, 'old', 'Old', 0)
    h.at(tree, 'branch', 'On a branch', 1)
    h.at(h.project, 'new', 'New', 2)
    h.at(join(h.project, 'other'), 'else', 'Elsewhere', 3)
    expect([...h.chats.each(h.project)].map(c => c.sessionId)).toEqual(['new', 'branch', 'old'])
  })

  test('a change shows, though what hasn’t changed isn’t read again', () => {
    const h = across()
    h.at(h.project, 'a', 'Dark mode', 0)
    const title = () => [...h.chats.each(h.project)][0]!.title
    expect(title()).toBe('Dark mode')
    h.chats.rename('a', 'Night colours')
    expect(title()).toBe('Night colours')
  })
})

describe('what a task’s chat is called', () => {
  const job = (h: ReturnType<typeof setup>, over: Partial<JobSpec> & { sessionId?: string } = {}) => h.queue(over)

  test('its name now; before it starts, the name it will have; nothing without one', () => {
    const h = setup()
    expect(h.chats.nameOf(job(h))).toBeNull()
    expect(h.chats.nameOf(job(h, { sessionPolicy: 'new', name: 'Search' }))).toBe('Search')
    h.write('a', 'Checkout speed')
    const j = job(h, { sessionPolicy: 'session', sessionId: 'a' })
    expect(h.chats.nameOf(j)).toBe('Checkout speed')
    h.chats.rename('a', 'Faster checkout')
    expect(h.chats.nameOf(j)).toBe('Faster checkout')
    // It ran somewhere else than the task's folder.
    expect(h.chats.nameOf({ ...j, projectDir: '/nowhere' })).toBe('Faster checkout')
    expect(h.chats.nameOf({ ...j, sessionId: 'gone', name: 'Search' })).toBe('Search')
  })

  test('how the first prompt begins isn’t a name, nor is a chain reaction’s', () => {
    const h = setup()
    h.write('a', 'Checkout speed')
    writeFileSync(h.path('b'), JSON.stringify({ type: 'user', cwd: h.project, message: { role: 'user', content: 'Hello' } }) + '\n')
    expect(h.chats.get('b')!.title).toBe('Hello')
    expect(h.chats.nameOf(job(h, { sessionId: 'b' }))).toBeNull()
    expect(h.chats.nameOf(job(h, { sessionId: 'a', source: 'chain' }))).toBeNull()
  })
})

describe('a chat named “Afterhours: …” by an older version', () => {
  const names = (h: ReturnType<typeof setup>) => readFileSync(h.path('a'), 'utf8').split('\n').filter(l => l.includes('custom-title')).map(l => (JSON.parse(l) as { customTitle: string }).customTitle)
  const add = (h: ReturnType<typeof setup>, customTitle: string) => writeFileSync(h.path('a'), `${readFileSync(h.path('a'), 'utf8')}${JSON.stringify({ type: 'custom-title', customTitle })}\n`)

  test('loses that in Claude Code too once a task goes on with it, once', () => {
    const h = setup()
    h.write('a', 'Checkout speed')
    add(h, 'Afterhours: Make the checkout faster')
    h.chats.dropOldName('a')
    h.chats.dropOldName('a')
    expect(names(h)).toEqual(['Afterhours: Make the checkout faster', 'Checkout speed'])
  })

  test('any other chat stays as it is', () => {
    const h = setup()
    h.write('a', 'Checkout speed')
    const before = readFileSync(h.path('a'), 'utf8')
    h.chats.dropOldName('a')
    h.chats.dropOldName('gone')
    expect(readFileSync(h.path('a'), 'utf8')).toBe(before)
  })

  test('every one a task was in loses it when a new version starts, once; an open one again when it closes, and yours stay', () => {
    const h = setup()
    h.write('a', 'Checkout speed')
    add(h, 'Afterhours: Make the checkout faster')
    // Named so by you, in a chat no task was ever in.
    h.write('mine', 'Mine')
    writeFileSync(h.path('mine'), `${readFileSync(h.path('mine'), 'utf8')}${JSON.stringify({ type: 'custom-title', customTitle: 'Afterhours: ideas' })}\n`)
    const mine = readFileSync(h.path('mine'), 'utf8')
    h.store.updateJob(h.queue().id, { sessionId: 'a' })
    h.open('a')
    expect(h.chats.dropOldNames()).toBe(1)
    expect(names(h).at(-1)).toBe('Checkout speed')
    // Claude Code writes the name it knows again, for as long as it has the chat open.
    add(h, 'Afterhours: Make the checkout faster')
    h.open(null)
    h.chats.settleNames()
    expect(names(h).at(-1)).toBe('Checkout speed')
    expect(h.chats.dropOldNames()).toBe(0)
    expect(readFileSync(h.path('mine'), 'utf8')).toBe(mine)
  })

  test('with a label on, it stays, shows, and outlives a rename', () => {
    const naming = { label: 'Afterhours' as string | null }
    const h = setup(naming)
    writeFileSync(join((h.write('a', 'x'), h.path('a'))), JSON.stringify({ type: 'user', cwd: h.project, message: { role: 'user', content: 'Hello' } }) + '\n')
    add(h, 'Afterhours: Dark mode')
    const j = h.store.updateJob(h.queue().id, { sessionId: 'a' })
    expect(h.chats.dropOldNames()).toBe(0)
    h.chats.dropOldName('a')
    expect(names(h)).toEqual(['Afterhours: Dark mode'])
    expect([h.chats.get('a')!.title, h.chats.nameOf(j)]).toEqual(['Afterhours: Dark mode', 'Afterhours: Dark mode'])
    h.chats.rename('a', 'Night colours')
    expect(names(h).at(-1)).toBe('Afterhours: Night colours')
    h.chats.rename('a', 'Afterhours: Dusk')
    expect(names(h).at(-1)).toBe('Afterhours: Dusk')
    // Off again: the clean-up that had to wait.
    naming.label = null
    expect(h.chats.dropOldNames()).toBe(1)
    expect(h.chats.get('a')!.title).toBe('Dusk')
  })
})
