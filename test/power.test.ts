// Staying awake and sleeping, against a pretend computer: what sleeping does, sleeping once the
// queue is done, and a Mac kept awake with its lid closed. Nothing really sleeps.

import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LidAwake } from '../src/daemon/awake'
import { PowerControl } from '../src/daemon/power'
import type { Notice } from '../src/daemon/notify'
import type { Runner } from '../src/daemon/runner'
import { Store } from '../src/daemon/store'
import { KeepAwake, keepAwakeCommand } from '../src/platform/desktop'
import { lidActionSwitch, linuxBattery, linuxPluggedIn, machineWord, macPluggedIn, parseIdle, parseLidAction, parseLoginctlIdle, parseWindowsBattery, powerSystem, sleepDisabled, windowsPluggedIn, type PowerKind, type PowercfgRun } from '../src/platform/power'
import { DEFAULT_CONFIG, type Config } from '../src/shared/config'
import { FakePower, FakeSleepSwitch } from './fakes'

function control(o: { paused?: boolean; kind?: PowerKind; canInhibitLid?: boolean; chained?: () => boolean; lidDesktop?: string; letGo?: () => void; refused?: () => boolean } = {}) {
  const sys = new FakePower(o.kind ?? 'mac')
  const store = new Store(':memory:')
  const notices: Notice[] = []
  let now = 1_000_000
  let config: Config = { ...DEFAULT_CONFIG }
  const later: (() => void)[] = []
  const power = new PowerControl({
    system: sys,
    store,
    runner: { paused: o.paused ?? false } as Runner,
    config: () => config,
    saveConfig: c => (config = c),
    notify: n => notices.push(n),
    now: () => now,
    log: () => {},
    later: run => later.push(run),
    canInhibitLid: o.canInhibitLid,
    chained: o.chained,
    letGo: o.letGo,
    refusedAwake: o.refused,
    holdingAwake: o.refused && (() => !o.refused!()),
    lidDesktop: async () => o.lidDesktop ?? null,
  })
  return { sys, store, power, notices, later, config: () => config, advance: (ms: number) => (now += ms) }
}

describe('what the system reports', () => {
  test('macOS: sleep turned off, and how long nobody has touched it', () => {
    expect(sleepDisabled(' SleepDisabled\t\t1\n sleep 45\n')).toBe(true)
    expect(sleepDisabled(' SleepDisabled\t\t0\n')).toBe(false)
    expect(parseIdle('    |   "HIDIdleTime" = 912345678901\n')).toBe(912)
    expect(parseIdle('')).toBeNull()
  })

  test('Linux: the desktop says whether someone is there', () => {
    const now = 1_800_000_000_000
    expect(parseLoginctlIdle('IdleHint=no\nIdleSinceHint=0\n', now)).toBe(0)
    expect(parseLoginctlIdle(`IdleHint=yes\nIdleSinceHint=${(now - 600_000) * 1000}\n`, now)).toBe(600)
    expect(parseLoginctlIdle('IdleHint=yes\nIdleSinceHint=0\n', now)).toBeNull()
    expect(parseLoginctlIdle('', now)).toBeNull()
  })

  test('what each system is called', () => {
    expect([machineWord('mac'), machineWord('linux'), machineWord('wsl')]).toEqual(['Mac', 'computer', 'PC'])
  })

  test('staying awake uses the system’s own tool, and nothing else', () => {
    const argv = keepAwakeCommand(4242, { lid: true })
    if (process.platform === 'darwin') expect(argv).toEqual(['caffeinate', '-i', '-w', '4242'])
    else if (argv) expect(argv.join(' ')).toMatch(/systemd-inhibit --what=idle:sleep:handle-lid-switch|SetThreadExecutionState/)
  })
})

