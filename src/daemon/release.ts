// A release's files: getting them, checked against the release's checksums, and putting its `cq` in place of
// the one that runs here.

import { existsSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { runAsync } from '../cli/util'
import { isWindows } from '../platform/os'
import { BRAND } from '../shared/brand'
import { paths } from '../shared/config'
import type { LatestRelease } from './updates'

/** Where the newest release's files are. */
export const LATEST = `https://github.com/${BRAND.repo}/releases/latest/download`

/** A download is given up on when nothing more of it comes for this long. */
const SILENT_MS = 60_000

/** How much of what's new goes in a message. */
const NEWS_MAX = 1500

/** The release file for this computer: cq-darwin-arm64, cq-linux-x64, cq-windows-x64.exe… */
export function releaseAsset(platform: string = process.platform, arch: string = process.arch): string {
  // One Windows build: Windows on Arm runs x64 programs as they are.
  if (platform === 'win32') return 'cq-windows-x64.exe'
  return `cq-${platform === 'darwin' ? 'darwin' : 'linux'}-${arch === 'arm64' ? 'arm64' : 'x64'}`
}

/** The SHA-256 a SHA256SUMS file (`sha256sum` format) lists for `name`. */
export function checksumFor(sums: string, name: string): string | null {
  for (const line of sums.split('\n')) {
    const m = /^([0-9a-f]{64})\s+\*?(\S+)$/i.exec(line.trim())
    if (m && m[2] === name) return m[1]!.toLowerCase()
  }
  return null
}

/**
 * Gets something from GitHub, however long that takes on a slow line. When it goes silent (the Wi-Fi dropped) it's
 * given up on: fetch would wait for ever. What goes wrong is put in words for a phone, since Bun's are for whoever
 * writes the code.
 */
export async function fromGitHub<T>(
  url: string,
  read: (bytes: Uint8Array) => T,
  o: { silent?: number; name?: string; headers?: Record<string, string>; fetch?: typeof fetch } = {},
): Promise<T> {
  const quit = new AbortController()
  const timer = setTimeout(() => quit.abort(), o.silent ?? SILENT_MS)
  let status: number
  try {
    const res = await (o.fetch ?? fetch)(url, { headers: o.headers, signal: quit.signal })
    status = res.status
    if (res.ok) {
      const parts: Uint8Array[] = []
      for await (const part of res.body!) {
        parts.push(part)
        timer.refresh()
      }
      return read(Buffer.concat(parts))
    }
  } catch {
    // What can't be read isn't GitHub's either (a Wi-Fi's sign-in page, say).
    throw new Error(quit.signal.aborted ? 'GitHub stopped answering' : 'the connection to GitHub failed')
  } finally {
    clearTimeout(timer)
  }
  throw new Error(gitHubSaid(status, o.name))
}

/** What an error from GitHub means, for people. */
export function gitHubSaid(status: number, name?: string): string {
  const what = name ? ` for ${name}` : ''
  // It counts by internet address, and an office or a campus often has one for everybody.
  return status === 403 || status === 429 ? `GitHub turned this network away for now (${status}${what}); try again in an hour` : `GitHub answered ${status}${what}`
}

export const asText = (bytes: Uint8Array) => new TextDecoder().decode(bytes)

/** A file of a release, checked against the release's SHA256SUMS. */
export async function verifiedDownload(url: string, sumsUrl: string): Promise<Uint8Array> {
  const name = url.slice(url.lastIndexOf('/') + 1)
  const bytes = await fromGitHub(url, file => file, { name })
  const expected = checksumFor(await fromGitHub(sumsUrl, asText, { name: 'SHA256SUMS' }), name)
  if (!expected || new Bun.CryptoHasher('sha256').update(bytes).digest('hex') !== expected) throw new Error(`the download of ${name} doesn't match its checksum`)
  return bytes
}

/**
 * Moves `next` into place as the cq binary. Windows won't overwrite a program that's running (the
 * terminal host runs cq.exe), but it lets it be renamed: the old one goes aside, and the daemon
 * deletes it once nothing runs it any more.
 */
export function replaceBinary(next: string, binary = paths.binary, windows = isWindows): void {
  if (!windows || !existsSync(binary)) return renameSync(next, binary)
  const old = `${binary}.old-${Date.now()}`
  renameSync(binary, old)
  try {
    renameSync(next, binary)
  } catch (err) {
    // Something holds the new one (an antivirus, say). Without the old one back there'd be no cq to start again.
    renameSync(old, binary)
    throw err
  }
}

/**
 * Puts a release's `cq` in place of this one: downloaded, checked, and run once, so one that doesn't
 * work here never gets in. Whatever is wrong with it, it throws and the one there was stays.
 * `still` is asked last, right before the swap: with false nothing is changed, and so is the answer.
 */
export async function installRelease(release: LatestRelease, o: { binary?: string; still?: () => boolean } = {}): Promise<boolean> {
  const { binary = paths.binary, still = () => true } = o
  const bytes = await verifiedDownload(`${release.files}/${releaseAsset()}`, `${release.files}/SHA256SUMS`)
  // Next to the binary, so the final rename stays on one volume and is atomic. Windows only runs an .exe.
  const next = `${binary}.${process.pid}.download${isWindows ? '.exe' : ''}`
  try {
    writeFileSync(next, bytes, { mode: 0o755 })
    const ran = await runAsync([next, 'version'])
    const said = ran.out.split(/\r?\n/)[0]!.slice(0, 200)
    // What it (or the system) said about that is for the log: on a phone it's noise.
    if (!ran.ok) throw new Error("the new version doesn't run on this computer", { cause: said })
    if (said !== release.version) throw new Error(`the download for ${release.version} says it's ${said || 'nothing'}`)
    if (!still()) return false
    replaceBinary(next, binary)
    return true
  } finally {
    try {
      rmSync(next, { force: true })
    } catch {
      // Windows: something is still looking it over. Why it didn't go in matters more.
    }
  }
}

/**
 * What's new in a release, for a phone. GitHub writes its notes: a line for each pull request ("… by @sam in
 * https://…"), who contributed for the first time, and a link that compares. Only the changes stay. Null when
 * there are none.
 */
export function whatsNew(release: { tag: string; notes: string }): string | null {
  const lines: string[] = []
  let people = false
  for (const line of release.notes.replace(/<!--[\s\S]*?-->/g, '').split(/\r?\n/)) {
    if (/^#+ /.test(line)) people = /^#+ New Contributors/i.test(line)
    // The pull request that made the release (scripts/release.ts) is one of them.
    if (people || /^(#+ What's Changed\s*$|\*\*Full Changelog\*\*|[*-] Version \d+\.\d+\.\d+( |$))/i.test(line)) continue
    lines.push(line.replace(/ by @\S+(,? (and |with )?@\S+)* in https?:\/\/\S+\s*$/, ''))
  }
  const news = lines.join('\n').trim()
  if (news.length <= NEWS_MAX) return news || null
  const end = news.lastIndexOf('\n', NEWS_MAX)
  return `${end > 0 ? news.slice(0, end).trimEnd() : `${news.slice(0, NEWS_MAX)}…`}\n\n${everythingNew(release.tag)}`
}

/** A link to all of a release's notes. */
export const everythingNew = (tag: string) => `[Everything that's new](https://github.com/${BRAND.repo}/releases/tag/${tag})`
