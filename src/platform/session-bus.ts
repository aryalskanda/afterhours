// Asking a Linux desktop not to sleep by itself, over the session's D-Bus.
//
// The systemd-inhibit lock (desktop.ts) isn't enough on a desktop: before version 257, logind lets a
// user's own programs sleep the computer through that same user's lock, and the desktop's automatic
// suspend is one of them. The desktops look at locks of their own first, so this takes one there:
// GNOME, Cinnamon and MATE in their session manager, Xfce and others in org.freedesktop.PowerManagement
// (KDE looks at logind's too). The screen still turns off and locks where the desktop keeps the two
// apart, as GNOME does. The lock is tied to this connection: it's gone when this process is.
//
// D-Bus is a small binary protocol over a Unix socket, spoken here just enough for a method call with
// strings and numbers: the tools for it (gdbus, busctl) let go of the lock as soon as they exit.

import type { Socket } from 'bun'
import { existsSync } from 'node:fs'

type Arg = string | number
interface Call {
  to: string
  path: string
  iface: string
  member: string
  /** One letter per argument: `s` a string, `u` a number (32 bits). */
  sig?: string
  args?: Arg[]
}

const CALL_TIMEOUT_MS = 5000

/** The session bus's socket: what the environment says, else where systemd puts it; null when there is none. */
export function sessionBusPath(env: Record<string, string | undefined> = process.env, uid = process.getuid?.()): string | null {
  for (const address of (env.DBUS_SESSION_BUS_ADDRESS ?? '').split(';')) {
    const path = /^unix:(?:.*,)?path=([^,]+)/.exec(address)?.[1]
    if (path) return decodeURIComponent(path)
  }
  const own = `${env.XDG_RUNTIME_DIR ?? `/run/user/${uid}`}/bus`
  return existsSync(own) ? own : null
}

const pad = (n: number, to: number) => Math.ceil(n / to) * to

/** A method call as bytes (little-endian). */
export function encodeCall(serial: number, c: Call): Buffer {
  const out: number[] = []
  const align = (to: number) => {
    while (out.length % to) out.push(0)
  }
  const u32 = (n: number) => {
    align(4)
    out.push(n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255)
  }
  const str = (s: string) => {
    const b = Buffer.from(s)
    u32(b.length)
    out.push(...b, 0)
  }
  const sig = (s: string) => out.push(s.length, ...Buffer.from(s), 0)

  // The body on its own first: its length goes in the header, which ends on a multiple of 8.
  ;(c.args ?? []).forEach((a, i) => (c.sig![i] === 'u' ? u32(Number(a)) : str(String(a))))
  const body = out.splice(0)

  out.push(0x6c, 1, 0, 1) // 'l', a method call, no flags, protocol 1
  u32(body.length)
  u32(serial)
  u32(0) // the fields' length, once known
  const field = (code: number, type: string, value: string) => {
    align(8)
    out.push(code)
    sig(type)
    if (type === 'g') sig(value)
    else str(value)
  }
  field(1, 'o', c.path)
  field(2, 's', c.iface)
  field(3, 's', c.member)
  field(6, 's', c.to)
  if (c.sig) field(8, 'g', c.sig)
  const length = out.length - 16
  align(8)
  const message = Buffer.from([...out, ...body])
  message.writeUInt32LE(length, 12)
  return message
}

export interface Reply {
  /** The call this answers; 0 for anything else (a signal). */
  to: number
  error: string | null
  /** The first value, when it's a string or a number. */
  value: Arg | null
}