describe('sleeping', () => {
  test('sleep now: it says so first, then sleeps', async () => {
    const { sys, power, notices, later } = control()
    const r = await power.sleepNow({ by: 'iPhone' })
    expect(r).toEqual({ ok: true, text: "Going to sleep. It can't be woken from your phone: open its lid or press a key." })
    expect(notices).toEqual([{ type: 'sleeping', by: 'iPhone', quit: [] }])
    // The reply and the message go first.
    expect(sys.slept).toBe(0)
    later.forEach(run => run())
    await Bun.sleep(0)
    expect(sys.slept).toBe(1)
  })

  test("sleep doesn't pretend: with sleep turned off by hand on a Mac, it says how to turn it on", async () => {
    const { sys, power, notices, later } = control()
    sys.stuckOff = true
    const stuck = await power.sleepNow({ by: 'iPhone' })
    expect(stuck.ok).toBe(false)
    expect(stuck.text).toContain('sudo pmset -a disablesleep 0')
    expect([notices.length, later.length, sys.slept]).toEqual([0, 0, 0])
  })

  test('a system that refuses to sleep (polkit on Linux, say) is reported, not hidden', async () => {
    const { sys, power, notices, later } = control({ kind: 'linux' })
    sys.sleepFails = 'Access denied'
    expect((await power.sleepNow({ by: 'Telegram' })).ok).toBe(true)
    later.forEach(run => run())
    await Bun.sleep(0)
    expect(notices.at(-1)).toEqual({ type: 'sleeping', by: 'Telegram', quit: [], failed: "It didn't sleep: Access denied" })
  })

  test('sleep when the queue is done: waits for the queue, a quiet minute and nobody there, then sleeps once', async () => {
    const { sys, store, power, notices, later, advance } = control()
    store.addJob({ prompt: 'x', projectDir: '/tmp', execMode: 'auto', plan: false, review: false, model: 'haiku', effort: 'low', sessionPolicy: 'new', source: 'cli' }, 1_000_000)
    const on = await power.sleepWhenDone({ on: true, by: 'iPhone' })
    expect(on.text).toBe('The Mac sleeps once the queue is done.')
    expect((await power.status()).sleepWhenDone).toEqual({ on: true, quit: [], waiting: 'the queue' })
    await power.tick()
    expect(notices).toEqual([])

    // The queue is done: a minute later, with someone at the Mac, it waits.
    store.updateJob(store.queued()[0]!.id, { status: 'done' })
    sys.idle = 20
    await power.tick()
    advance(61_000)
    await power.tick()
    expect(notices).toEqual([])
    expect((await power.status()).sleepWhenDone.waiting).toBe('someone is using the Mac')

    // They leave.
    sys.idle = 400
    advance(31_000)
    await power.tick()
    expect(notices).toEqual([{ type: 'sleeping', by: 'iPhone', quit: [] }])
    later.forEach(run => run())
    await Bun.sleep(0)
    expect(sys.slept).toBe(1)
    // Once: the switch is off now.
    expect((await power.status()).sleepWhenDone.on).toBe(false)
  })

  test('sleep when the queue is done waits for a chain reaction: it queues its next task by itself', async () => {
    let chained = true
    const { power, notices, advance } = control({ chained: () => chained })
    await power.sleepWhenDone({ on: true, by: 'iPhone' })
    await power.tick()
    advance(120_000)
    await power.tick()
    expect(notices).toEqual([])
    expect((await power.status()).sleepWhenDone.waiting).toBe('the chain reaction')
    chained = false
    await power.tick()
    advance(61_000)
    await power.tick()
    expect(notices).toEqual([{ type: 'sleeping', by: 'iPhone', quit: [] }])
  })

  test('sleep when done is kept across a restart, and can be turned off; a PC is called a PC', async () => {
    const { store, power } = control()
    await power.sleepWhenDone({ on: true, by: 'iPhone' })
    const again = new PowerControl({ system: new FakePower('wsl'), store, runner: { paused: false } as Runner, config: () => DEFAULT_CONFIG, saveConfig: () => {}, notify: () => {}, now: Date.now, log: () => {} })
    expect((await again.status()).sleepWhenDone.on).toBe(true)
    expect((await again.sleepWhenDone({ on: false, by: 'iPhone' })).text).toBe('The PC stays awake after the queue is done.')
    expect((await power.status()).sleepWhenDone.on).toBe(false)
  })

  test('staying awake while tasks run can be turned off and on; off also lets the lid sleep it', async () => {
    const t = control({ kind: 'linux', canInhibitLid: true })
    expect((await t.power.status()).keepAwake).toBe(true)
    expect((await t.power.lidClosed(true)).ok).toBe(true)
    expect(t.power.keepAwake(false).text).toBe('The computer sleeps as it usually does, tasks or not.')
    expect(t.config()).toMatchObject({ keepAwake: false, keepAwakeLidClosed: false })
    t.power.keepAwake(true)
    expect(t.config().keepAwake).toBe(true)
  })
})

