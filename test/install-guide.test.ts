// docs/install-with-claude.md is followed word for word by Claude on other people's computers, so what
// it names has to exist: the commands, the files it links to, the installers' settings, and the lines
// it says to look for in the output.

import { expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const repo = join(import.meta.dir, '..')
/** With plain line ends: git on Windows checks files out with its own. */
const read = (...path: string[]) => readFileSync(join(repo, ...path), 'utf8').replaceAll('\r\n', '\n')
const guide = read('docs', 'install-with-claude.md')
const readme = read('README.md')

test('every cq command in the guide is one', () => {
  const known = new Set([...read('src', 'cli', 'cq.ts').matchAll(/case '([a-z-]+)':/g)].map(m => m[1]!))
  const named = new Set([...guide.matchAll(/(?:`|bin\/|\n|; )cq(?:\.exe)? ([a-z]+)/g), ...guide.matchAll(/cq\.exe" ([a-z]+)/g)].map(m => m[1]!))
  expect([...named].sort()).toEqual(expect.arrayContaining(['doctor', 'folders', 'install', 'restart', 'telegram', 'web']))
  expect([...named].filter(c => !known.has(c))).toEqual([])
})

test('every file of this repository it links to is there', () => {
  const links = [...guide.matchAll(/(?:raw\.githubusercontent\.com\/aryalskanda\/afterhours\/main|github\.com\/aryalskanda\/afterhours\/blob\/main)\/([\w./-]+\w)/g)].map(m => m[1]!)
  expect(links.length).toBeGreaterThan(3)
  expect(links.filter(f => !existsSync(join(repo, f)))).toEqual([])
})

test('both installers can stop before setup, as the guide has them do', () => {
  expect(guide).toContain('| AFTERHOURS_NO_SETUP=1 sh')
  expect(read('install.sh')).toContain('"${AFTERHOURS_NO_SETUP:-}" = 1')
  expect(guide).toContain('Set-Item env:AFTERHOURS_NO_SETUP 1')
  expect(read('install.ps1')).toContain("$env:AFTERHOURS_NO_SETUP -eq '1'")
})

test('what it says to look for is what Afterhours prints', () => {
  const printed = ['install.sh', 'install.ps1'].map(f => read(f)).join('\n') + readdirSync(join(repo, 'src'), { recursive: true, encoding: 'utf8' }).filter(f => f.endsWith('.ts')).map(f => read('src', f)).join('\n')
  for (const line of [
    'Installed. Finish setting up',
    'Full Disk Access: yes',
    "Telegram didn't accept that token",
    '✅ Paired with ',
    'waiting to pair',
    "The download doesn't match its checksum",
    "Apple's command line tools didn't install",
    "There's no systemd user session here",
    'Git did not install',
    'something runs on its port',
    'is not running',
  ]) {
    expect(guide).toContain(line.trim())
    expect(printed).toContain(line)
  }
})

test('the README has the same sentence to paste', () => {
  const sentence = /```text\n(Install Afterhours .*)\n```/.exec(guide)?.[1]
  expect(sentence).toBeDefined()
  expect(readme).toContain(sentence!)
})
