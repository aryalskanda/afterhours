// The lid on a Linux desktop that handles it itself: its setting, changed while needed and put back,
// against pretend gsettings, xfconf-query and kwriteconfig. And the rule for when nobody is logged in.

import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { offerRule } from '../src/cli/awake'
import { putLidBack } from '../src/cli/install'
import { LidAwake } from '../src/daemon/awake'
import { Store } from '../src/daemon/store'
import { DesktopLid, lidShut, polkitRule, polkitVersion, type LidDeps } from '../src/platform/linux-lid'
import { displayIn } from '../src/platform/os'
import { atTerminal, FakePower } from './fakes'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const CINNAMON = ['lid-close-ac-action', 'lid-close-battery-action']
const LOGIND = '/xfce4-power-manager/logind-handle-lid-switch'

/** A computer with that desktop, its settings (by key), and the tools that change them. */
function computer(desktop: string | null, settings: Record<string, string> = {}, o: { tools?: string[]; plasma5?: boolean; forgets?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'cq-lid-'))
  dirs.push(dir)
  const now = { desktop, settings: { ...settings }, refuses: false, gone: false, locks: true, did: [] as string[], reloads: 0, logs: [] as string[] }
  const tools = o.tools ?? ['gsettings', 'xfconf-query', 'kreadconfig6', 'kwriteconfig6']
  const write = (key: string, value: string | null) => {
    now.did.push(value === null ? `${key} unset` : `${key} ${value}`)
    if (now.refuses) return { code: 1, out: '' }
    if (!o.forgets) {
      if (value === null) delete now.settings[key]
      else now.settings[key] = value
    }
    return { code: 0, out: '' }
  }
  const run = (argv: string[]) => {
    const [tool, verb] = argv
    const after = (flag: string) => argv[argv.indexOf(flag) + 1]!
    if (now.gone) return { code: 1, out: '', err: 'Failed to connect' }
    if (tool === 'busctl') return now.reloads++, { code: 0, out: '' }
    if (tool === 'gsettings') {
      const key = argv[3]!
      if (verb === 'get') return key in now.settings ? { code: 0, out: `${now.settings[key]}\n` } : { code: 1, out: '' }
      return write(key, verb === 'set' ? argv[4]! : "'suspend'")
    }
    if (tool === 'xfconf-query') {
      const key = after('-p')
      if (argv.includes('-r')) return write(key, null)
      if (argv.includes('-s')) return write(key, after('-s'))
      return key in now.settings ? { code: 0, out: `${now.settings[key]}\n` } : { code: 1, out: '', err: `Property "${key}" does not exist on channel` }
    }
    const key = `${after('--file')} ${after('--group')} ${after('--key')}`
    if (tool!.startsWith('kreadconfig')) return { code: 0, out: `${now.settings[key] ?? after('--default')}\n` }
    return write(key, argv.includes('--delete') ? null : argv.at(-1)!)
  }
  const deps: LidDeps = { run, has: tool => tools.includes(tool), plasma5: () => o.plasma5 ?? false, desktop: async () => now.desktop, stateFile: join(dir, 'lid.json'), lock: async () => (now.did.push('lock'), now.locks), settle: () => void now.did.push('settle'), log: line => now.logs.push(line) }
  return { now, deps, lid: new DesktopLid(deps), saved: () => existsSync(deps.stateFile) }
}