describe('staying awake for a while, tasks or not', () => {
  test('held for the hours asked, then it sleeps as usual again; a restart keeps it', async () => {
    const { store, power, advance } = control()
    expect(power.awakeHeld()).toBe(false)
    expect((await power.status()).awake).toBeNull()
    const r = power.stayAwake({ hours: 4, by: 'Telegram' })
    expect(r.ok).toBe(true)
    expect(r.text).toMatch(/^The Mac stays awake until .+, tasks or not\.$/)
    expect(power.awakeHeld()).toBe(true)
    expect((await power.status()).awake).toEqual({ until: 1_000_000 + 4 * 3_600_000, hours: 4 })
    const again = new PowerControl({ system: new FakePower(), store, runner: { paused: false } as Runner, config: () => DEFAULT_CONFIG, saveConfig: () => {}, notify: () => {}, now: () => 1_000_000, log: () => {} })
    expect(again.awakeHeld()).toBe(true)
    advance(4 * 3_600_000)
    expect(power.awakeHeld()).toBe(false)
    expect((await power.status()).awake).toBeNull()
  })

  test('stopped by hand, by sleeping now, or by sleeping when done; it never holds longer than a day', async () => {
    const { power } = control()
    power.stayAwake({ hours: 2, by: 'Telegram' })
    expect(power.stayAwake({ hours: null, by: 'Telegram' }).text).toBe('The Mac sleeps as usual again when nothing runs.')
    expect(power.awakeHeld()).toBe(false)
    expect(power.stayAwake({ hours: null, by: 'Telegram' }).text).toBe('The Mac wasn’t being kept awake.')

    power.stayAwake({ hours: 2, by: 'Telegram' })
    await power.sleepNow({ by: 'Telegram' })
    expect(power.awakeHeld()).toBe(false)

    power.stayAwake({ hours: 2, by: 'Telegram' })
    expect((await power.sleepWhenDone({ on: true, by: 'Telegram' })).text).toContain('It no longer stays awake for a while first.')
    expect(power.awakeHeld()).toBe(false)
    // And the other way round: staying awake turns sleeping when done off.
    expect(power.stayAwake({ hours: 1, by: 'Telegram' }).text).toContain('It no longer sleeps when the queue is done.')
    expect((await power.status()).sleepWhenDone.on).toBe(false)

    power.stayAwake({ hours: 100, by: 'Telegram' })
    expect((await power.status()).awake!.hours).toBe(24)
  })
})

