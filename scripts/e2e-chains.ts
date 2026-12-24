#!/usr/bin/env bun
// End-to-end check, with the real Claude Code, of chain reactions: Claude lists features, nobody
// answers, and they're built one after another on one branch. A private daemon (throwaway home, port
// and tmux socket) runs two side by side, each in a scratch git repo of its own: a controlled one
// that only reads to find ideas, and an uncontrolled one that may run the app, until it's told to
// stop. Then what they built is merged. Uses your Claude sign-in (some Haiku); about ten minutes.
// `--keep` keeps the scratch folder.

import { Database } from 'bun:sqlite'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ChainIdea, ChainInfo } from '@afterhours/protocol'
import { settleBranch } from '../src/daemon/branches'
import { Store } from '../src/daemon/store'
import { git } from '../src/daemon/system'
import { BRAND } from '../src/shared/brand'

const PORT = Number(process.env.E2E_PORT ?? 7798)
const SOCKET = `${BRAND.slug}-e2e-chains`
const TIMEOUT_SEC = Number(process.env.E2E_JOB_TIMEOUT ?? 900)
const keep = process.argv.includes('--keep')
const root = realpathSync(mkdtempSync(join(tmpdir(), `${BRAND.slug}-e2e-chains-`)))
const home = join(root, 'home')

function sh(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(['git', '-C', cwd, ...args], { stdout: 'pipe', stderr: 'pipe' })
  if (r.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.toString().trim()}`)
  return r.stdout.toString().trim()
}

function project(name: string, files: Record<string, string>): string {
  const dir = join(root, 'projects', name)
  mkdirSync(dir, { recursive: true })
  for (const [path, text] of Object.entries(files)) writeFileSync(join(dir, path), text)
  sh(dir, 'init', '-q', '-b', 'main')
  sh(dir, 'config', 'user.email', 'e2e@example.com')
  sh(dir, 'config', 'user.name', 'E2E check')
  sh(dir, 'add', '-A')
  sh(dir, 'commit', '-q', '-m', 'init')
  return dir
}

mkdirSync(home, { recursive: true })
const tally = project('tally', {
  'README.md': '# tally\n\nCounts the words and lines of a text file.\n\n    node tally.js notes.txt\n\nTests: `node --test`. No dependencies.\n',
  'tally.js': `import { readFileSync } from 'node:fs'\n\nexport function tally(text) {\n  return { words: text.split(/\\s+/).filter(Boolean).length, lines: text.split('\\n').length }\n}\n\nif (import.meta.url === \`file://\${process.argv[1]}\`) {\n  const { words, lines } = tally(readFileSync(process.argv[2], 'utf8'))\n  console.log(words + ' words, ' + lines + ' lines')\n}\n`,
  'tally.test.js': `import assert from 'node:assert'\nimport { test } from 'node:test'\nimport { tally } from './tally.js'\n\ntest('counts words and lines', () => {\n  assert.deepEqual(tally('a b\\nc'), { words: 3, lines: 2 })\n})\n`,
  'package.json': '{ "name": "tally", "type": "module", "private": true }\n',
  '.gitignore': 'node_modules\n',
})
const dice = project('dice', {
  'README.md': '# dice\n\nA page that rolls a die.\n\n    PORT=4000 node server.js\n\nNo dependencies.\n',
  'server.js': `import { readFileSync } from 'node:fs'\nimport { createServer } from 'node:http'\n\ncreateServer((_req, res) => {\n  res.setHeader('content-type', 'text/html')\n  res.end(readFileSync(new URL('./index.html', import.meta.url)))\n}).listen(Number(process.env.PORT ?? 4000))\n`,
  'index.html': '<!doctype html>\n<title>Dice</title>\n<button onclick="out.textContent = 1 + Math.floor(Math.random() * 6)">Roll</button>\n<p id="out"></p>\n',
  'package.json': '{ "name": "dice", "type": "module", "private": true }\n',
  '.gitignore': 'node_modules\n',
})

const haiku = { model: 'haiku', effort: 'low' }
const settings = (scout: 'plan' | 'auto') =>
  JSON.stringify({
    port: PORT,
    telegram: { enabled: false, token: null, ownerId: null, ownerName: null },
    // Leave this computer and your other Claude chats alone: this daemon only runs its own tasks.
    keepAwake: false,
    network: { reconnect: false, prefer: [] },
    watchSessions: false,
    autoContinueChats: false,
    reopenInVsCode: false,
    digest: { at: null },
    trustedDirs: [tally, dice],
    aliases: { tally, dice },
    folders: { roots: [join(root, 'projects')], maxDepth: 3 },
    defaults: { plan: false, review: false, execMode: 'auto', ...haiku },
    parallel: 2,
    chain: { wait: 1, build: 'plan', scout, ideas: haiku, features: haiku, count: 2 },
    timeouts: { launchSec: 120, stuckSec: 600, limitGraceSec: 30, approvalSec: 60, questionSec: 60, reviewSec: 600, backgroundSec: 60 },
  })
