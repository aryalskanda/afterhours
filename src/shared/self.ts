// What this program is and how it was started, for the daemon and every command.

import pkg from '../../package.json' with { type: 'json' }

/** From package.json, which a release tag must match. */
export const VERSION: string = pkg.version

/** Put in by `cq install` when it builds a checkout (placeBinary in cli/install.ts). */
declare const AFTERHOURS_CHECKOUT: string | undefined

/** The checkout this cq was built from, on this computer; null in a release, and while it runs from source. */
export const BUILT_FROM: string | null = typeof AFTERHOURS_CHECKOUT === 'string' ? AFTERHOURS_CHECKOUT : null

/** How to run this program again: `bun src/cli/cq.ts` while developing, the binary once installed. */
export function selfCommand(): string[] {
  return /(^|[\\/])bun(-debug)?(\.exe)?$/i.test(process.execPath) ? [process.execPath, Bun.main] : [process.execPath]
}
