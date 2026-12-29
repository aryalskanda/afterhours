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
  (argv: string[]): { code: number; out: string }
}

interface Setting {
  /** Names it in the file. */
  id: string
  /** Which power it's for. */
  on: 'ac' | 'battery'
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
    return { id: `${version} ${profile}`, on: profile === 'AC' ? 'ac' : 'battery', want: '64', get: [`kreadconfig${version}`, ...where, '--default', UNSET], set: value => [write, ...where, value], unset: [write, ...where, '--delete', ''] }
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
  log?: (line: string) => void
}

/** The SleepSwitch for Linux: the desktop's own setting, beside the lock on the lid switch that KeepAwake holds. */
export class DesktopLid implements SleepSwitch {
  /** The desktop whose setting wouldn't change. */
  private stuck: string | null = null
  /** On which power the setting put back last sleeps it for a closed lid, by a desktop that won't look at one that's closed already. */
  private sleeps = new Set<Setting['on']>()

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

  /** The lock counts either way, so a setting that can't be changed doesn't stop that: `blocked` tells. */
  async set(off: boolean): Promise<boolean> {
    if (!off) return this.setNow(false)
    const desktop = await this.d.desktop()
    const saved = this.saved()
    if (saved && saved.desktop === desktop) return true // already ours (a crash before): keep the values saved then
    // Nobody is logged in, or it's another desktop now: the one before gets its own back first.
    if (saved && desktop) this.setNow(false)
    const before = this.stuck
    this.stuck = desktop && !this.hold(desktop) ? desktop : null
    if (this.stuck && this.stuck !== before) this.d.log?.(`awake: couldn't change what closing the lid does in ${desktop}: set it to do nothing in its power settings`)
    return true
  }

  /** While it holds, now and then: someone may have logged in since, or to another desktop. */
  async again(): Promise<void> {
    await this.set(true)
  }

  setNow(off: boolean): boolean {
    // On is `set`'s: which desktop runs isn't known at once.
    if (off) return false
    const saved = this.saved()
    this.sleeps.clear()
    // Kept when that fails: it's tried again the next time, and as the daemon starts.
    if (!saved || this.putBack(saved)) rmSync(this.d.stateFile, { force: true })
    return true
  }

  /** After it was put back: whether a lid that's closed already should have slept it, which nothing else sees to. */
  leftAwake(plugged: boolean): boolean {
    return this.sleeps.has(plugged ? 'ac' : 'battery')
  }

  private hold(desktop: string): boolean {
    const settings = settingsOf(desktop, this.d)
    if (settings.length === 0) return false
    const before = settings.map(s => ({ s, value: this.read(s) }))
    const change = before.filter(({ s, value }) => value !== s.want)
    if (change.length === 0) return true // it already does: nothing to put back
    const saved: Saved = { desktop, was: Object.fromEntries(change.map(({ s, value }) => [s.id, value])) }
    writeFileAtomic(this.d.stateFile, JSON.stringify(saved), 0o600)
    // Read again: gsettings without its storage says it worked, and forgets it.
    if (change.every(({ s }) => this.d.run(s.set(s.want)).code === 0 && this.read(s) === s.want)) {
      this.reload(desktop)
      return true
    }
    this.setNow(false)
    return false
  }

  private putBack({ desktop, was }: Saved): boolean {
    let ok = true
    for (const s of settingsOf(desktop, this.d)) {
      const before = was[s.id]
      // Changed by you since: that's what you want now.
      if (before === undefined || this.read(s) !== s.want) continue
      if (desktop === 'Xfce') this.xfceSleeps()
      // KDE sleeps where nothing is set (1 and 2: sleep, hibernate).
      else if (before === null || /^(1|2|'suspend'|'hibernate')$/.test(before)) this.sleeps.add(s.on)
      if (this.d.run(before === null ? s.unset : s.set(before)).code === 0) continue
      ok = false
      this.d.log?.(`awake: couldn't put back what closing the lid does in ${desktop}: check it in its power settings`)
    }
    this.reload(desktop)
    return ok
  }

  /** What Xfce itself does about the lid is a setting of its own; it only locks the screen where nothing is set. */
  private xfceSleeps(): void {
    for (const on of ['ac', 'battery'] as const) {
      const action = this.d.run(['xfconf-query', '-c', 'xfce4-power-manager', '-p', `/xfce4-power-manager/lid-action-on-${on}`])
      if (action.code === 0 && /^[12]$/.test(action.out.trim())) this.sleeps.add(on)
    }
  }

  private read(s: Setting): string | null {
    const r = this.d.run(s.get)
    const value = r.out.trim()
    return r.code !== 0 || value === '' || value === UNSET ? null : value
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
    const r = Bun.spawnSync(argv, { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', timeout: 5000 })
    return { code: r.exitCode ?? 1, out: r.stdout.toString() }
  } catch {
    return { code: 1, out: '' }
  }
}

export function desktopLid(log?: (line: string) => void): DesktopLid {
  return new DesktopLid({
    run: systemRun,
    has: tool => Bun.which(tool) !== null,
    plasma5: () => existsSync(join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'powermanagementprofilesrc')),
    desktop: () => lidDesktop(),
    stateFile: paths.lidAction,
    log,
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
