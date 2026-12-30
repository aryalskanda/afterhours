import { describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { formatNotice, Notifier } from '../src/daemon/notify'
import { asText, fromGitHub, installRelease, releaseAsset, replaceBinary, whatsNew } from '../src/daemon/release'
import { Store } from '../src/daemon/store'
import { checkForUpdate, isNewer, latestRelease, pendingUpdate, releaseNotes, updateNotice, Updates, type LatestRelease, type Outcome, type UpdateCheck, type UpdatesDeps } from '../src/daemon/updates'
import { updateView } from '../src/telegram/ui'
import { release as localRelease } from './fakes'

const REPO = 'https://github.com/aryalskanda/afterhours/releases'
const sentTo = (location: string) => new Response(null, { status: 302, headers: { location } })
/** GitHub with this as the newest release. Its API has turned this network away: finding a release mustn't need it. */
const release = (tag: string): typeof fetch =>
  (async (url: string) => (url === `${REPO}/latest` ? sentTo(`${REPO}/tag/${tag}`) : new Response('rate limit exceeded', { status: 403 }))) as unknown as typeof fetch
const always = (answer: () => Response) => (async () => answer()) as unknown as typeof fetch

function check(over: Partial<UpdateCheck> = {}) {
  const file = join(mkdtempSync(join(tmpdir(), 'cq-upd-')), 'update.json')
  const told: string[] = []
  const logs: string[] = []
  let announced: string | undefined
  const o: UpdateCheck = {
    current: '0.6.0',
    file,
    now: () => 1_000,
    fetch: release('v0.7.0'),
    announced: { get: () => announced, set: v => (announced = v) },
    announce: latest => (told.push(latest), true),
    log: line => logs.push(line),
    ...over,
  }
  return { o, file, told, logs, announcedNow: () => announced }
}

test('versions compare as numbers', () => {
  expect(isNewer('0.10.0', '0.9.0')).toBe(true)
  expect(isNewer('1.0.0', '0.99.99')).toBe(true)
  expect(isNewer('0.6.0', '0.6.0')).toBe(false)
  expect(isNewer('0.5.9', '0.6.0')).toBe(false)
  expect(isNewer('nightly', '0.6.0')).toBe(false)
})

test('the latest release is where GitHub’s page for it leads, and errors are errors', async () => {
  expect(await latestRelease(release('v0.7.0'))).toEqual({ version: '0.7.0', tag: 'v0.7.0', files: `${REPO}/download/v0.7.0` })
  await expect(latestRelease(always(() => new Response('no', { status: 503 })))).rejects.toThrow('GitHub answered 503')
  await expect(latestRelease(always(() => new Response('no', { status: 403 })))).rejects.toThrow('turned this network away for now (403); try again in an hour')
  await expect(latestRelease(release('nightly'))).rejects.toThrow('no release with a version')
  // Nothing released yet: the list of releases.
  await expect(latestRelease(always(() => sentTo(REPO)))).rejects.toThrow('no release with a version')
})

test('a renamed repository leads on; anywhere else than GitHub isn’t followed', async () => {
  const moved = 'https://github.com/sam/later/releases'
  const renamed = (async (url: string) => sentTo(url === `${REPO}/latest` ? `${moved}/latest` : `${moved}/tag/v0.7.0`)) as unknown as typeof fetch
  expect(await latestRelease(renamed)).toMatchObject({ version: '0.7.0', files: `${moved}/download/v0.7.0` })
  await expect(latestRelease(always(() => sentTo(`${REPO}/latest`)))).rejects.toThrow('the connection to GitHub failed')
  await expect(latestRelease(always(() => sentTo('https://wifi.example/sign-in/releases/tag/v9.9.9')))).rejects.toThrow('the connection to GitHub failed')
})

test('what’s new comes from the API, which can turn it down', async () => {
  const asked: string[] = []
  const api = (async (url: string) => (asked.push(url), Response.json({ body: '* Faster' }))) as unknown as typeof fetch
  expect(await releaseNotes('v0.7.0', api)).toBe('* Faster')
  expect(asked).toEqual(['https://api.github.com/repos/aryalskanda/afterhours/releases/tags/v0.7.0'])
  await expect(releaseNotes('v0.7.0', release('v0.7.0'))).rejects.toThrow('403')
})

test('a newer release is saved and announced once per version', async () => {
  const t = check()
  await checkForUpdate(t.o)
  expect(JSON.parse(readFileSync(t.file, 'utf8'))).toEqual({ latest: '0.7.0', checkedAt: 1_000 })
  expect(t.told).toEqual(['0.7.0'])
  expect(t.announcedNow()).toBe('0.7.0')
  // Looking again says nothing more; a still newer one is announced.
  await checkForUpdate(t.o)
  expect(t.told).toEqual(['0.7.0'])
  await checkForUpdate({ ...t.o, fetch: release('v0.8.0') })
  expect(t.told).toEqual(['0.7.0', '0.8.0'])
})

test('nothing is announced for the same or an older release', async () => {
  const same = check({ fetch: release('v0.6.0') })
  await checkForUpdate(same.o)
  expect(same.told).toEqual([])
  expect(pendingUpdate('0.6.0', same.file)).toBeNull()
  const older = check({ fetch: release('v0.5.0') })
  await checkForUpdate(older.o)
  expect(older.told).toEqual([])
})

test('with nobody to tell yet, it is tried again next time', async () => {
  let ready = false
  const t = check({ announce: latest => ready && (t.told.push(latest), true) })
  await checkForUpdate(t.o)
  expect(t.announcedNow()).toBeUndefined()
  ready = true
  await checkForUpdate(t.o)
  expect(t.told).toEqual(['0.7.0'])
})

test('no network: quiet, logged, and the last answer stays', async () => {
  const t = check()
  await checkForUpdate(t.o)
  await checkForUpdate({ ...t.o, fetch: (async () => { throw new Error('offline') }) as unknown as typeof fetch })
  expect(t.logs).toEqual(['update check failed: the connection to GitHub failed'])
  expect(pendingUpdate('0.6.0', t.file)).toBe('0.7.0')
})

test('the terminal line: only when newer', async () => {
  const t = check()
  expect(updateNotice('cq update', '0.6.0', t.file)).toBeNull()
  expect(existsSync(t.file)).toBe(false)
  await checkForUpdate(t.o)
  expect(updateNotice('cq update', '0.6.0', t.file)).toBe('Afterhours 0.7.0 is out (you have 0.6.0). Run: cq update')
  expect(updateNotice('cq update', '0.7.0', t.file)).toBeNull()
})

test('the Telegram message has Update now, or says what to run instead', () => {
  const v = updateView('0.7.0', '0.6.0', null, 'Afterhours')
  expect(v.html).toContain('<b>Afterhours 0.7.0 is out</b> (this computer has 0.6.0)')
  expect(v.keyboard).toEqual([[{ text: 'Update now', callback_data: 'g:up' }]])
  expect(v.silent).toBe(true)
  const brew = updateView('0.7.0', '0.6.0', { say: 'It came with Homebrew. On the computer, run:', run: 'brew upgrade afterhours' }, 'Afterhours')
  expect(brew.html).toEndWith('It came with Homebrew. On the computer, run:\n<code>brew upgrade afterhours</code>')
  expect(brew.keyboard).toBeUndefined()
  // A container has nothing to run in it.
  const image = updateView('0.7.0', '0.6.0', { say: 'It’s part of its container.', run: null }, 'Afterhours')
  expect(image.html).toEndWith('It’s part of its container.')
})

/** A cq to install over, a local release to install from, and what's left in its folder. */
function computer(cq: string | null, o: { sum?: string } = {}) {
  const name = releaseAsset()
  const files: Record<string, string> = cq === null ? {} : { [name]: cq }
  const from = localRelease(files, o.sum ? { [name]: o.sum } : undefined)
  const folder = mkdtempSync(join(tmpdir(), 'cq-swap-'))
  const binary = join(folder, 'cq')
  writeFileSync(binary, 'the old one')
  const latest: LatestRelease = { version: '0.8.0', tag: 'v0.8.0', files: from.url }
  return { from, folder, binary, latest, now: () => ({ is: readFileSync(binary, 'utf8'), files: readdirSync(folder) }) }
}

/** A stand-in for a new cq, which says its version. */
const saying = (text: string, code = 0) => `#!/bin/sh\n[ "$1" = version ] && echo '${text}'\nexit ${code}\n`

// The stand-ins are shell scripts.
describe.skipIf(process.platform === 'win32')('putting a release in', () => {
  test('it is downloaded, checked, run once, and takes the place of the old one', async () => {
    const c = computer(saying('0.8.0'))
    try {
      expect(await installRelease(c.latest, { binary: c.binary })).toBe(true)
      expect(c.now()).toEqual({ is: saying('0.8.0'), files: ['cq'] })
      expect(statSync(c.binary).mode & 0o777).toBe(0o755)
      expect(c.from.asked).toEqual([releaseAsset(), 'SHA256SUMS'])
    } finally {
      c.from.stop()
    }
  })

  test('whatever is wrong with it, the old one stays and nothing is left behind', async () => {
    const wrong: [ReturnType<typeof computer>, string][] = [
      [computer(saying('0.8.0'), { sum: '0'.repeat(64) }), `the download of ${releaseAsset()} doesn't match its checksum`],
      [computer(saying('Illegal instruction', 132)), "the new version doesn't run on this computer"],
      [computer(saying('0.7.9')), "the download for 0.8.0 says it's 0.7.9"],
      [computer(null), `GitHub answered 404 for ${releaseAsset()}`],
    ]
    for (const [c, why] of wrong) {
      try {
        await expect(installRelease(c.latest, { binary: c.binary })).rejects.toThrow(why)
        expect(c.now()).toEqual({ is: 'the old one', files: ['cq'] })
      } finally {
        c.from.stop()
      }
    }
  })

  test('a release without a build for this computer changes nothing', async () => {
    const c = computer(null)
    try {
      await expect(installRelease(c.latest, { binary: c.binary })).rejects.toThrow(`GitHub answered 404 for ${releaseAsset()}`)
      expect(c.now()).toEqual({ is: 'the old one', files: ['cq'] })
    } finally {
      c.from.stop()
    }
  })

  test('asked right before the swap whether to go on: with no, nothing changes', async () => {
    const c = computer(saying('0.8.0'))
    try {
      expect(await installRelease(c.latest, { binary: c.binary, still: () => false })).toBe(false)
      expect(c.now()).toEqual({ is: 'the old one', files: ['cq'] })
    } finally {
      c.from.stop()
    }
  })
})

test('Windows: the running cq goes aside, and comes back when the new one can’t take its place', () => {
  const folder = mkdtempSync(join(tmpdir(), 'cq-swap-'))
  const binary = join(folder, 'cq.exe')
  writeFileSync(binary, 'the old one')
  expect(() => replaceBinary(join(folder, 'not there'), binary, true)).toThrow()
  expect(readdirSync(folder)).toEqual(['cq.exe'])
  expect(readFileSync(binary, 'utf8')).toBe('the old one')
  writeFileSync(join(folder, 'next'), 'the new one')
  replaceBinary(join(folder, 'next'), binary, true)
  expect(readFileSync(binary, 'utf8')).toBe('the new one')
  expect(readdirSync(folder).filter(f => f.startsWith('cq.exe.old-'))).toHaveLength(1)
})

test('GitHub may be slow, but not silent; what goes wrong is said in plain words', async () => {
  const servers: { stop(now: boolean): void }[] = []
  /** Answers with these parts, 60 ms apart; then it's done, hangs up, or says nothing more. */
  const answers = (parts: string[], then: 'done' | 'hangs up' | 'silent') => {
    const s = Bun.listen({
      hostname: '127.0.0.1',
      port: 0,
      socket: {
        async data(socket) {
          const length = then === 'done' ? parts.join('').length : 1_000_000
          socket.write(`HTTP/1.1 200 OK\r\nContent-Length: ${length}\r\n\r\n`)
          for (const part of parts) {
            await Bun.sleep(60)
            socket.write(part)
          }
          if (then === 'hangs up') socket.end()
        },
      },
    })
    servers.push(s)
    return `http://127.0.0.1:${s.port}/cq`
  }
  const get = (url: string) => fromGitHub(url, asText, { silent: 200 })
  try {
    // Longer than it may be silent, but never silent for that long.
    expect(await get(answers(['one ', 'two ', 'three ', 'four ', 'five'], 'done'))).toBe('one two three four five')
    await expect(get(answers([], 'silent'))).rejects.toThrow('GitHub stopped answering')
    await expect(get(answers(['one'], 'silent'))).rejects.toThrow('GitHub stopped answering')
    await expect(get(answers(['one'], 'hangs up'))).rejects.toThrow('the connection to GitHub failed')
    await expect(get('http://127.0.0.1:1/cq')).rejects.toThrow('the connection to GitHub failed')
    // A Wi-Fi's sign-in page.
    await expect(latestRelease((async () => new Response('<html>Sign in</html>')) as unknown as typeof fetch)).rejects.toThrow('the connection to GitHub failed')
  } finally {
    for (const s of servers) s.stop(true)
  }
})

describe('what’s new', () => {
  const by = 'by @sam in https://github.com/sam/afterhours/pull'
  test('GitHub’s list of changes, without who and where, and without the release’s own pull request', () => {
    const notes = [
      "## What's Changed",
      `* README: how it differs from the app ${by}/11`,
      `* One-command releases, and an "update available" notice ${by}/14`,
      '* Bump zod by @dependabot[bot] in https://github.com/sam/afterhours/pull/15',
      '* Pay by @handle by @kim and @sam in https://github.com/sam/afterhours/pull/16',
      `* Version 0.7.0 ${by}/17`,
      '',
      '## New Contributors',
      '* @kim made their first contribution in https://github.com/sam/afterhours/pull/14',
      '',
      '**Full Changelog**: https://github.com/sam/afterhours/compare/v0.6.0...v0.7.0',
    ].join('\r\n')
    expect(whatsNew({ tag: 'v0.7.0', notes })).toBe('* README: how it differs from the app\n* One-command releases, and an "update available" notice\n* Bump zod\n* Pay by @handle')
    expect(whatsNew({ tag: 'v0.7.0', notes: `## What's Changed\n* Version 0.7.0 ${by}/17\n\n\n**Full Changelog**: https://x` })).toBeNull()
    expect(whatsNew({ tag: 'v0.7.0', notes: '' })).toBeNull()
  })

  test('notes written by hand stay as they are, and long ones end with a link', () => {
    const notes = '## Faster\nTasks start **twice as fast**.\n\n- Version 2 of the queue'
    expect(whatsNew({ tag: 'v0.8.0', notes })).toBe(notes)
    const long = whatsNew({ tag: 'v0.8.0', notes: Array.from({ length: 100 }, (_, i) => `* Change number ${i}`).join('\n') })!
    expect(long.length).toBeLessThan(1700)
    expect(long).toMatch(/\n\* Change number \d+\n\n\[Everything that's new\]\(https:\/\/github\.com\/\S+\/releases\/tag\/v0\.8\.0\)$/)
  })
})

/** Afterhours 0.7.0 with 0.8.0 out: what it's told to do, and what came of it. */
function afterhours(o: Partial<UpdatesDeps> = {}) {
  const store = new Store(':memory:')
  const file = join(mkdtempSync(join(tmpdir(), 'cq-upd-')), 'update.json')
  writeFileSync(file, JSON.stringify({ latest: '0.8.0', checkedAt: 1 }))
  const t = { now: Date.UTC(2026, 9, 14, 9, 0), auto: false, busy: false, restarts: 0, installs: 0, told: [] as Outcome[], logs: [] as string[] }
  const published: LatestRelease = { version: '0.8.0', tag: 'v0.8.0', files: `${REPO}/download/v0.8.0` }
  const version = (current: string) =>
    new Updates({
      current,
      byHand: null,
      store,
      auto: () => t.auto,
      setAuto: on => (t.auto = on),
      busy: () => t.busy,
      tell: outcome => t.told.push(outcome),
      restart: () => t.restarts++,
      now: () => t.now,
      log: line => t.logs.push(line),
      file,
      latest: async () => published,
      notes: async () => '* Faster',
      install: async (_, { still } = {}) => (t.installs++, still!()),
      later: run => run(),
      ...o,
    })
  const updates = version('0.7.0')
  /** Minutes go by, with a look each. */
  const minutes = async (n: number) => {
    for (let i = 0; i < n; i++) {
      t.now += 60_000
      await updates.tick()
      await Bun.sleep(0)
    }
  }
  return { t, updates, version, published, minutes, file }
}

describe('Update now', () => {
  test('answers at once, restarts into the new version, and that one says what’s new, once', async () => {
    const a = afterhours()
    expect(a.updates.info()).toEqual({ version: '0.7.0', latest: '0.8.0', stage: 'idle', error: null, byHand: null, auto: false })
    expect(await a.updates.install()).toEqual({ ok: true, text: 'Updating to 0.8.0. A message follows when it’s done.' })
    await Bun.sleep(0)
    expect(a.t).toMatchObject({ installs: 1, restarts: 1, told: [] })
    expect(a.updates.info().stage).toBe('restarting')
    const next = a.version('0.8.0')
    next.started()
    next.started()
    expect(a.t.told).toEqual([{ from: '0.7.0', to: '0.8.0', notes: '* Faster', error: null }])
    expect(next.info()).toMatchObject({ version: '0.8.0', latest: null, stage: 'idle' })
  })

  test('it goes in without its notes when GitHub keeps those back, with a link to them', async () => {
    const a = afterhours({ notes: async () => { throw new Error('GitHub answered 403') } })
    await a.updates.install()
    await Bun.sleep(0)
    a.version('0.8.0').started()
    expect(a.t).toMatchObject({ installs: 1, restarts: 1, told: [{ to: '0.8.0', notes: `[Everything that's new](${REPO}/tag/v0.8.0)`, error: null }] })
  })

  test('goes ahead while tasks run', async () => {
    const a = afterhours()
    a.t.busy = true
    await a.updates.install()
    await Bun.sleep(0)
    expect(a.t.restarts).toBe(1)
  })

  test('nothing newer, or no answer from GitHub: says so, and changes nothing', async () => {
    const same = afterhours({ latest: async () => ({ version: '0.7.0', tag: 'v0.7.0', files: '' }) })
    expect(await same.updates.install()).toEqual({ ok: true, text: 'Already on the latest version (0.7.0).' })
    // A release that was taken back is no longer the one that's out.
    expect(same.updates.info()).toMatchObject({ latest: null, stage: 'idle' })
    const down = afterhours({ latest: async () => { throw new Error('GitHub answered 503') } })
    expect(await down.updates.install()).toEqual({ ok: false, text: 'Couldn’t look for a new version: GitHub answered 503.' })
    expect(down.updates.info().stage).toBe('idle')
    expect([same.t.installs, down.t.installs]).toEqual([0, 0])
  })

  test('asked twice, it is done once', async () => {
    let finish = (_: boolean) => {}
    const a = afterhours({ install: () => new Promise(done => (finish = done)) })
    const [one, two] = await Promise.all([a.updates.install(), a.updates.install()])
    expect(two).toEqual(one)
    expect(await a.updates.install()).toEqual({ ok: true, text: 'It’s updating already. A message follows when it’s done.' })
    finish(true)
    await Bun.sleep(0)
    expect(a.t.restarts).toBe(1)
  })

  test('when it doesn’t go in, it says why at once, and can be asked again', async () => {
    let works = false
    const a = afterhours({ install: async () => { if (!works) throw new Error('the connection to GitHub failed.'); return true } })
    await a.updates.install()
    await Bun.sleep(0)
    expect(a.t).toMatchObject({ restarts: 0, told: [{ from: '0.7.0', to: '0.8.0', notes: null, error: 'the connection to GitHub failed' }] })
    expect(a.updates.info()).toMatchObject({ stage: 'failed', error: 'the connection to GitHub failed' })
    works = true
    await a.updates.install()
    await Bun.sleep(0)
    expect(a.t.restarts).toBe(1)
  })

  test('where it can’t, it says what to run, and never does it by itself', async () => {
    const byHand = { say: 'It came with Homebrew. On the computer, run:', run: 'brew upgrade afterhours' }
    const a = afterhours({ byHand })
    const no = { ok: false, text: 'It came with Homebrew. On the computer, run: brew upgrade afterhours' }
    expect(await a.updates.install()).toEqual(no)
    expect(a.updates.setAuto(true)).toEqual(no)
    expect(a.t.auto).toBe(false)
    // Turned on in config.json by hand.
    a.t.auto = true
    await a.minutes(10)
    expect(a.updates.info()).toMatchObject({ auto: false, byHand })
    expect(a.t).toMatchObject({ installs: 0, restarts: 0 })
  })
})

describe('by itself', () => {
  test('only when that’s on, and nothing has run or waited for a minute', async () => {
    const a = afterhours()
    await a.minutes(5)
    expect(a.t.installs).toBe(0)
    a.t.busy = true
    expect(a.updates.setAuto(true).ok).toBe(true)
    await a.minutes(5)
    expect(a.t.installs).toBe(0)
    a.t.busy = false
    await a.minutes(1)
    expect(a.t.installs).toBe(0)
    await a.minutes(1)
    expect(a.t).toMatchObject({ installs: 1, restarts: 1, told: [] })
    a.version('0.8.0').started()
    expect(a.t.told).toHaveLength(1)
  })

  test('a task that comes while it downloads goes first, unless you tapped Update now meanwhile', async () => {
    let finish = () => {}
    const a = afterhours({ install: (_, { still } = {}) => new Promise(done => (finish = () => done(still!()))) })
    const downloads = async (during: () => unknown) => {
      a.t.busy = false
      await a.minutes(2)
      expect(a.updates.info().stage).toBe('installing')
      a.t.busy = true
      await during()
      finish()
      await Bun.sleep(0)
    }
    a.t.auto = true
    await downloads(() => {})
    expect(a.t).toMatchObject({ restarts: 0, told: [] })
    expect(a.updates.info()).toMatchObject({ stage: 'idle', error: null })
    // The task has ended by the next look: a quiet minute, again, comes first.
    a.t.busy = false
    await a.minutes(1)
    expect(a.updates.info().stage).toBe('idle')
    await downloads(() => a.updates.install())
    expect(a.t.restarts).toBe(1)
  })

  test('one that doesn’t go in is tried three times, an hour apart, and then it says why', async () => {
    const a = afterhours({ install: async () => { a.t.installs++; throw new Error("the new version doesn't run on this computer") } })
    a.t.auto = true
    await a.minutes(30)
    expect(a.t).toMatchObject({ installs: 1, told: [] })
    await a.minutes(60)
    expect(a.t).toMatchObject({ installs: 2, told: [] })
    await a.minutes(24 * 60)
    expect(a.t.installs).toBe(3)
    expect(a.t.told).toEqual([{ from: '0.7.0', to: '0.8.0', notes: null, error: "the new version doesn't run on this computer" }])
    // The next version is a new start.
    a.published.version = '0.8.1'
    writeFileSync(a.file, JSON.stringify({ latest: '0.8.1', checkedAt: 2 }))
    await a.minutes(2)
    expect(a.t.installs).toBe(4)
  })

  test('GitHub being out of reach isn’t one of the tries', async () => {
    let up = false
    const a = afterhours({ latest: async () => { if (!up) throw new Error('GitHub answered 503'); return a.published } })
    a.t.auto = true
    await a.minutes(10 * 60)
    expect(a.t).toMatchObject({ installs: 0, told: [] })
    expect(a.t.logs.length).toBeLessThan(12)
    up = true
    await a.minutes(61)
    expect(a.t.restarts).toBe(1)
  })

  test('started again as the old version, it says so and doesn’t go on trying', async () => {
    const a = afterhours()
    a.t.auto = true
    await a.minutes(2)
    expect(a.t.restarts).toBe(1)
    const same = a.version('0.7.0')
    same.started()
    expect(a.t.told).toEqual([{ from: '0.7.0', to: '0.8.0', notes: null, error: 'it’s in place, but another copy was started' }])
    for (let i = 0; i < 300; i++) {
      a.t.now += 60_000
      await same.tick()
    }
    expect(a.t.installs).toBe(1)
  })
})

test('how an update went is said whatever the notify level, and in words that fit anywhere', async () => {
  const got: string[] = []
  const notifier = new Notifier({ level: () => 'off', aliases: () => ({}), now: () => 0, log: () => {} })
  notifier.addSink(text => void got.push(text))
  notifier.send({ type: 'empty' })
  notifier.send({ type: 'update', from: '0.7.0', to: '0.8.0', notes: '* Faster', error: null })
  await Bun.sleep(0)
  expect(got).toEqual(['⬆️ Updated to Afterhours 0.8.0 (from 0.7.0).\n\n* Faster'])
  expect(formatNotice({ type: 'update', from: '0.7.0', to: '0.8.0', notes: null, error: "the new version doesn't run on this computer" }, {}, 0)).toBe("⚠️ Not updated to Afterhours 0.8.0: the new version doesn't run on this computer. This computer goes on with 0.7.0.")
})