writeFileSync(join(home, 'config.json'), settings('plan'))

const logFile = join(root, 'daemon.log')
const daemon = Bun.spawn([process.execPath, join(import.meta.dir, '..', 'src', 'cli', 'cq.ts'), 'daemon'], {
  env: { ...process.env, CQ_HOME: home, CQ_TMUX_SOCKET: SOCKET, CQ_PORT: String(PORT), CQ_NO_UPDATE_CHECK: '1' },
  stdout: Bun.file(logFile),
  stderr: Bun.file(join(root, 'daemon.err')),
})
const log = () => (existsSync(logFile) ? readFileSync(logFile, 'utf8') : '')

let failures = 0
const started = Date.now()
const at = () => `${String(Math.floor((Date.now() - started) / 60_000)).padStart(2)}:${String(Math.floor((Date.now() - started) / 1000) % 60).padStart(2, '0')}`
const say = (text: string) => console.log(`${at()}  ${text}`)
const check = (ok: boolean, what: string, detail = '') => {
  say(`${ok ? '✓' : '✗'} ${what}${detail ? `: ${detail}` : ''}`)
  if (!ok) failures++
}

async function command(text: string): Promise<string> {
  const token = readFileSync(join(home, 'token'), 'utf8').trim()
  const res = await fetch(`http://127.0.0.1:${PORT}/api/command`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-cq-token': token },
    body: JSON.stringify({ text, cwd: root }),
  })
  return ((await res.json()) as { reply: string }).reply
}

function read<T>(sql: string, ...args: (string | number)[]): T | null {
  const db = new Database(join(home, 'state.db'), { readonly: true })
  try {
    return db.query<T, (string | number)[]>(sql).get(...args)
  } finally {
    db.close()
  }
}
type Kept = Pick<ChainInfo, 'stage' | 'round' | 'ask' | 'ideas' | 'job' | 'branch' | 'ending'> & { workDir: string | null; earlier: ChainIdea[] }
const chain = (id: number): Kept | null => {
  const row = read<{ value: string }>('SELECT value FROM kv WHERE key = ?', `chain.${id}`)
  return row ? (JSON.parse(row.value) as Kept) : null
}
const job = (id: number) => read<Record<string, unknown>>('SELECT * FROM jobs WHERE id = ?', id)

/** What each chain does, a line whenever it changes. */
const last = new Map<number, string>()
function follow(id: number, name: string): Kept | null {
  const c = chain(id)
  if (!c) return null
  const now = `round ${c.round} ${c.stage}${c.ask ? ` (asks: ${c.ask.kind}${c.ask.n ? ` ${c.ask.n}` : ''})` : ''} ${c.ideas.map(i => `${i.n} ${i.state}`).join(', ')}`
  if (last.get(id) !== now) {
    if (c.ideas.length > 0 && !last.get(id)?.includes(`round ${c.round} asking`) && c.stage === 'asking') for (const i of c.ideas) say(`   ${name}: ${i.n}. ${i.title} (${i.why})`)
    say(`   ${name}: ${now}`)
    last.set(id, now)
  }
  return c
}

async function until<T>(find: () => T | null | undefined | false, what: string, sec = TIMEOUT_SEC): Promise<T> {
  const end = Date.now() + sec * 1000
  for (;;) {
    const found = find()
    if (found) return found
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await Bun.sleep(1000)
  }
}

const subjects = (dir: string, ref: string) => sh(dir, 'log', '--reverse', '--format=%s', ref).split('\n')
const branches = (dir: string) => sh(dir, 'branch', '--list', 'afterhours/*').split('\n').filter(Boolean).length

/** A controlled one that nobody answers: everything on its list is built, on one branch. */
async function controlled(): Promise<void> {
  const see = () => follow(1, 'tally')
  await until(() => see()?.stage === 'asking', 'a list of ideas for tally')
  const scout = job(1)!
  check(scout.exec_mode === 'plan', 'it only read to find them', String(scout.exec_mode))
  check(branches(tally) === 0 && sh(tally, 'status', '--porcelain') === '', 'and left the project alone')
  const listed = chain(1)!.ideas.length
  await until(() => see()?.stage === 'building', 'it to go ahead by itself', 120)
  check(chain(1)!.ideas.every(i => i.state === 'picked' || i.state === 'building'), 'no answer in a minute: all of them are built', `${listed} ideas`)
  const c = await until(() => (see()?.stage === 'ended' ? chain(1) : null), 'every feature of tally to be built')
  const built = c.ideas.filter(i => i.state === 'done')
  check(built.length === listed, 'every feature was built', c.ideas.map(i => `${i.title}: ${i.state}${i.note ? ` (${i.note})` : ''}`).join('; '))
  check(branches(tally) === 1, 'on one branch', c.branch ?? 'none')
  const commits = subjects(tally, c.branch!)
  check(commits.length === built.length + 1 && built.every((i, n) => commits[n + 1] === `Afterhours #${i.job}: ${i.title}`), 'one commit a feature', commits.slice(1).join(' | '))
  check(sh(tally, 'status', '--porcelain') === '' && subjects(tally, 'main').length === 1, 'the checkout is as it was')
  const tests = Bun.spawnSync(['node', '--test'], { cwd: c.workDir!, stdout: 'pipe', stderr: 'pipe' })
  check(tests.exitCode === 0, "the project's tests pass with both")
}

