// A Mac (or a Windows PC) awake with the lid closed. While there are tasks, `caffeinate` (platform/desktop.ts) keeps
// an open Mac from idle sleep, but closing the lid sleeps it through any assertion. With
// `keepAwakeLidClosed` on, sleep is turned off altogether while there's work (`pmset disablesleep`)
// and back on when it's done; with `alwaysReachable` on, for as long as it's plugged in (power.ts).
// It needs the sudo rule `cq awake lid on` (or `cq awake always on`) puts in place. Sleep is only ever turned back on if this turned it off, and a low battery turns it back on.
// On Windows the same happens to the power plan's lid action (platform/power.ts), which needs no rule. On
// Linux it's a lock on the lid switch (platform/desktop.ts), held while this holds, and the setting of a
// desktop that handles the lid itself (platform/linux-lid.ts).

import type { PowerSystem, SleepSwitch } from '../platform/power'
import type { Store } from './store'

/** Stored, so the engine started again after a crash still turns sleep back on. */
export const LID_KEY = 'awake.lid'
/** On battery below this, the Mac may sleep again: a closed laptop in a bag shouldn't run flat. */
export const LOW_BATTERY_PCT = 20
/** How often to look again after it didn't turn sleep off, or found the battery low. */
const RETRY_MS = 60_000
/** After it couldn't turn sleep off (not set up): try again this seldom. */
const RETRY_FAILED_MS = 5 * 60_000

export interface AwakeDeps {
  system: Pick<PowerSystem, 'kind' | 'sleepDisabled' | 'battery'>
  sleep: SleepSwitch
  store: Store
  now: () => number
  log: (line: string) => void
  /** Called when sleep couldn't be turned off, so the person can be told how to fix it. */
  needsSetup?: () => void
  /** Sleep is back on, and the computer isn't being put to sleep already. */
  released?: () => void
  /** How long nothing has to need it before it lets go: the message that the work is done goes first, and the next task may follow. */
  graceMs?: number
}

export class LidAwake {
  private holding: boolean
  private retryAt = 0
  private checkedAt = 0
  private busy = false
  private failed = false
  /** Since when nothing needs it. */
  private idleAt: number | null = null
  /** Turning sleep back on failed: not again before then. */
  private releaseAt = 0

  constructor(private readonly d: AwakeDeps) {
    this.holding = Boolean(d.store.kvGet<{ since: number } | null>(LID_KEY))
  }

  /** It turned sleep off, and turns it back on when the work is done. */
  get holds(): boolean {
    return this.holding
  }

  /** Every few seconds: `want` is whether it should stay awake with the lid closed now. */
  async tick(want: boolean): Promise<void> {
    if (this.busy) return
    this.busy = true
    try {
      const now = this.d.now()
      if (!want) {
        this.idleAt ??= now
        if (this.holding && now - this.idleAt >= (this.d.graceMs ?? 0) && now >= this.releaseAt) await this.release('nothing needs it awake')
        return
      }
      this.idleAt = null
      if (now < this.retryAt) return
      if (this.holding && this.releaseAt) {
        // It went back only in part: off again, whole.
        this.releaseAt = 0
        await this.d.sleep.set(true)
      }
      if (this.holding) {
        // While it holds: the battery, now and then.
        if (now - this.checkedAt < RETRY_MS) return
        this.checkedAt = now
        if (await this.low()) {
          await this.release(`the battery is below ${LOW_BATTERY_PCT}%`)
          this.retryAt = now + RETRY_MS
        } else await this.d.sleep.again?.()
        return
      }
      this.retryAt = now + RETRY_MS
      // Already off (turned off by hand): nothing to do, and nothing to turn back on later.
      if (await this.d.system.sleepDisabled()) return
      if (await this.low()) return
      if (!(await this.d.sleep.set(true))) {
        if (!this.failed) {
          this.d.log("awake: couldn't turn sleep off for a closed lid; at the computer, run: cq awake lid on")
          this.d.needsSetup?.()
        }
        this.failed = true
        this.retryAt = now + RETRY_FAILED_MS
        return
      }
      this.failed = false
      this.holding = true
      this.checkedAt = now
      // Let go and needed again a moment later (the next task): held again at once.
      this.retryAt = 0
      this.d.store.kvSet(LID_KEY, { since: now })
      this.d.log('awake: sleep is off, lid closed or not')
    } finally {
      this.busy = false
    }
  }

  /** Turns sleep back on, if this turned it off. `pauseMs`: don't turn it off again for that long. */
  async release(why: string, pauseMs = 0): Promise<void> {
    if (pauseMs) this.retryAt = this.d.now() + pauseMs
    if (!this.holding) return
    if (!(await this.d.sleep.set(false))) {
      const told = this.releaseAt > 0
      this.releaseAt = this.d.now() + RETRY_MS
      if (!told) this.d.log(`awake: couldn't turn sleep back on (${why})${this.d.system.kind === 'mac' ? '; at the Mac: sudo pmset -a disablesleep 0' : ''}`)
      return
    }
    this.holding = false
    this.releaseAt = 0
    this.d.store.kvSet(LID_KEY, null)
    this.d.log(`awake: sleep is on again (${why})`)
    if (!pauseMs) this.d.released?.()
  }

  /** It didn't sleep after all: held again as soon as it's needed. */
  stayedAwake(): void {
    this.retryAt = 0
  }

  /** As the engine stops: sleep back on at once (it can't wait for a reply). */
  releaseNow(): void {
    if (!this.holding) return
    if (!this.d.sleep.setNow(false)) return
    this.holding = false
    this.d.store.kvSet(LID_KEY, null)
  }

  private async low(): Promise<boolean> {
    const b = await this.d.system.battery()
    return b !== null && !b.charging && b.pct < LOW_BATTERY_PCT
  }
}