describe('awake with the lid closed', () => {
  test('Linux: a lock on the lid switch, no password; Windows: its own power settings', async () => {
    const linux = control({ kind: 'linux', canInhibitLid: true })
    expect(await linux.power.lidClosed(true)).toEqual({ ok: true, text: 'While tasks run, the computer stays awake with its lid closed too. Below 20% battery it may sleep.' })
    expect(linux.config()).toMatchObject({ keepAwake: true, keepAwakeLidClosed: true })
    expect((await linux.power.status()).lidClosed).toEqual({ on: true, ready: true, holding: false, note: null })
    // A desktop that has its own way with the lid, or nobody logged in: that's said, wherever it shows.
    const kde = control({ kind: 'linux', canInhibitLid: true, lidDesktop: 'LXQt' })
    expect((await kde.power.lidClosed(true)).text).toContain('LXQt decides what closing the lid does')
    expect((await kde.power.status()).lidClosed.note).toContain('LXQt decides')
    kde.sys.batteryNow = null
    expect((await kde.power.status()).lidClosed.note).toBeNull()
    const greeter = control({ kind: 'linux', canInhibitLid: true, refused: () => true })
    await greeter.power.lidClosed(true)
    expect((await greeter.power.status()).lidClosed).toMatchObject({ on: true, holding: false, note: expect.stringContaining('cq awake lid on') })
    const noSystemd = control({ kind: 'linux', canInhibitLid: false })
    expect((await noSystemd.power.lidClosed(true)).ok).toBe(false)
    const wsl = control({ kind: 'wsl' })
    const r = await wsl.power.lidClosed(true)
    expect(r.ok).toBe(false)
    expect(r.text).toContain('When I close the lid: Do nothing')
  })

  function lid(o: { allowed?: boolean } = {}) {
    const sys = new FakePower('mac')
    const sleep = new FakeSleepSwitch(sys)
    sleep.allowedNow = o.allowed ?? true
    const store = new Store(':memory:')
    const logs: string[] = []
    let now = 1_000_000
    const awake = new LidAwake({ system: sys, sleep, store, now: () => now, log: l => logs.push(l) })
    let config: Config = { ...DEFAULT_CONFIG }
    const power = new PowerControl({
      system: sys,
      store,
      runner: { paused: false } as Runner,
      config: () => config,
      saveConfig: c => (config = c),
      notify: () => {},
      now: () => now,
      log: () => {},
      later: () => {},
      lid: { awake, sleep },
    })
    return { sys, sleep, store, awake, power, logs, config: () => config, advance: (ms: number) => (now += ms) }
  }

  test('Mac: sleep is off while there is work, and on again once it is done', async () => {
    const t = lid()
    await t.awake.tick(true)
    expect(t.sleep.calls).toEqual([true])
    expect(t.awake.holds).toBe(true)
    await t.awake.tick(true)
    expect(t.sleep.calls).toEqual([true]) // once, not every tick
    await t.awake.tick(false)
    expect(t.sleep.calls).toEqual([true, false])
    expect(t.awake.holds).toBe(false)
  })

  test('sleep someone else turned off is left alone, and never turned on by the lid', async () => {
    const t = lid()
    t.sys.stuckOff = true
    await t.awake.tick(true)
    await t.awake.tick(false)
    expect(t.sleep.calls).toEqual([])
  })

  test('with the sudo rule in place, sleeping now turns sleep back on even when something else turned it off', async () => {
    const t = lid()
    t.sys.stuckOff = true
    expect((await t.power.sleepNow({ by: 'Telegram' })).ok).toBe(true)
    expect(t.sleep.calls).toEqual([false])
  })

  test('a battery running low lets the Mac sleep', async () => {
    const t = lid()
    await t.awake.tick(true)
    t.sys.batteryNow = { pct: 15, charging: false }
    t.advance(61_000)
    await t.awake.tick(true)
    expect(t.sleep.calls).toEqual([true, false])
    expect(t.logs.at(-1)).toContain('battery is below 20%')
    // Not off again while it's low.
    t.advance(61_000)
    await t.awake.tick(true)
    expect(t.sleep.calls).toEqual([true, false])
  })

  test('the engine started again after a crash still turns sleep back on', async () => {
    const t = lid()
    await t.awake.tick(true)
    const again = new LidAwake({ system: t.sys, sleep: t.sleep, store: t.store, now: () => 2_000_000, log: () => {} })
    expect(again.holds).toBe(true)
    await again.tick(false)
    expect(t.sleep.calls).toEqual([true, false])
  })

  test('not set up: it says how, once, and changes nothing', async () => {
    const t = lid({ allowed: false })
    await t.awake.tick(true)
    t.advance(61_000)
    await t.awake.tick(true)
    expect(t.logs.filter(l => l.includes('cq awake lid on'))).toHaveLength(1)
    expect((await t.power.lidClosed(true)).text).toContain('cq awake lid on')
    expect(t.config().keepAwakeLidClosed).toBe(false)
    expect((await t.power.status()).lidClosed).toEqual({ on: false, ready: false, holding: false, note: null })
  })

  test('turned on and off from your phone; sleeping now turns sleep back on first', async () => {
    const t = lid()
    expect((await t.power.lidClosed(true)).ok).toBe(true)
    expect(t.config().keepAwakeLidClosed).toBe(true)
    await t.awake.tick(true)
    expect((await t.power.status()).lidClosed).toEqual({ on: true, ready: true, holding: true, note: null })
    const r = await t.power.sleepNow({ by: 'iPhone' })
    expect(r.ok).toBe(true)
    expect(t.sleep.calls).toEqual([true, false])
    // Still work to do, but it stays on while the Mac sleeps.
    await t.awake.tick(true)
    expect(t.sleep.calls).toEqual([true, false])
    await t.power.lidClosed(false)
    expect(t.config().keepAwakeLidClosed).toBe(false)
  })
})