describe('a desktop that handles the lid itself', () => {
  test('Cinnamon and MATE do nothing while it holds, then what they did before', async () => {
    for (const [desktop, keys] of [['Cinnamon', CINNAMON], ['MATE', ['button-lid-ac', 'button-lid-battery']]] as const) {
      const before = { [keys[0]!]: "'blank'", [keys[1]!]: "'suspend'" }
      const t = computer(desktop, before)
      expect(await t.lid.blocked()).toBeNull()
      expect(await t.lid.set(true)).toBe(true)
      expect(t.now.settings).toEqual({ [keys[0]!]: "'nothing'", [keys[1]!]: "'nothing'" })
      expect(await t.lid.set(false)).toBe(true)
      expect(t.now.settings).toEqual(before)
      expect(t.saved()).toBe(false)
      // It won't look at a lid that's closed already: on battery it would have slept, plugged in not.
      expect([t.lid.leftAwake(true), t.lid.leftAwake(false)]).toEqual([false, true])
    }
  })

  test('Xfce leaves the lid to the system, where our lock counts; never set goes back to never set', async () => {
    const t = computer('Xfce', { '/xfce4-power-manager/lid-action-on-battery': '1' })
    await t.lid.set(true)
    expect(t.now.settings[LOGIND]).toBe('true')
    t.lid.setNow(false)
    expect(LOGIND in t.now.settings).toBe(false)
    expect([t.lid.leftAwake(true), t.lid.leftAwake(false)]).toEqual([false, true])
  })

  test('KDE turns the screen off instead, and reads its settings again each time', async () => {
    const t = computer('KDE', { 'powerdevilrc AC LidAction': '0' })
    await t.lid.set(true)
    expect(t.now.settings).toEqual({ 'powerdevilrc AC LidAction': '64', 'powerdevilrc Battery LidAction': '64', 'powerdevilrc LowBattery LidAction': '64' })
    expect(t.now.reloads).toBe(1)
    t.lid.setNow(false)
    expect(t.now.settings).toEqual({ 'powerdevilrc AC LidAction': '0' })
    expect(t.now.reloads).toBe(2)
    expect([t.lid.leftAwake(true), t.lid.leftAwake(false)]).toEqual([false, true])
  })

  test('Plasma 5 has a file of its own, which isn’t made on a newer one', async () => {
    const files = async (tools: string[], plasma5: boolean) => {
      const t = computer('KDE', {}, { tools: tools.flatMap(v => [`kreadconfig${v}`, `kwriteconfig${v}`]), plasma5 })
      await t.lid.set(true)
      return [...new Set(Object.keys(t.now.settings).map(k => k.split(' ')[0]))]
    }
    expect(await files(['5'], false)).toEqual(['powermanagementprofilesrc'])
    expect(await files(['5', '6'], false)).toEqual(['powerdevilrc'])
    expect(await files(['5', '6'], true)).toEqual(['powerdevilrc', 'powermanagementprofilesrc'])
  })

  test('after a crash the values from before are still the ones put back', async () => {
    const before = { [CINNAMON[0]!]: "'suspend'", [CINNAMON[1]!]: "'hibernate'" }
    const t = computer('Cinnamon', before)
    await t.lid.set(true)
    const next = new DesktopLid(t.deps)
    await next.set(true)
    await next.again()
    next.setNow(false)
    expect(t.now.settings).toEqual(before)
  })

  test('what you change meanwhile stays, and one that does nothing already is left alone', async () => {
    const t = computer('Cinnamon', { [CINNAMON[0]!]: "'suspend'", [CINNAMON[1]!]: "'suspend'" })
    await t.lid.set(true)
    t.now.settings[CINNAMON[0]!] = "'blank'"
    t.lid.setNow(false)
    expect(t.now.settings).toEqual({ [CINNAMON[0]!]: "'blank'", [CINNAMON[1]!]: "'suspend'" })
    const quiet = computer('Cinnamon', { [CINNAMON[0]!]: "'nothing'", [CINNAMON[1]!]: "'nothing'" })
    await quiet.lid.set(true)
    expect(quiet.saved()).toBe(false)
    quiet.lid.setNow(false)
    expect(quiet.now.settings).toEqual({ [CINNAMON[0]!]: "'nothing'", [CINNAMON[1]!]: "'nothing'" })
    expect(quiet.lid.leftAwake(false)).toBe(false)
  })

  test('couldn’t be put back: tried again the next time', async () => {
    const t = computer('Cinnamon', { [CINNAMON[0]!]: "'suspend'", [CINNAMON[1]!]: "'suspend'" })
    await t.lid.set(true)
    // The desktop is going away: a setting that can't be read isn't one you changed.
    for (const how of ['refuses', 'gone'] as const) {
      t.now[how] = true
      expect([t.lid.setNow(false), t.saved(), t.lid.holding]).toEqual([false, true, false])
      t.now[how] = false
    }
    expect(new DesktopLid({ ...t.deps, has: () => false }).setNow(false)).toBe(false)
    expect(t.lid.setNow(false)).toBe(true)
    expect(t.saved()).toBe(false)
    expect(t.now.settings[CINNAMON[0]!]).toBe("'suspend'")
  })

  test('went back only in part: the next hold sets it whole again, and the values from before stay', async () => {
    const before = { [CINNAMON[0]!]: "'suspend'", [CINNAMON[1]!]: "'hibernate'" }
    const t = computer('Cinnamon', before)
    await t.lid.set(true)
    t.now.gone = true
    t.lid.setNow(false)
    t.now.gone = false
    t.now.settings[CINNAMON[0]!] = "'suspend'"
    await t.lid.set(true)
    expect(t.now.settings).toEqual({ [CINNAMON[0]!]: "'nothing'", [CINNAMON[1]!]: "'nothing'" })
    // While it holds, one you set yourself is yours.
    t.now.settings[CINNAMON[0]!] = "'suspend'"
    await t.lid.again()
    expect(t.now.settings[CINNAMON[0]!]).toBe("'suspend'")
    t.lid.setNow(false)
    expect(t.now.settings).toEqual(before)
  })

  test('the lock is there before the setting changes, and until Xfce has the lid back', async () => {
    const t = computer('Xfce')
    await t.lid.set(true)
    expect(t.lid.holding).toBe(true)
    t.lid.setNow(false)
    expect(t.now.did).toEqual(['lock', `${LOGIND} true`, `${LOGIND} unset`, 'settle'])
    expect(t.lid.holding).toBe(false)
    // Refused: then Xfce keeps the lid, as nothing else would hold it.
    const refused = computer('Xfce')
    refused.now.locks = false
    await refused.lid.set(true)
    expect(refused.now.settings).toEqual({})
    refused.now.locks = true
    await refused.lid.again()
    expect(refused.now.settings[LOGIND]).toBe('true')
  })

  test('a closed laptop sleeps after only as your own setting has it, however many tries putting it back took', async () => {
    const both = async (settings: Record<string, string>, half = false) => {
      const t = computer('KDE', settings)
      await t.lid.set(true)
      if (half) {
        t.now.gone = true
        t.lid.setNow(false)
        t.now.gone = false
        delete t.now.settings['powerdevilrc AC LidAction']
      }
      expect(t.lid.setNow(false)).toBe(true)
      return [t.lid.leftAwake(true), t.lid.leftAwake(false)]
    }
    expect(await both({})).toEqual([true, true])
    expect(await both({}, true)).toEqual([true, true])
    // The one for a battery nearly empty has no say in it.
    expect(await both({ 'powerdevilrc Battery LidAction': '0' })).toEqual([true, false])
    expect(await both({ 'powerdevilrc AC LidAction': '64' })).toEqual([false, true])
  })

  test('one that couldn’t be changed or put back is tried again, and said until it works', async () => {
    const t = computer('Cinnamon', { [CINNAMON[0]!]: "'suspend'", [CINNAMON[1]!]: "'suspend'" })
    await t.lid.set(true)
    t.now.gone = true
    t.lid.setNow(false)
    await t.lid.set(true)
    expect(await t.lid.blocked()).toBe('Cinnamon')
    t.now.gone = false
    t.now.settings[CINNAMON[1]!] = "'suspend'"
    await t.lid.again()
    expect([await t.lid.blocked(), t.now.settings[CINNAMON[1]!]]).toEqual([null, "'nothing'"])
  })

  test('a full disk: nothing changes that couldn’t be put back', async () => {
    const before = { [CINNAMON[0]!]: "'suspend'", [CINNAMON[1]!]: "'suspend'" }
    const t = computer('Cinnamon', before)
    writeFileSync(t.deps.stateFile, '')
    const lid = new DesktopLid({ ...t.deps, stateFile: join(t.deps.stateFile, 'in-a-file') })
    expect(await lid.set(true)).toBe(true)
    expect(t.now.settings).toEqual(before)
    expect(await lid.blocked()).toBe('Cinnamon')
  })

  test('says which desktop it can’t change, once, and still holds the lock', async () => {
    const lxqt = computer('LXQt')
    expect(await lxqt.lid.blocked()).toBe('LXQt')
    expect(await computer('Cinnamon', {}, { tools: [] }).lid.blocked()).toBe('Cinnamon')
    // gsettings without its storage says it worked, and forgets it.
    const t = computer('Cinnamon', { [CINNAMON[0]!]: "'suspend'", [CINNAMON[1]!]: "'suspend'" }, { forgets: true })
    expect(await t.lid.set(true)).toBe(true)
    await t.lid.again()
    expect(await t.lid.blocked()).toBe('Cinnamon')
    expect(t.now.logs).toHaveLength(1)
    expect(t.saved()).toBe(false)
  })

  test('GNOME, or no desktop: the lock is all it takes; one that comes later is seen to', async () => {
    const t = computer(null, { [CINNAMON[0]!]: "'suspend'", [CINNAMON[1]!]: "'suspend'" })
    expect(await t.lid.set(true)).toBe(true)
    expect([await t.lid.blocked(), t.saved()]).toEqual([null, false])
    t.now.desktop = 'Cinnamon'
    await t.lid.again()
    expect(t.now.settings[CINNAMON[0]!]).toBe("'nothing'")
    // Logged out meanwhile: kept, and put back all the same.
    t.now.desktop = null
    await t.lid.again()
    t.lid.setNow(false)
    expect(t.now.settings[CINNAMON[0]!]).toBe("'suspend'")
  })

  test('a file that isn’t whole changes nothing', () => {
    const t = computer('Cinnamon', { [CINNAMON[0]!]: "'nothing'" })
    writeFileSync(t.deps.stateFile, '{"desk')
    expect(t.lid.setNow(false)).toBe(true)
    expect(t.now.settings[CINNAMON[0]!]).toBe("'nothing'")
  })
})