/** The first whole message in `b` and how long it is; null while more has to come. */
export function decodeReply(b: Buffer): { reply: Reply; length: number } | null {
  if (b.length < 16) return null
  const little = b[0] === 0x6c
  const u32 = (at: number) => (little ? b.readUInt32LE(at) : b.readUInt32BE(at))
  const fieldsEnd = 16 + u32(12)
  const bodyAt = pad(fieldsEnd, 8)
  const length = bodyAt + u32(4)
  if (b.length < length) return null
  const reply: Reply = { to: 0, error: null, value: null }
  let sig = ''
  for (let at = 16; at < fieldsEnd; ) {
    at = pad(at, 8)
    const code = b[at]!
    const type = String.fromCharCode(b[at + 2]!)
    at += 4 // the code, and the type's signature: a length, one letter, a zero
    if (type === 'g') {
      const text = b.toString('latin1', at + 1, at + 1 + b[at]!)
      if (code === 8) sig = text
      at += b[at]! + 2
      continue
    }
    const n = u32(at)
    if (type === 'u') {
      if (code === 5) reply.to = n
      at += 4
      continue
    }
    if (code === 4) reply.error = b.toString('utf8', at + 4, at + 4 + n)
    at += 4 + n + 1
  }
  // 2 is an answer, 3 an error; a signal answers nothing.
  if (b[1] !== 2 && b[1] !== 3) reply.to = 0
  if (/^[so]/.test(sig)) reply.value = b.toString('utf8', bodyAt + 4, bodyAt + 4 + u32(bodyAt))
  else if (/^[ub]/.test(sig)) reply.value = u32(bodyAt)
  return { reply, length }
}

export class SessionBus {
  private serial = 0
  private input: Buffer = Buffer.alloc(0)
  private readonly waiting = new Map<number, (r: Reply | null) => void>()
  private socket: Socket | null = null
  private greeted: (() => void) | null = null
  closed = false

  /** Connected and signed in, as this user (the socket itself says who that is). */
  static async open(path: string): Promise<SessionBus> {
    const bus = new SessionBus()
    bus.socket = await Bun.connect({
      unix: path,
      socket: {
        data: (_s, data) => bus.read(data),
        close: () => bus.gone(),
        error: () => bus.gone(),
      },
    })
    const ok = new Promise<void>(resolve => (bus.greeted = resolve))
    bus.socket.write(`\0AUTH EXTERNAL ${Buffer.from(String(process.getuid?.() ?? 0)).toString('hex')}\r\n`)
    await Promise.race([ok, Bun.sleep(CALL_TIMEOUT_MS)])
    if (bus.closed || bus.greeted) {
      bus.close()
      throw new Error('the session bus refused the connection')
    }
    bus.socket.write('BEGIN\r\n')
    await bus.call({ ...DBUS, member: 'Hello' })
    return bus
  }

  /** The answer's first value; throws what the other side says went wrong. */
  async call(c: Call): Promise<Arg | null> {
    if (this.closed || !this.socket) throw new Error('the session bus is closed')
    const serial = ++this.serial
    const reply = await new Promise<Reply | null>(resolve => {
      const timer = setTimeout(() => done(null), CALL_TIMEOUT_MS)
      const done = (r: Reply | null) => {
        clearTimeout(timer)
        this.waiting.delete(serial)
        resolve(r)
      }
      this.waiting.set(serial, done)
      this.socket!.write(encodeCall(serial, c))
    })
    if (!reply) throw new Error(`${c.member}: no answer`)
    if (reply.error) throw new Error(`${c.member}: ${reply.error}`)
    return reply.value
  }

  /** Who has `name` now (their connection), or null when nobody does. */
  async owner(name: string): Promise<string | null> {
    return this.call({ ...DBUS, member: 'GetNameOwner', sig: 's', args: [name] }).then(String, () => null)
  }

  close(): void {
    this.socket?.end()
    this.gone()
  }

  private gone(): void {
    this.closed = true
    for (const done of [...this.waiting.values()]) done(null)
  }

  private read(data: Uint8Array): void {
    this.input = Buffer.concat([this.input, data])
    if (this.greeted) {
      const end = this.input.indexOf('\r\n')
      if (end < 0) return
      if (!this.input.toString('latin1', 0, end).startsWith('OK')) return this.close()
      this.input = this.input.subarray(end + 2)
      this.greeted()
      this.greeted = null
    }
    for (let m = decodeReply(this.input); m; m = decodeReply(this.input)) {
      this.input = this.input.subarray(m.length)
      if (m.reply.to) this.waiting.get(m.reply.to)?.(m.reply)
    }
  }
}

