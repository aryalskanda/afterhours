// `cq awake`: keeping the computer awake while tasks run. Idle sleep is held off by default
// (keepAwake). `cq awake always on` keeps it awake whenever it's plugged in, tasks or not and lid
// closed or not, so a phone can always reach it (alwaysReachable). `cq awake lid on` keeps it awake
// with the lid closed too: on Linux, a systemd-inhibit lock on the lid switch, and the setting of a
// desktop that handles the lid itself (platform/linux-lid.ts), with a rule for when nobody is logged in,
// which takes your password once; on a Mac it takes turning sleep off (pmset disablesleep) and so root: it
// asks for your password once, to put a sudo rule in place that allows exactly that and nothing else
// (platform/power.ts). On Windows, the power plan's lid action is set to "do nothing" while tasks run
// and put back after; no rights needed.

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { LOW_BATTERY_PCT } from '../daemon/awake'
import { machineWord, powerSystem, SUDOERS_FILE, sudoersRule, systemSleepSwitch, windowsLidSwitch, type PowerSystem } from '../platform/power'
import { desktopLid, polkitRule, polkitVersion, type PolkitRule } from '../platform/linux-lid'
import { noteAdded, readAdded } from '../shared/added'
import { BRAND } from '../shared/brand'
import { loadConfig, saveConfig, type Config } from '../shared/config'
import { confirmYes, runHere } from './util'

const USAGE = 'Usage: cq awake [status] | cq awake on|off | cq awake lid on|off | cq awake always on|off | cq awake rule (Linux)'