test('held and let go by the daemon: a low battery ends it, and then a closed laptop may sleep', async () => {
  const t = computer('Cinnamon', { [CINNAMON[0]!]: "'suspend'", [CINNAMON[1]!]: "'suspend'" })
  const sys = new FakePower('linux')
  let now = 1_000_000
  let released = 0
  const awake = new LidAwake({ system: sys, sleep: t.lid, store: new Store(':memory:'), now: () => now, log: () => {}, released: () => released++ })
  await awake.tick(true)
  expect([awake.holds, t.now.settings[CINNAMON[0]!]]).toEqual([true, "'nothing'"])
  sys.batteryNow = { pct: 19, charging: false }
  now += 61_000
  await awake.tick(true)
  expect([awake.holds, t.now.settings[CINNAMON[0]!], released]).toEqual([false, "'suspend'", 1])
  now += 61_000
  await awake.tick(true)
  expect(awake.holds).toBe(false)
  sys.batteryNow = { pct: 19, charging: true }
  now += 61_000
  await awake.tick(true)
  expect(awake.holds).toBe(true)
  // Asked to sleep: that's seen to already.
  await awake.release('it was asked to sleep', 60_000)
  expect(released).toBe(1)
})

test('needed again right after it was let go: held again at once', async () => {
  const t = computer('Cinnamon', { [CINNAMON[0]!]: "'suspend'", [CINNAMON[1]!]: "'suspend'" })
  const awake = new LidAwake({ system: new FakePower('linux'), sleep: t.lid, store: new Store(':memory:'), now: () => 1_000_000, log: () => {} })
  for (const want of [true, false, true]) {
    await awake.tick(want)
    expect(awake.holds).toBe(want)
  }
})

