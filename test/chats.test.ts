import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chatSource } from '../src/daemon/chats'
import { projectStoreDir, type LiveSession } from '../src/daemon/sessions'
import { Store } from '../src/daemon/store'
import type { JobSpec } from '../src/shared/types'

function setup() {
  const claudeDir = mkdtempSync(join(tmpdir(), 'cq-chats-'))
  const project = mkdtempSync(join(tmpdir(), 'cq-shop-'))
  const store = new Store(':memory:')
  let live: LiveSession[] = []
  const chats = chatSource({ store, liveSessions: () => live, claudeDir })
  const path = (id: string) => join(projectStoreDir(project, claudeDir), `${id}.jsonl`)
  const write = (id: string, title: string) => {
    mkdirSync(projectStoreDir(project, claudeDir), { recursive: true })
    const lines = [{ type: 'user', cwd: project, timestamp: '2026-05-12T10:00:00.000Z', message: { role: 'user', content: 'Hello' } }, { type: 'ai-title', aiTitle: title, sessionId: id }]
    writeFileSync(path(id), lines.map(l => JSON.stringify(l)).join('\n') + '\n')
    utimesSync(path(id), 1_700_000_000, 1_700_000_000)
  }
  const queue = (over: Partial<JobSpec> = {}) =>
    store.addJob({ projectDir: project, prompt: 'Go', plan: false, review: false, execMode: 'auto', model: 'opus', effort: 'low', sessionPolicy: 'continue', source: 'test', ...over }, Date.now())
  return { store, chats, project, path, write, queue, open: (id: string | null) => (live = id ? [{ pid: 1, sessionId: id, cwd: project, status: 'busy' } as LiveSession] : []) }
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