describe('Windows: the lid action of the power plan', () => {
  const query = (ac: number, dc: number) =>
    `Power Scheme GUID: 381b4222-f694-41f0-9685-ff5bb260df2e  (Balanced)\n  Subgroup GUID: 4f971e89-eebd-4455-a8de-9e59040e7347  (Power buttons and lid)\n    Power Setting GUID: 5ca83367-6e45-459f-a27b-476b1d01c936  (Lid close action)\n    Possible Setting Index: 000\n    Current AC Power Setting Index: 0x${ac.toString(16).padStart(8, '0')}\n    Current DC Power Setting Index: 0x${dc.toString(16).padStart(8, '0')}\n`

  /** powercfg, faked: the lid values it holds, and every call it got. */
  function powercfg(ac: number, dc: number, o: { refuse?: boolean } = {}) {
    const state = { ac, dc, calls: [] as string[] }
    const run: PowercfgRun = args => {
      state.calls.push(args.join(' '))
      if (o.refuse) return { code: 1, out: '' }
      if (args[0] === '/query') return { code: 0, out: query(state.ac, state.dc) }
      if (args[0] === '/setacvalueindex') state.ac = Number(args.at(-1))
      if (args[0] === '/setdcvalueindex') state.dc = Number(args.at(-1))
      return { code: 0, out: '' }
    }
    return { state, run }
  }
  const file = () => join(mkdtempSync(join(tmpdir(), 'cq-lid-')), 'lid.json')

  test('the values are read from powercfg in any language, and the battery from Windows', () => {
    expect(parseLidAction(query(1, 3))).toEqual({ ac: 1, dc: 3 })
    expect(parseLidAction('Aktueller Wechselstromeinstellungsindex: 0x00000001\nAktueller Gleichstromeinstellungsindex: 0x00000002')).toEqual({ ac: 1, dc: 2 })
    expect(parseLidAction('nothing')).toBeNull()
    expect(parseWindowsBattery('85 2\r\n')).toEqual({ pct: 85, charging: true })
    expect(parseWindowsBattery('15 1')).toEqual({ pct: 15, charging: false })
    expect(parseWindowsBattery('')).toBeNull()
  })

  test('held: the lid does nothing; released: what it was comes back', async () => {
    const f = file()
    const p = powercfg(1, 1)
    const sw = lidActionSwitch(p.run, f)
    expect(await sw.allowed()).toBe(true)
    expect(await sw.set(true)).toBe(true)
    expect([p.state.ac, p.state.dc]).toEqual([0, 0])
    expect(p.state.calls.at(-1)).toBe('/setactive SCHEME_CURRENT')
    expect(await sw.set(false)).toBe(true)
    expect([p.state.ac, p.state.dc]).toEqual([1, 1])
    expect(existsSync(f)).toBe(false)
  })

  test('a crash while holding: a new switch still puts the values back, and holding twice keeps the first values', async () => {
    const f = file()
    const p = powercfg(1, 2)
    await lidActionSwitch(p.run, f).set(true)
    const again = lidActionSwitch(p.run, f)
    expect(await again.set(true)).toBe(true) // would otherwise save the 0s as the values to restore
    expect(again.setNow(false)).toBe(true)
    expect([p.state.ac, p.state.dc]).toEqual([1, 2])
  })

  test('a lid that already does nothing is left as it is', async () => {
    const f = file()
    const p = powercfg(0, 0)
    const sw = lidActionSwitch(p.run, f)
    expect(await sw.set(true)).toBe(true)
    expect(existsSync(f)).toBe(false)
    expect(p.state.calls).toEqual(['/query SCHEME_CURRENT SUB_BUTTONS LIDACTION'])
    expect(await sw.set(false)).toBe(true)
    expect(p.state.calls).toHaveLength(1)
  })

  test('a PC that refuses: nothing is held, and nothing is saved', async () => {
    const f = file()
    const sw = lidActionSwitch(powercfg(1, 1, { refuse: true }).run, f)
    expect(await sw.allowed()).toBe(false)
    expect(await sw.set(true)).toBe(false)
    expect(existsSync(f)).toBe(false)
  })

  test('PowerControl: the PC can hold the lid like a Mac, with its own wording when it cannot', async () => {
    const sys = new FakePower('wsl')
    const sleep = new FakeSleepSwitch(sys)
    const mk = () => {
      const store = new Store(':memory:')
      const awake = new LidAwake({ system: sys, sleep, store, now: () => 1_000_000, log: () => {} })
      let config: Config = { ...DEFAULT_CONFIG }
      return { config: () => config, power: new PowerControl({ system: sys, store, runner: { paused: false } as Runner, config: () => config, saveConfig: c => (config = c), notify: () => {}, now: () => 1_000_000, log: () => {}, lid: { awake, sleep } }) }
    }
    const ok = mk()
    expect((await ok.power.lidClosed(true)).ok).toBe(true)
    expect(ok.config().keepAwakeLidClosed).toBe(true)
    expect((await ok.power.status()).lidClosed).toEqual({ on: true, ready: true, holding: false, note: null })
    sleep.allowedNow = false
    const no = mk()
    expect(await no.power.lidClosed(true)).toMatchObject({ ok: false })
    expect((await no.power.lidClosed(true)).text).toContain('When I close the lid: Do nothing')
  })

  test('not set up: the person is told once, and it is tried again only now and then', async () => {
    const sys = new FakePower('mac')
    const sleep = new FakeSleepSwitch(sys)
    sleep.allowedNow = false
    let now = 1_000_000
    let told = 0
    let attempts = 0
    const counting = { allowed: () => sleep.allowed(), set: (off: boolean) => (attempts++, sleep.set(off)), setNow: (off: boolean) => sleep.setNow(off) }
    const awake = new LidAwake({ system: sys, sleep: counting, store: new Store(':memory:'), now: () => now, log: () => {}, needsSetup: () => told++ })
    await awake.tick(true)
    expect(told).toBe(1)
    expect(attempts).toBe(1)
    now += 61_000
    await awake.tick(true)
    expect(attempts).toBe(1) // 5 minutes between tries, not 1
    now += 5 * 60_000
    await awake.tick(true)
    expect(attempts).toBe(2)
    expect(told).toBe(1)
  })
})