test('let go only once nothing needed it for a while; a failure is tried again a minute later, and said once', async () => {
  const logs: string[] = []
  let now = 1_000_000
  const t = computer('Cinnamon', { [CINNAMON[0]!]: "'suspend'", [CINNAMON[1]!]: "'suspend'" })
  const awake = new LidAwake({ system: new FakePower('linux'), sleep: t.lid, store: new Store(':memory:'), now: () => now, log: l => logs.push(l), graceMs: 10_000 })
  const at = async (ms: number, want: boolean) => {
    now += ms
    await awake.tick(want)
    return awake.holds
  }
  await at(0, true)
  expect([await at(2000, false), await at(8000, false), await at(2000, true), await at(2000, false), await at(9000, false)]).toEqual([true, true, true, true, true])
  t.now.gone = true
  expect([await at(2000, false), await at(2000, false), await at(60_000, false)]).toEqual([true, true, true])
  expect(logs.filter(l => l.includes('couldn\'t turn sleep back on'))).toHaveLength(1)
  t.now.gone = false
  expect(await at(60_000, false)).toBe(false)
  expect(t.saved()).toBe(false)
  // Told to sleep, but it didn't: held again at once.
  await at(2000, true)
  await awake.release('sleeping now', 60_000)
  expect(await at(2000, true)).toBe(false)
  awake.stayedAwake()
  expect(await at(2000, true)).toBe(true)
})