/** An uncontrolled one that nobody answers: the first is built, then the next, until it's stopped halfway. */
async function uncontrolled(): Promise<void> {
  const see = () => follow(2, 'dice')
  await until(() => see()?.stage === 'asking', 'a list of ideas for dice')
  const scout = job(2)!
  check(String(scout.work_dir ?? '').includes('.claude/worktrees'), 'it tried the app in a worktree', String(scout.work_dir).replace(dice, 'dice'))
  check(sh(dice, 'status', '--porcelain') === '', 'and left the project alone')
  await until(() => see()?.stage === 'building', 'it to go ahead by itself', 120)
  const first = chain(2)!
  check(first.ideas.filter(i => i.state === 'building').length === 1 && first.ideas[0]!.state === 'building', 'no answer in a minute: only the first is built')
  check(first.ask?.kind === 'next' && first.ask.n === 2, 'and it asks about the next one meanwhile')
  await until(() => see()?.ideas[1]?.state === 'building', 'the second feature')
  const second = chain(2)!
  check(second.ideas[0]!.state === 'done', 'nobody answered: the second one follows the first', second.ideas[0]!.note ?? '')
  // Halfway through it: once it has changed something, or after a while.
  await until(() => (see(), sh(second.workDir!, 'status', '--porcelain') !== '' || job(second.job!)?.status !== 'running'), 'the second feature to change something', 240).catch(() => {})
  const reply = await command('chain 2 stop now')
  check(reply.startsWith('Stopped. 1 feature on '), 'told to stop now, it stops', reply)
  const c = chain(2)!
  check(c.stage === 'ended', 'it is over', c.ending ?? '')
  check(subjects(dice, c.branch!).length === 2 && branches(dice) === 1, 'the finished feature stays on its branch', subjects(dice, c.branch!).slice(1).join(' | '))
  check(sh(c.workDir!, 'status', '--porcelain') === '', 'the half-done one is gone from it')
  check(job(second.job!)?.status === 'cancelled', 'its task ended')
}

try {
  await until(() => log().includes('listening on'), 'the daemon', 30)
  console.log(`scratch: ${root}\n`)
  say(await command('chain tally features: only tiny ones, each a small change to tally.js with a test'))
  // Its search has started with the setting as it is now; the second one's may also run the app.
  await until(() => Number(job(1)?.launches) > 0, 'the first search to start', 60)
  writeFileSync(join(home, 'config.json'), settings('auto'))
  await Bun.sleep(4000)
  say(await command('chain forever dice ui: only tiny ones, each a small change to index.html'))
  const results = await Promise.allSettled([controlled(), uncontrolled()])
  for (const r of results) if (r.status === 'rejected') check(false, r.reason instanceof Error ? r.reason.message : String(r.reason))
  daemon.kill()
  await daemon.exited

  const store = new Store(join(home, 'state.db'))
  for (const [id, dir] of [[1, tally], [2, dice]] as const) {
    const newest = chain(id)?.ideas.filter(i => i.state === 'done').at(-1)
    if (!newest?.job) continue
    const merged = await settleBranch(store, git, newest.job, 'merge')
    check(merged.ok && branches(dir) === 0 && subjects(dir, 'main').length > 1, 'merged into the project', merged.text)
  }
  store.close()
  const left = Bun.spawnSync(['pgrep', '-fl', root], { stdout: 'pipe' }).stdout.toString().trim()
  check(left === '', 'nothing it started is still running', left)
} catch (err) {
  failures++
  say(`✗ ${err instanceof Error ? err.message : err}`)
} finally {
  if (failures) console.log(`\n${log().split('\n').slice(-40).join('\n')}`)
  daemon.kill()
  await daemon.exited
  Bun.spawnSync(['tmux', '-L', SOCKET, 'kill-server'], { stderr: 'ignore' })
  if (keep || failures) console.log(`kept ${root}`)
  else rmSync(root, { recursive: true, force: true })
}

console.log(failures ? '\nFAILED' : '\nAll passed.')
process.exit(failures ? 1 : 0)