describe('always reachable', () => {
  test('awake whenever it’s plugged in, with nothing running; on battery it sleeps as usual', async () => {
    const t = control({ kind: 'linux', canInhibitLid: true })
    expect((await t.power.status()).reach).toEqual({ on: false, plugged: null, holding: false, note: null })
    const r = await t.power.alwaysReachable(true)
    expect(r).toEqual({ ok: true, text: 'The computer stays awake whenever it’s plugged in, tasks or not, so you can always reach it.' })
    expect(t.config().alwaysReachable).toBe(true)
    expect(t.power.reachable()).toBe(true)
    expect((await t.power.status()).reach).toEqual({ on: true, plugged: true, holding: true, note: null })

    t.sys.batteryNow = { pct: 80, charging: false }
    await t.power.tick() // looked a moment ago
    expect(t.power.reachable()).toBe(true)
    t.advance(15_000)
    await t.power.tick()
    expect(t.power.reachable()).toBe(false)
    expect((await t.power.status()).reach).toMatchObject({ on: true, plugged: false, holding: false })

    t.sys.batteryNow = { pct: 80, charging: true }
    t.advance(15_000)
    await t.power.tick()
    expect(t.power.reachable()).toBe(true)

    expect((await t.power.alwaysReachable(false)).text).toBe('The computer sleeps as usual again when nothing needs it.')
    expect(t.power.reachable()).toBe(false)
  })

  test('turned on while on battery says so; a computer without a battery is always plugged in', async () => {
    const t = control({ kind: 'mac' })
    t.sys.batteryNow = { pct: 50, charging: false }
    expect((await t.power.alwaysReachable(true)).text).toContain('It’s on battery now')
    expect(t.power.reachable()).toBe(false)
    const desktop = control({ kind: 'mac' })
    desktop.sys.batteryNow = null
    expect((await desktop.power.alwaysReachable(true)).text).not.toContain('lid')
    expect(desktop.power.reachable()).toBe(true)
  })

  test('a system that won’t say whether it’s plugged in: what was known stays', async () => {
    const t = control({ kind: 'wsl' })
    await t.power.alwaysReachable(true)
    t.sys.pluggedIn = async () => null
    t.advance(60_000)
    await t.power.tick()
    expect(t.power.reachable()).toBe(true)
  })

  test('what a closed lid still needs: the Mac’s password, Windows’ settings, or KDE’s', async () => {
    const note = async (o: Parameters<typeof control>[0]) => {
      const t = control(o)
      const r = await t.power.alwaysReachable(true)
      const { note } = (await t.power.status()).reach!
      if (note) expect(r.text).toContain(note)
      return note
    }
    expect(await note({ kind: 'mac' })).toContain('cq awake always on')
    expect(await note({ kind: 'wsl' })).toContain('When I close the lid: Do nothing')
    expect(await note({ kind: 'linux', canInhibitLid: true, lidDesktop: 'KDE' })).toContain('KDE decides what closing the lid does')
    expect(await note({ kind: 'linux', canInhibitLid: true })).toBeNull()
  })

  test('Linux with nobody logged in refuses: it doesn’t claim to be awake, and says what to do', async () => {
    let refused = false
    const t = control({ kind: 'linux', canInhibitLid: true, refused: () => refused })
    await t.power.alwaysReachable(true)
    expect((await t.power.status()).reach).toMatchObject({ holding: true, note: null })
    refused = true
    expect((await t.power.status()).reach).toMatchObject({ on: true, holding: false, note: expect.stringContaining('Log in there') })
  })

  test('Linux without systemd: it says it can’t, and doesn’t offer it', async () => {
    const t = control({ kind: 'linux', canInhibitLid: false })
    expect((await t.power.alwaysReachable(true)).ok).toBe(false)
    expect(t.config().alwaysReachable).toBe(false)
    expect((await t.power.status()).reach).toBeUndefined()
  })

  test('told to sleep, it sleeps: nothing holds it, and it’s reachable again once awake', async () => {
    let letGo = 0
    const t = control({ kind: 'linux', canInhibitLid: true, letGo: () => letGo++ })
    await t.power.alwaysReachable(true)
    await t.power.sleepNow({ by: 'iPhone' })
    expect(t.power.leaving).toBe(true)
    t.later.forEach(run => run())
    await Bun.sleep(5)
    expect([letGo, t.sys.slept, t.power.leaving]).toEqual([1, 1, false])
    expect(t.config().alwaysReachable).toBe(true)
    expect(t.power.reachable()).toBe(true)
  })

  test('it ends sleeping when the queue is done; the other switches say it still keeps it awake', async () => {
    const t = control({ kind: 'linux', canInhibitLid: true })
    await t.power.sleepWhenDone({ on: true, by: 'iPhone' })
    expect((await t.power.alwaysReachable(true)).text).toContain('no longer sleeps when the queue is done')
    expect((await t.power.status()).sleepWhenDone.on).toBe(false)
    expect(t.power.keepAwake(false).text).toContain('Always reachable is on')
    expect((await t.power.lidClosed(false)).text).toContain('Always reachable is on')
  })

  test('macOS and Windows: whether it’s plugged in, from what they print', () => {
    expect(macPluggedIn("Now drawing from 'AC Power'\n -InternalBattery-0 (id=1)\t100%; charged;")).toBe(true)
    expect(macPluggedIn("Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1)\t80%; discharging;")).toBe(false)
    expect(macPluggedIn('')).toBeNull()
    expect([windowsPluggedIn('none\r\n'), windowsPluggedIn('85 2'), windowsPluggedIn('85 1'), windowsPluggedIn('')]).toEqual([true, true, false, null])
  })

  test('Linux: chargers and batteries of any name, and not a mouse’s', () => {
    const supplies = (o: Record<string, Record<string, string>>) => {
      const dir = mkdtempSync(join(tmpdir(), 'cq-supply-'))
      for (const [name, files] of Object.entries(o)) {
        mkdirSync(join(dir, name))
        for (const [file, text] of Object.entries(files)) writeFileSync(join(dir, name, file), `${text}\n`)
      }
      return dir
    }
    const battery = (status: string) => ({ type: 'Battery', status, capacity: '64' })
    const mains = (online: string) => ({ type: 'Mains', online })
    expect(linuxPluggedIn(supplies({ AC: mains('1'), BAT1: battery('Not charging') }))).toBe(true)
    expect(linuxPluggedIn(supplies({ ADP1: mains('0'), BAT1: battery('Discharging') }))).toBe(false)
    expect(linuxPluggedIn(supplies({ AC: mains('0'), BAT0: battery('Full') }))).toBe(false) // just pulled out
    expect(linuxPluggedIn(supplies({ AC: mains('0'), ucsi: { type: 'USB', online: '1' }, BAT0: battery('Discharging') }))).toBe(true)
    expect(linuxPluggedIn(supplies({ BAT0: battery('Discharging') }))).toBe(false)
    expect(linuxPluggedIn(supplies({ mouse: { ...battery('Discharging'), scope: 'Device' } }))).toBe(true)
    expect(linuxPluggedIn('/nowhere')).toBe(true)
    expect(linuxBattery(supplies({ BAT1: battery('Discharging') }))).toEqual({ pct: 64, charging: false })
    expect(linuxBattery(supplies({ mouse: { ...battery('Discharging'), scope: 'Device' } }))).toBeNull()
  })
})