test.skipIf(process.platform === 'darwin')('cq uninstall puts the lid back after a crash', () => {
  const calls: boolean[] = []
  const lid = () => ({ setNow: (off: boolean) => (calls.push(off), false) })
  expect([putLidBack(false, lid), calls.length]).toEqual([true, 0])
  expect([putLidBack(true, lid), calls]).toEqual([false, [false]])
})

test('a lid that’s shut counts only without another screen', () => {
  const says = (closed: boolean, docked: boolean) => lidShut(argv => ({ code: 0, out: `b ${argv.at(-1) === 'LidClosed' ? closed : docked}\n` }))
  expect([says(true, false), says(true, true), says(false, false)]).toEqual([true, false, false])
  expect(lidShut(() => ({ code: 1, out: '' }))).toBe(false)
})

describe('with nobody logged in', () => {
  test('the rule allows one account three things, in the form its polkit reads', () => {
    const rule = polkitRule('ana', '124')
    expect(rule.file).toBe('/etc/polkit-1/rules.d/49-afterhours.rules')
    let decide: ((action: { id: string }, subject: { user: string }) => string | undefined) | undefined
    new Function('polkit', rule.text)({ Result: { YES: 'yes' }, addRule: (f: typeof decide) => (decide = f) })
    const ask = (id: string, user = 'ana') => decide!({ id: `org.freedesktop.login1.${id}` }, { user })
    expect(['inhibit-block-sleep', 'inhibit-handle-lid-switch', 'suspend'].map(id => ask(id))).toEqual(['yes', 'yes', 'yes'])
    expect([ask('power-off'), ask('suspend-ignore-inhibit'), ask('suspend', 'bob')]).toEqual([undefined, undefined, undefined])
    const old = polkitRule('ana', '0.105')
    expect(old.file).toEndWith('afterhours.pkla')
    expect(old.text).toContain('Identity=unix-user:ana\n')
    expect(polkitRule('ana', '0.120').file).toEndWith('.rules')
    expect(() => polkitRule('ana"; x', '124')).toThrow()
    expect(polkitVersion(() => ({ code: 0, out: 'pkaction version 0.105\n' }))).toBe('0.105')
    expect(polkitVersion(() => ({ code: 1, out: '' }))).toBeNull()
  })

  test('it’s offered once, and no is fine', async () => {
    const offer = async (answer: string, o: Parameters<typeof offerRule>[0] = {}) => {
      const noted: string[] = []
      const placed: string[] = []
      const r = await atTerminal([answer], async () =>
        offerRule({ tty: true, there: () => undefined, version: () => '124', sudo: () => true, user: 'ana', place: rule => (placed.push(rule.file), true), note: (what, by) => void noted.push(`${what} ${by ?? ''}`.trim()), ...o }),
      )
      return { ...r, placed, noted: noted.filter(n => n !== 'earlier') }
    }
    const yes = await offer('y')
    expect(yes.placed).toHaveLength(1)
    expect(yes.noted).toEqual(['polkit-rule /etc/polkit-1/rules.d/49-afterhours.rules'])
    const no = await offer('n')
    expect([no.placed, no.noted]).toEqual([[], []])
    expect(no.shown).toContain('while you’re logged in')
    expect((await offer('y', { place: () => false })).noted).toEqual([])
    expect((await offer('y', { there: () => '/etc/polkit-1/rules.d/49-afterhours.rules' })).asked).toEqual([])
    // The rule for an older polkit isn't read after a system update.
    expect((await offer('y', { there: () => '/etc/polkit-1/localauthority/50-local.d/afterhours.pkla' })).placed).toHaveLength(1)
    const again = await offer('', { sure: true })
    expect([again.asked, again.placed.length]).toEqual([[], 1])
    for (const quiet of [{ tty: false }, { version: () => null }, { sudo: () => false }, { user: 'an a' }]) {
      const r = await offer('y', quiet)
      expect([r.asked, r.placed]).toEqual([[], []])
      expect(r.shown).toContain('while you’re logged in')
    }
  })
})

test('the desktop to open windows on, as systemd tells it', () => {
  expect(displayIn("HOME=/home/ana\nDISPLAY=:0\nWAYLAND_DISPLAY=wayland-0\nXAUTHORITY=$'/run/a b'\nXDG_CURRENT_DESKTOP=X-Cinnamon\n")).toEqual({ DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0', XDG_CURRENT_DESKTOP: 'X-Cinnamon' })
  expect(displayIn('')).toEqual({})
})
