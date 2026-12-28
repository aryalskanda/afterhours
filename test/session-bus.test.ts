// The desktop's own lock on Linux, against a pretend session bus that reads the real bytes.

import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { decodeReply, DesktopAwake, encodeCall, lidDesktop, sessionBusPath } from '../src/platform/session-bus'

interface Heard {
  serial: number
  path: string
  member: string
  to: string
  args: (string | number)[]
}

/** Reads a method call the way a bus does. */
function readCall(b: Buffer): { call: Heard; length: number } | null {
  if (b.length < 16) return null
  const pad = (n: number, to: number) => Math.ceil(n / to) * to
  const end = 16 + b.readUInt32LE(12)
  const body = pad(end, 8)
  const length = body + b.readUInt32LE(4)
  if (b.length < length) return null
  const fields: Record<number, string> = {}
  for (let at = 16; at < end; ) {
    at = pad(at, 8)
    const code = b[at]!
    const g = b[at + 2] === 0x67
    at += 4
    const n = g ? b[at]! : b.readUInt32LE(at)
    at += g ? 1 : 4
    fields[code] = b.toString('utf8', at, at + n)
    at += n + 1
  }
  const args: (string | number)[] = []
  let at = body
  for (const type of fields[8] ?? '') {
    at = body + pad(at - body, 4)
    const n = b.readUInt32LE(at)
    at += 4
    if (type === 'u') args.push(n)
    else {
      args.push(b.toString('utf8', at, at + n))
      at += n + 1
    }
  }
  return { call: { serial: b.readUInt32LE(8), path: fields[1]!, member: fields[3]!, to: fields[6]!, args }, length }
}

/** An answer or an error, as a bus sends it, with one string or number in it. */
function answer(to: number, value: string | number | null, error?: string): Buffer {
  const fields: number[] = []
  const u32 = (out: number[], n: number) => out.push(n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255)
  const align = (out: number[], n: number) => {
    while (out.length % n) out.push(0)
  }
  fields.push(5, 1, 0x75, 0)
  u32(fields, to)
  if (error) {
    align(fields, 8)
    fields.push(4, 1, 0x73, 0)
    u32(fields, error.length)
    fields.push(...Buffer.from(error), 0)
  }
  const body: number[] = []
  if (value !== null) {
    align(fields, 8)
    fields.push(8, 1, 0x67, 0, 1, typeof value === 'number' ? 0x75 : 0x73, 0)
    u32(body, typeof value === 'number' ? value : value.length)
    if (typeof value === 'string') body.push(...Buffer.from(value), 0)
  }
  const head: number[] = [0x6c, error ? 3 : 2, 1, 1]
  u32(head, body.length)
  u32(head, 7)
  u32(head, fields.length)
  const all = [...head, ...fields]
  align(all, 8)
  return Buffer.from([...all, ...body])
}

const cleanup: (() => void)[] = []
afterEach(() => cleanup.splice(0).forEach(f => f()))

function bus(owners: Record<string, string>, o: { refuse?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'cq-bus-'))
  const path = join(dir, 'bus')
  const heard: Heard[] = []
  let open = 0
  const server = Bun.listen<{ input: Buffer; in: boolean }>({
    unix: path,
    socket: {
      open(s) {
        s.data = { input: Buffer.alloc(0), in: false }
        open++
      },
      close() {
        open--
      },
      data(s, data) {
        s.data.input = Buffer.concat([s.data.input, data])
        if (!s.data.in) {
          const begin = s.data.input.indexOf('BEGIN\r\n')
          if (begin < 0) return void s.write(o.refuse ? 'REJECTED EXTERNAL\r\n' : 'OK 1234\r\n')
          s.data.in = true
          s.data.input = s.data.input.subarray(begin + 7)
        }
        for (let m = readCall(s.data.input); m; m = readCall(s.data.input)) {
          s.data.input = s.data.input.subarray(m.length)
          const { call } = m
          heard.push(call)
          if (call.member === 'Hello') s.write(answer(call.serial, ':1.9'))
          else if (call.member === 'GetNameOwner') {
            const who = owners[String(call.args[0])]
            // In two pieces, as a socket may deliver it.
            const bytes = who ? answer(call.serial, who) : answer(call.serial, 'nobody', 'org.freedesktop.DBus.Error.NameHasNoOwner')
            s.write(bytes.subarray(0, 10))
            setTimeout(() => s.write(bytes.subarray(10)), 5)
          } else s.write(answer(call.serial, 42))
        }
      },
    },
  })
  cleanup.push(() => {
    server.stop(true)
    rmSync(dir, { recursive: true, force: true })
  })
  return { path, heard, locks: () => heard.filter(c => c.member === 'Inhibit'), open: () => open }
}