test.skipIf(process.platform !== 'linux')('Linux: the lock on the lid switch is waited for, and a refused one is told', async () => {
  const lock = (script: string) => new KeepAwake({ desktop: null, command: () => ['sh', '-c', script] })
  const held = lock('sleep 0.1; echo held; sleep 30')
  expect(await held.lidLock()).toBe(true)
  await held.release()
  expect(held.holding).toBe(false)
  expect(await lock('exit 1').lidLock()).toBe(false)
})

test('turning the lid off leaves it held while always reachable needs it', async () => {
  const sys = new FakePower('mac')
  const sleep = new FakeSleepSwitch(sys)
  const awake = new LidAwake({ system: sys, sleep, store: new Store(':memory:'), now: () => 1_000_000, log: () => {} })
  let config: Config = { ...DEFAULT_CONFIG, keepAwakeLidClosed: true, alwaysReachable: true }
  const power = new PowerControl({ system: sys, store: new Store(':memory:'), runner: { paused: false } as Runner, config: () => config, saveConfig: c => (config = c), notify: () => {}, now: () => 1_000_000, log: () => {}, lid: { awake, sleep } })
  await awake.tick(true)
  await power.lidClosed(false)
  expect([config.keepAwakeLidClosed, awake.holds, sleep.calls]).toEqual([false, true, [true]])
})