const DBUS = { to: 'org.freedesktop.DBus', path: '/org/freedesktop/DBus', iface: 'org.freedesktop.DBus' }

/** Where desktops keep the locks their own automatic suspend looks at. 4: suspending (not the screen). */
const KEEPERS = (who: string, why: string): Call[] => [
  { to: 'org.gnome.SessionManager', path: '/org/gnome/SessionManager', iface: 'org.gnome.SessionManager', member: 'Inhibit', sig: 'susu', args: [who, 0, why, 4] },
  { to: 'org.freedesktop.PowerManagement', path: '/org/freedesktop/PowerManagement/Inhibit', iface: 'org.freedesktop.PowerManagement.Inhibit', member: 'Inhibit', sig: 'ss', args: [who, why] },
]

/** How often it looks whether a desktop has started (or started again, which forgets its locks). */
const LOOK_MS = 60_000

/** The desktop's own lock, while `set(true)`. Without a desktop there's nothing to hold, and nothing fails. */
export class DesktopAwake {
  private bus: SessionBus | null = null
  private on = false
  private busy = false
  private lookAt = 0
  /** Who holds each lock for us: another owner means the desktop started again. */
  private readonly held = new Map<string, string>()

  constructor(private readonly o: { who: string; why: string; path?: () => string | null; now?: () => number }) {}

  /** The desktops that keep a lock for us now. */
  get holding(): string[] {
    return this.bus && !this.bus.closed ? [...this.held.keys()] : []
  }

  /** Call every few seconds. */
  set(on: boolean): void {
    this.on = on
    if (!on) return this.letGo()
    const now = (this.o.now ?? Date.now)()
    if (this.busy || (now < this.lookAt && !this.bus?.closed)) return
    this.lookAt = now + LOOK_MS
    this.busy = true
    void this.look()
      .catch(() => {
        // No desktop, or not one that knows this: logind's lock is what there is. It looks again later.
        this.letGo()
        this.lookAt = now + LOOK_MS
      })
      .finally(() => (this.busy = false))
  }

  private letGo(): void {
    this.bus?.close()
    this.bus = null
    this.held.clear()
    this.lookAt = 0
  }

  private async look(): Promise<void> {
    if (this.bus?.closed) {
      this.bus = null
      this.held.clear()
    }
    if (!this.bus) {
      const path = (this.o.path ?? sessionBusPath)()
      if (!path) return
      this.bus = await SessionBus.open(path)
    }
    const bus = this.bus
    for (const keeper of KEEPERS(this.o.who, this.o.why)) {
      const owner = await bus.owner(keeper.to)
      if (!owner) this.held.delete(keeper.to)
      else if (this.held.get(keeper.to) !== owner) {
        await bus.call(keeper).then(
          () => this.held.set(keeper.to, owner),
          () => this.held.delete(keeper.to),
        )
      }
    }
    // Turned off meanwhile.
    if (!this.on) {
      bus.close()
      if (this.bus === bus) this.letGo()
    }
  }
}

/** Desktops that decide themselves what closing the lid does, whatever lock is held (linux-lid.ts). */
const LID_DESKTOPS: [name: string, desktop: string][] = [
  ['org.kde.Solid.PowerManagement', 'KDE'],
  ['org.xfce.PowerManager', 'Xfce'],
  ['org.cinnamon.SettingsDaemon.Power', 'Cinnamon'],
  ['org.mate.PowerManager', 'MATE'],
  ['org.lxqt.lxqt-powermanagement', 'LXQt'],
]

/** The desktop that handles the lid itself, if that's what runs here. */
export async function lidDesktop(path = sessionBusPath()): Promise<string | null> {
  if (!path) return null
  let bus: SessionBus | null = null
  try {
    bus = await SessionBus.open(path)
    for (const [name, desktop] of LID_DESKTOPS) if (await bus.owner(name)) return desktop
    return null
  } catch {
    return null
  } finally {
    bus?.close()
  }
}