async function until(ok: () => boolean) {
  for (let i = 0; i < 200 && !ok(); i++) await Bun.sleep(10)
  expect(ok()).toBe(true)
}

test('where the session bus is: what the environment says, else systemd’s own place', () => {
  expect(sessionBusPath({ DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' })).toBe('/run/user/1000/bus')
  expect(sessionBusPath({ DBUS_SESSION_BUS_ADDRESS: 'unix:path=/tmp/dbus-a%20b,guid=12' })).toBe('/tmp/dbus-a b')
  expect(sessionBusPath({ DBUS_SESSION_BUS_ADDRESS: 'unix:abstract=/tmp/x', XDG_RUNTIME_DIR: '/nowhere' })).toBeNull()
})

test('a call is written as D-Bus wants it, and an answer read whole or not at all', () => {
  const c = encodeCall(3, { to: 'a.b', path: '/a', iface: 'a.b', member: 'Go', sig: 'susu', args: ['hé', 7, 'x', 4] })
  expect(readCall(c)).toEqual({ call: { serial: 3, path: '/a', member: 'Go', to: 'a.b', args: ['hé', 7, 'x', 4] }, length: c.length })
  const a = answer(3, ':1.20')
  expect(decodeReply(a.subarray(0, a.length - 1))).toBeNull()
  expect(decodeReply(a)).toEqual({ reply: { to: 3, error: null, value: ':1.20' }, length: a.length })
  expect(decodeReply(answer(4, 'no', 'x.Failed'))!.reply).toMatchObject({ to: 4, error: 'x.Failed' })
})

describe.skipIf(process.platform === 'win32')('the desktop’s own lock', () => {
  test('GNOME: held against suspending only, so the screen still locks; gone as soon as it’s let go', async () => {
    const b = bus({ 'org.gnome.SessionManager': ':1.5' })
    const lock = new DesktopAwake({ who: 'Afterhours', why: 'because', path: () => b.path })
    cleanup.push(() => lock.set(false))
    lock.set(true)
    await until(() => lock.holding.length === 1)
    expect(b.locks()).toMatchObject([{ to: 'org.gnome.SessionManager', path: '/org/gnome/SessionManager', args: ['Afterhours', 0, 'because', 4] }])
    lock.set(true) // every few seconds: one lock is enough
    await Bun.sleep(30)
    expect(b.locks()).toHaveLength(1)
    lock.set(false)
    expect(lock.holding).toEqual([])
    await until(() => b.open() === 0)
  })

  test('a desktop that starts later, or again, gets the lock too', async () => {
    const owners: Record<string, string> = {}
    const b = bus(owners)
    let now = 0
    const lock = new DesktopAwake({ who: 'Afterhours', why: 'because', path: () => b.path, now: () => now })
    cleanup.push(() => lock.set(false))
    const look = async () => {
      const before = b.heard.length
      now += 61_000
      lock.set(true)
      await until(() => b.heard.length > before)
      await Bun.sleep(60)
    }
    await look()
    expect(b.locks()).toHaveLength(0)
    owners['org.freedesktop.PowerManagement'] = ':1.7'
    await look()
    expect(b.locks()).toMatchObject([{ to: 'org.freedesktop.PowerManagement', args: ['Afterhours', 'because'] }])
    await look()
    expect(b.locks()).toHaveLength(1)
    owners['org.freedesktop.PowerManagement'] = ':1.8'
    await look()
    expect(b.locks()).toHaveLength(2)
  })

  test('no desktop, or a bus that refuses: nothing held, nothing thrown', async () => {
    const b = bus({ 'org.gnome.SessionManager': ':1.5' }, { refuse: true })
    for (const path of [null, '/nowhere/bus', b.path]) {
      const lock = new DesktopAwake({ who: 'Afterhours', why: 'because', path: () => path })
      lock.set(true)
      await Bun.sleep(50)
      expect(lock.holding).toEqual([])
      lock.set(false)
    }
    expect(b.locks()).toEqual([])
  })

  test('KDE, Xfce and Cinnamon handle the lid themselves; GNOME leaves it to systemd', async () => {
    expect(await lidDesktop(bus({ 'org.kde.Solid.PowerManagement': ':1.3' }).path)).toBe('KDE')
    expect(await lidDesktop(bus({ 'org.xfce.PowerManager': ':1.3' }).path)).toBe('Xfce')
    expect(await lidDesktop(bus({ 'org.gnome.SessionManager': ':1.3' }).path)).toBeNull()
    expect(await lidDesktop(null)).toBeNull()
  })
})