test.skipIf(process.platform === 'win32')('what keeps it awake is started again when it ends by itself, but not at once', async () => {
  let now = 0
  let started = 0
  const logs: string[] = []
  const desktop: boolean[] = []
  let argv = ['sh', '-c', 'exit 1']
  const awake = new KeepAwake({ log: l => logs.push(l), now: () => now, desktop: { set: on => void desktop.push(on) }, command: () => (started++, argv) })
  awake.set(true)
  for (let i = 0; i < 100 && awake.holding; i++) await Bun.sleep(10)
  expect([awake.holding, awake.refused]).toEqual([false, true])
  awake.set(true)
  expect(started).toBe(1)
  now = 30_000
  argv = ['sleep', '30']
  awake.set(true)
  expect([started, awake.holding]).toEqual([2, true])
  awake.set(false)
  await Bun.sleep(30)
  expect(awake.refused).toBe(false)
  // Let go of on purpose: nothing to report, and it may start again right away.
  expect(logs).toHaveLength(1)
  awake.set(true)
  expect(started).toBe(3)
  awake.set(false)
  expect(desktop).toEqual([true, true, true, false, true, false])
})

// The system's own answers, on whatever runs the tests: staying awake for a moment is all it does.
test.skipIf(!powerSystem() || process.platform === 'linux')('this system says whether it’s plugged in, and holds itself awake', async () => {
  expect(typeof (await powerSystem()!.pluggedIn())).toBe('boolean')
  const awake = new KeepAwake()
  awake.set(true)
  await Bun.sleep(3000)
  expect([awake.holding, awake.refused]).toEqual([true, false])
  awake.set(false)
  expect(awake.holding).toBe(false)
}, 60_000)
