// Closing the lid on a Linux desktop. systemd's logind sleeps the computer for it, and a lock of ours
// stops that (desktop.ts): on GNOME that's all it takes. KDE, Xfce, Cinnamon and MATE keep logind out
// and do it themselves, whatever lock is held. So their own setting for the lid changes while it has to
// stay awake, and is put back after. What it was is kept in a file, so a crash still gets it put back.
//
// - Xfce can leave the lid to logind (logind-handle-lid-switch), where our lock then counts.
// - Cinnamon and MATE: "do nothing", plugged in and on battery.
// - KDE: "turn off screen". With "do nothing", Plasma 6 drops its handling of the buttons as well.
//
// Their settings are changed with their own tools (xfconf-query, gsettings, kwriteconfig), which come
// with each. None of it takes a password.

import { existsSync, readFileSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { paths, writeFileAtomic } from '../shared/config'
import type { SleepSwitch } from './power'
import { lidDesktop } from './session-bus'

export interface ToolRun {
  (argv: string[]): { code: number; out: string; err?: string }
}

interface Setting {
  /** Names it in the file. */
  id: string
  /** Which power it's for; null: a battery nearly empty. */
  on: 'ac' | 'battery' | null
  /** What to set it to while the lid is held. */
  want: string
  /** What it is now; exits with an error, or says UNSET, when it was never set. */
  get: string[]
  set: (value: string) => string[]
  /** Back to never set. */
  unset: string[]
}

const UNSET = '__unset__'

const gsettings = (schema: string, keys: string[]): Setting[] =>
  keys.map(key => ({ id: key, on: key.includes('battery') ? 'battery' : 'ac', want: "'nothing'", get: ['gsettings', 'get', schema, key], set: value => ['gsettings', 'set', schema, key, value], unset: ['gsettings', 'reset', schema, key] }))

const XFCE = ['xfconf-query', '-c', 'xfce4-power-manager', '-p', '/xfce4-power-manager/logind-handle-lid-switch']

/** 64 is "turn off screen", in Plasma 5 and 6. */
const kde = (version: 5 | 6): Setting[] =>
  ['AC', 'Battery', 'LowBattery'].map(profile => {
    const where = version === 6 ? ['--file', 'powerdevilrc', '--group', profile, '--group', 'SuspendAndShutdown', '--key', 'LidAction'] : ['--file', 'powermanagementprofilesrc', '--group', profile, '--group', 'HandleButtonEvents', '--key', 'lidAction']
    const write = `kwriteconfig${version}`
    return { id: `${version} ${profile}`, on: profile === 'AC' ? 'ac' : profile === 'Battery' ? 'battery' : null, want: '64', get: [`kreadconfig${version}`, ...where, '--default', UNSET], set: value => [write, ...where, value], unset: [write, ...where, '--delete', ''] }
  })

/** The settings to change on a desktop here; none where that can't be done. */
function settingsOf(desktop: string, { has, plasma5 }: Pick<LidDeps, 'has' | 'plasma5'>): Setting[] {
  switch (desktop) {
    case 'Xfce':
      return has('xfconf-query') ? [{ id: 'logind', on: 'ac', want: 'true', get: XFCE, set: value => [...XFCE, '-n', '-t', 'bool', '-s', value], unset: [...XFCE, '-r'] }] : []
    case 'Cinnamon':
      return has('gsettings') ? gsettings('org.cinnamon.settings-daemon.plugins.power', ['lid-close-ac-action', 'lid-close-battery-action']) : []
    case 'MATE':
      return has('gsettings') ? gsettings('org.mate.power-manager', ['button-lid-ac', 'button-lid-battery']) : []
    case 'KDE': {
      // Plasma 5 can have version 6's tool too, for its programs. It always has its own file, and what
      // the one that doesn't run would read does no harm.
      const versions = ([6, 5] as const).filter(v => has(`kwriteconfig${v}`) && has(`kreadconfig${v}`))
      return versions.filter(v => v === 6 || versions.length === 1 || plasma5()).flatMap(kde)
    }
    default:
      return []
  }
}

/** What has the desktop read them again; the others notice by themselves. */
const RELOAD: Record<string, string[]> = {
  KDE: ['busctl', '--user', 'call', 'org.kde.Solid.PowerManagement', '/org/kde/Solid/PowerManagement', 'org.kde.Solid.PowerManagement', 'refreshStatus'],
}

interface Saved {
  desktop: string
  /** Null: it was never set. */
  was: Record<string, string | null>
}

export interface LidDeps {
  run: ToolRun
  has: (tool: string) => boolean
  /** Whether Plasma 5's power settings are here. */
  plasma5: () => boolean
  /** The desktop that handles the lid itself, if one runs. */
  desktop: () => Promise<string | null>
  stateFile: string
  /** Takes our lock on the lid switch, and says whether it's held. */
  lock?: () => Promise<boolean>
  /** Waits a moment, for the desktop to see a change. */
  settle?: () => void
  log?: (line: string) => void
}

/** The SleepSwitch for Linux: the desktop's own setting, beside the lock on the lid switch that KeepAwake holds. */
export class DesktopLid implements SleepSwitch {
  /** The desktop whose setting wouldn't change. */
  private stuck: string | null = null
  private held = false
  /** On which power the setting put back last sleeps it for a closed lid, by a desktop that won't look at one that's closed already. */
  private sleeps = new Set<'ac' | 'battery'>()

  constructor(private readonly d: LidDeps) {}

  async allowed(): Promise<boolean> {
    return (await this.blocked()) === null
  }

  /** The desktop that sleeps it all the same when the lid closes, as its setting can't be changed from here; null when that's fine. */
  async blocked(): Promise<string | null> {
    const desktop = await this.d.desktop()
    if (!desktop) return null
    return this.stuck === desktop || settingsOf(desktop, this.d).length === 0 ? desktop : null
  }

  /** Whether our lock has to be on the lid switch: from before a setting changes until it's back. */
  get holding(): boolean {
    return this.held
  }

  /** The lock counts either way, so a setting that can't be changed doesn't stop that: `blocked` tells. */
  async set(off: boolean): Promise<boolean> {
    if (!off) return this.setNow(false)
    // One that wouldn't change is tried whole again.
    const fresh = !this.held || this.stuck !== null
    this.held = true
    // First, as Xfce leaves the lid to logind at once, and logind looks at one that's closed already.
    const locked = (await this.d.lock?.()) ?? true
    const desktop = await this.d.desktop()
    if (desktop === 'Xfce' && !locked) return true
    const before = this.stuck
    this.stuck = desktop && !this.take(desktop, fresh) ? desktop : null
    if (this.stuck && this.stuck !== before) this.d.log?.(`awake: couldn't change what closing the lid does in ${desktop}: set it to do nothing in its power settings`)
    return true
  }

  /** While it holds, now and then: someone may have logged in since, or to another desktop. */
  async again(): Promise<void> {
    await this.set(true)
  }

  /** False when a setting couldn't be put back. What it was is kept then, for the next try. */
  setNow(off: boolean): boolean {
    // On is `set`'s: which desktop runs isn't known at once.
    if (off) return false
    this.held = false
    this.sleeps.clear()
    const saved = this.saved()
    if (!saved) {
      rmSync(this.d.stateFile, { force: true })
      return true
    }
    const ok = this.putBack(saved)
    // Xfce takes the lid back from logind once it hears of it; until then our lock has to stay.
    if (saved.desktop === 'Xfce') this.d.settle?.()
    return ok
  }

  /** After it was put back: whether a lid that's closed already should have slept it, which nothing else sees to. */
  leftAwake(plugged: boolean): boolean {
    return this.sleeps.has(plugged ? 'ac' : 'battery')
  }

  /** Has the desktop do nothing. `fresh`: not only looking again, so a setting of ours that went back since changes again. */
  private take(desktop: string, fresh: boolean): boolean {
    const saved = this.saved()
    if (saved && saved.desktop !== desktop) return this.putBack(saved) && this.change(desktop)
    if (!saved) return this.change(desktop)
    if (!fresh) return true
    // Ours already (after a crash, or it only went back in part). The values from before stay the ones saved.
    let wrote = false
    const ok = settingsOf(desktop, this.d).every(s => {
      const was = saved.was[s.id]
      if (was === undefined) return true
      const now = this.read(s)
      if (now === undefined) return false
      if (now !== was) return true // ours, or changed by you since
      wrote = true
      return this.write(s, s.want)
    })
    if (wrote) this.reload(desktop)
    return ok
  }

  private change(desktop: string): boolean {
    const settings = settingsOf(desktop, this.d)
    if (settings.length === 0) return false
    const was: Saved['was'] = {}
    for (const s of settings) {
      const value = this.read(s)
      if (value === undefined) return false
      if (value !== s.want) was[s.id] = value
    }
    const change = settings.filter(s => s.id in was)
    if (change.length === 0) return true // it does nothing already: nothing to put back
    const saved: Saved = { desktop, was }
    try {
      writeFileAtomic(this.d.stateFile, JSON.stringify(saved), 0o600)
    } catch {
      return false // a full disk: without the values from before, nothing changes
    }
    if (change.every(s => this.write(s, s.want))) {
      this.reload(desktop)
      return true
    }
    this.putBack(saved)
    return false
  }

  /** Puts the values back, and forgets them once they all are. */
  private putBack({ desktop, was }: Saved): boolean {
    const settings = settingsOf(desktop, { ...this.d, plasma5: () => true })
    if (desktop === 'Xfce') this.xfceSleeps()
    // From what was saved, also where some went back before. KDE sleeps where nothing is set (1 and 2:
    // sleep, hibernate); with both of its files here, only when both say so. One that wasn't saved did nothing already.
    else {
      const sleeps = (s: Setting) => was[s.id] === null || /^(1|2|'suspend'|'hibernate')$/.test(was[s.id] ?? '')
      for (const on of ['ac', 'battery'] as const) {
        const its = settings.filter(s => s.on === on)
        if (its.length > 0 && its.every(sleeps)) this.sleeps.add(on)
      }
    }
    // A tool that's gone since: nothing to put it back with.
    let ok = Object.keys(was).every(id => settings.some(s => s.id === id))
    for (const s of settings) {
      const before = was[s.id]
      if (before === undefined) continue
      const now = this.read(s)
      if (now === undefined) {
        ok = false
        continue
      }
      // Changed by you since: that's what you want now.
      if (now !== s.want) continue
      if (!this.write(s, before)) ok = false
    }
    this.reload(desktop)
    if (ok) rmSync(this.d.stateFile, { force: true })
    return ok
  }

  /** What Xfce itself does about the lid is a setting of its own; it only locks the screen where nothing is set. */
  private xfceSleeps(): void {
    for (const on of ['ac', 'battery'] as const) {
      const action = this.d.run(['xfconf-query', '-c', 'xfce4-power-manager', '-p', `/xfce4-power-manager/lid-action-on-${on}`])
      if (action.code === 0 && /^[12]$/.test(action.out.trim())) this.sleeps.add(on)
    }
  }

  /** Null: never set. Undefined: it couldn't be read (the desktop is going away, say). */
  private read(s: Setting): string | null | undefined {
    const r = this.d.run(s.get)
    const value = r.out.trim()
    // xfconf-query's way to say it was never set.
    if (r.code !== 0) return /does not exist/i.test(r.err ?? '') ? null : undefined
    return value === UNSET ? null : value || undefined
  }

  /** Read again: gsettings without its storage says it worked, and forgets it. */
  private write(s: Setting, value: string | null): boolean {
    return this.d.run(value === null ? s.unset : s.set(value)).code === 0 && this.read(s) === value
  }

  private reload(desktop: string): void {
    const argv = RELOAD[desktop]
    if (argv) this.d.run(argv)
  }

  private saved(): Saved | null {
    if (!existsSync(this.d.stateFile)) return null
    try {
      const saved = JSON.parse(readFileSync(this.d.stateFile, 'utf8')) as Partial<Saved>
      return typeof saved.desktop === 'string' && saved.was ? (saved as Saved) : null
    } catch {
      return null
    }
  }
}

const systemRun: ToolRun = argv => {
  try {
    // In English, for what `read` looks for.
    const r = Bun.spawnSync(argv, { env: { ...process.env, LC_ALL: 'C' }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', timeout: 5000 })
    return { code: r.exitCode ?? 1, out: r.stdout.toString(), err: r.stderr.toString() }
  } catch {
    return { code: 1, out: '' }
  }
}

export function desktopLid(o: Pick<LidDeps, 'log' | 'lock'> = {}): DesktopLid {
  return new DesktopLid({
    run: systemRun,
    has: tool => Bun.which(tool) !== null,
    plasma5: () => existsSync(join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'powermanagementprofilesrc')),
    desktop: () => lidDesktop(),
    stateFile: paths.lidAction,
    settle: () => Bun.sleepSync(400),
    ...o,
  })
}

/** Whether the lid is shut with no other screen connected, as logind sees it: then it would have slept. */
export function lidShut(run: ToolRun = systemRun): boolean {
  const is = (property: string) => /^b true/.test(run(['busctl', 'get-property', 'org.freedesktop.login1', '/org/freedesktop/login1', 'org.freedesktop.login1.Manager', property]).out)
  return is('LidClosed') && !is('Docked')
}

// --- Without anyone logged in -------------------------------------------------------------------
//
// Linux lets someone hold off sleep and the lid only while they're logged in at the computer. After a
// restart it waits at the login screen, where our service runs and may not. A polkit rule allows your
// account just that, whether you're logged in or not. It takes your password once, to put it in place.

/** Blocking sleep, holding the lid switch, and suspending when you ask from your phone. */
export const RULE_ACTIONS = ['org.freedesktop.login1.inhibit-block-sleep', 'org.freedesktop.login1.inhibit-handle-lid-switch', 'org.freedesktop.login1.suspend']

export interface PolkitRule {
  file: string
  text: string
}

const PKLA = '/etc/polkit-1/localauthority/50-local.d/afterhours.pkla'
const RULES = '/etc/polkit-1/rules.d/49-afterhours.rules'
/** Where the rule can be. */
export const RULE_FILES = [RULES, PKLA]

/** The rule for `user`. Before version 0.106 (Ubuntu 22.04) polkit took another kind of file. */
export function polkitRule(user: string, version: string): PolkitRule {
  if (!/^[a-z_][a-z0-9_.-]*\$?$/i.test(user)) throw new Error(`not a user name: ${user}`)
  const about = 'Afterhours: may keep this computer awake, and put it to sleep, with nobody logged in (cq awake).'
  const [major = 0, minor = 0] = (/(\d+)(?:\.(\d+))?/.exec(version)?.slice(1) ?? []).map(Number)
  if (major === 0 && minor < 106) {
    return {
      file: PKLA,
      text: `# ${about}\n[Afterhours]\nIdentity=unix-user:${user}\nAction=${RULE_ACTIONS.join(';')}\nResultAny=yes\nResultInactive=yes\nResultActive=yes\n`,
    }
  }
  return {
    file: RULES,
    text: `// ${about}\npolkit.addRule(function (action, subject) {\n  if (subject.user == ${JSON.stringify(user)} && ${JSON.stringify(RULE_ACTIONS)}.indexOf(action.id) >= 0) return polkit.Result.YES;\n});\n`,
  }
}

/** polkit's version here ("pkaction version 124"); null without polkit. */
export function polkitVersion(run: ToolRun = systemRun): string | null {
  const r = run(['pkaction', '--version'])
  return r.code === 0 ? (/[\d.]+/.exec(r.out)?.[0] ?? null) : null
}