/** Asks for your password (in this terminal) to put the sudo rule in place; true once it works. */
export async function installRule(): Promise<boolean> {
  const dir = mkdtempSync(join(tmpdir(), 'cq-awake-'))
  const file = join(dir, 'afterhours')
  try {
    writeFileSync(file, sudoersRule(userInfo().username), { mode: 0o600 })
    console.log(`Closing the lid sleeps the Mac unless sleep is turned off, which takes your password.`)
    console.log(`This asks for it once, to allow only "pmset -a disablesleep 1" and "… 0" without it (${SUDOERS_FILE}).`)
    const run = (argv: string[]) => Bun.spawnSync(argv, { stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' }).exitCode === 0
    // visudo checks the rule first: a broken file in sudoers.d would break sudo.
    if (!run(['sudo', '/usr/sbin/visudo', '-cf', file])) return false
    if (!run(['sudo', '/usr/bin/install', '-m', '0440', '-o', 'root', '-g', 'wheel', file, SUDOERS_FILE])) return false
    return await systemSleepSwitch.allowed()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const byDesktop = (desktop: string) => `${desktop} decides what closing the lid does, and ${BRAND.name} can’t change that here: in its power settings, set it to do nothing.`

/** Whether the rule was put where this system's polkit reads it. */
export function ruleThere(version = polkitVersion()): boolean {
  const file = readAdded()?.get('polkit-rule')
  return Boolean(file && version && polkitRule('x', version).file === file)
}

/** Puts root's file in place; false when it isn't. */
function placeRule(rule: PolkitRule): boolean {
  const dir = mkdtempSync(join(tmpdir(), 'cq-awake-'))
  const file = join(dir, 'rule')
  try {
    writeFileSync(file, rule.text, { mode: 0o600 })
    return runHere(['sudo', 'install', '-D', '-m', '0644', '-o', 'root', '-g', 'root', file, rule.file])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/**
 * Linux: offers the rule for when nobody is logged in, once it isn't there yet and someone is at the
 * terminal to answer. Without it everything works while you're logged in.
 */
export function offerRule(
  o: { sure?: boolean; tty?: boolean; there?: () => string | undefined; version?: () => string | null; sudo?: () => boolean; place?: (rule: PolkitRule) => boolean; user?: string; note?: typeof noteAdded } = {},
): void {
  const { sure = false, tty = process.stdin.isTTY === true, there = () => readAdded()?.get('polkit-rule'), version = polkitVersion, sudo = () => Bun.which('sudo') !== null, place = placeRule, user = userInfo().username, note = noteAdded } = o
  const now = 'It works while you’re logged in at the computer; a locked screen is fine.'
  const polkit = version()
  let rule: PolkitRule | null = null
  try {
    rule = polkit && sudo() ? polkitRule(user, polkit) : null
  } catch {
    // An account name this doesn't put in a rule.
  }
  // Only root can look whether it's still there. After a system update, polkit may read another file.
  if (rule && there() === rule.file) return console.log('It works at the login screen too. If it doesn’t, put the rule for that in place again: cq awake rule')
  if (!rule) return console.log(now)
  if (!tty && !sure) return console.log(`${now} To have it at the login screen too, run this in a terminal.`)
  if (!sure) console.log(`\n${now} At the login screen, after a restart say, Linux doesn’t allow it.`)
  if (!sure && !confirmYes(`Allow ${BRAND.name} to do it there too? It asks for your password once (${rule.file})`)) return
  if (!place(rule)) return console.log('That didn’t work, so it’s as before: it works while you’re logged in.')
  if (readAdded() === null) note('earlier')
  note('polkit-rule', rule.file)
  console.log('Allowed. It works at the login screen too.')
}

export async function awakeCommand(args: string[]): Promise<boolean> {
  const config = loadConfig()
  const power = powerSystem()
  const word = power ? machineWord(power.kind) : 'computer'
  const [sub, value] = args
  if (sub === undefined || sub === 'status') {
    console.log(`Always reachable: ${config.alwaysReachable ? `on, the ${word} stays awake whenever it's plugged in` : 'off (cq awake always on to change)'}`)
    console.log(`While tasks run: ${config.keepAwake ? `the ${word} stays awake` : `the ${word} may sleep (cq awake on to change)`}`)
    if (power?.kind === 'mac') {
      const ready = await systemSleepSwitch.allowed()
      console.log(`With the lid closed: ${config.keepAwakeLidClosed ? (ready ? 'stays awake too' : 'on, but not set up: run cq awake lid on') : 'sleeps (cq awake lid on to change)'}`)
      if (await power.sleepDisabled()) console.log('Sleep is turned off on this Mac right now.')
    } else if (power?.kind === 'linux') {
      const desktop = config.keepAwakeLidClosed || config.alwaysReachable ? await desktopLid().blocked() : null
      console.log(`With the lid closed: ${config.keepAwakeLidClosed ? (desktop ? 'on, but see below' : 'stays awake too') : 'sleeps (cq awake lid on to change)'}`)
      if (desktop) console.log(byDesktop(desktop))
      console.log(`With nobody logged in: ${ruleThere() ? 'the same' : 'it may sleep (cq awake lid on asks to change that)'}`)
    } else if (power?.kind === 'wsl') {
      const ready = await windowsLidSwitch.allowed()
      console.log(`With the lid closed: ${config.keepAwakeLidClosed ? (ready ? 'stays awake too (the power plan’s lid action is "do nothing" while tasks run)' : 'on, but Windows wouldn’t let Afterhours change it: set "When I close the lid: Do nothing" in Windows’ power settings') : 'sleeps (cq awake lid on to change)'}`)
    }
    return true
  }
  if (sub === 'on' || sub === 'off') {
    saveConfig({ ...config, keepAwake: sub === 'on', ...(sub === 'off' ? { keepAwakeLidClosed: false } : {}) })
    console.log(sub === 'on' ? `While tasks run, the ${word} stays awake.` : `The ${word} sleeps as it usually does, tasks or not.`)
    return true
  }
  if (sub === 'rule' && power?.kind === 'linux') {
    offerRule({ sure: true, there: () => undefined })
    return true
  }
  if (sub === 'always' && (value === 'on' || value === 'off')) return always(value === 'on', config, power, word)
  if (sub !== 'lid' || (value !== 'on' && value !== 'off')) {
    console.error(USAGE)
    return false
  }
  if (value === 'off') {
    saveConfig({ ...config, keepAwakeLidClosed: false })
    console.log(`Off: closing the lid sleeps the ${word} again, tasks or not.`)
    if (power?.kind === 'mac') console.log(`The sudo rule stays, unused; remove it with: sudo rm ${SUDOERS_FILE}`)
    return true
  }
  if (power?.kind === 'linux') {
    if (!Bun.which('systemd-inhibit')) {
      console.error('This needs systemd (systemd-inhibit), which this system doesn’t have.')
      return false
    }
    saveConfig({ ...config, keepAwake: true, keepAwakeLidClosed: true })
    const desktop = await desktopLid().blocked()
    if (desktop) console.log(`It’s on, but closing the lid still sleeps the computer. ${byDesktop(desktop)}`)
    else {
      console.log('Done. While tasks run, closing the lid doesn’t sleep the computer; once they’re done, it does again.')
      console.log(`On battery below ${LOW_BATTERY_PCT}% it may sleep. Turn it off with: cq awake lid off`)
    }
    offerRule()
    return true
  }
  if (power?.kind === 'wsl') {
    if (!(await windowsLidSwitch.allowed())) {
      console.error('Windows wouldn’t let Afterhours change what closing the lid does. Set "When I close the lid: Do nothing" in Windows’ power settings (Control Panel → Power Options → Choose what closing the lid does).')
      return false
    }
    saveConfig({ ...config, keepAwake: true, keepAwakeLidClosed: true })
    console.log('Done. While tasks run, closing the lid doesn’t sleep the PC; once they’re done, Windows’ own setting is put back.')
    console.log(`On battery below ${LOW_BATTERY_PCT}% it may sleep. Turn it off with: cq awake lid off`)
    return true
  }
  if (power?.kind !== 'mac') {
    console.error('There is no lid to hold here.')
    return false
  }
  if (!(await systemSleepSwitch.allowed()) && !(await installRule())) {
    console.error("It isn't set up, so nothing changed.")
    return false
  }
  saveConfig({ ...config, keepAwake: true, keepAwakeLidClosed: true })
  console.log(`Done. While tasks run, the Mac stays awake with its lid closed too, and sleeps normally once they're done.`)
  console.log(`On battery below ${LOW_BATTERY_PCT}% it may sleep. Turn it off with: cq awake lid off`)
  return true
}

/** `cq awake always on|off`. On a Mac laptop it asks for the password the lid needs; without it, it works with the lid open. */
async function always(on: boolean, config: Config, power: PowerSystem | null, word: string): Promise<boolean> {
  if (!on) {
    saveConfig({ ...config, alwaysReachable: false })
    console.log(`Off: the ${word} sleeps as usual when nothing needs it.`)
    return true
  }
  if (!power) {
    console.error('There is nothing here to keep awake (a container).')
    return false
  }
  if (power.kind === 'linux' && !Bun.which('systemd-inhibit')) {
    console.error('This needs systemd (systemd-inhibit), which this system doesn’t have.')
    return false
  }
  const laptop = (await power.battery()) !== null
  const lid = !laptop || power.kind === 'linux' || (await (power.kind === 'mac' ? systemSleepSwitch : windowsLidSwitch).allowed()) || (power.kind === 'mac' && (await installRule()))
  // Read again: the password prompt can take a while, and something else may have changed it.
  saveConfig({ ...loadConfig(), alwaysReachable: true })
  console.log(`Done. The ${word} stays awake whenever it's plugged in, tasks or not${laptop ? (lid ? ', lid closed or not. On battery it sleeps as usual.' : '. On battery it sleeps as usual.') : '.'}`)
  if (!lid) console.log(power.kind === 'mac' ? 'Closing the lid still sleeps it: that takes your password, once. Run this again to set it up.' : 'Closing the lid still sleeps it: set "When I close the lid: Do nothing" in Windows’ power settings.')
  const desktop = power.kind === 'linux' && laptop ? await desktopLid().blocked() : null
  if (desktop) console.log(byDesktop(desktop))
  console.log('Turn it off with: cq awake always off')
  if (power.kind === 'linux') offerRule()
  return true
}
