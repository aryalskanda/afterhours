import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { checksummedNames, CHECKSUMMED, missingAssets, nextVersion, REQUIRED_ASSETS, withVersion } from '../scripts/release'

test('the next version: a bump word, or an exact newer version', () => {
  expect(nextVersion('0.6.0', 'patch')).toBe('0.6.1')
  expect(nextVersion('0.6.3', 'minor')).toBe('0.7.0')
  expect(nextVersion('0.6.3', 'major')).toBe('1.0.0')
  expect(nextVersion('0.9.0', '0.10.0')).toBe('0.10.0')
  expect(nextVersion('0.9.0', 'v1.2.3')).toBe('1.2.3')
  // Not newer, not a version, or not a choice.
  expect(nextVersion('0.6.0', '0.6.0')).toBeNull()
  expect(nextVersion('0.10.0', '0.9.9')).toBeNull()
  expect(nextVersion('0.6.0', '1.0')).toBeNull()
  expect(nextVersion('0.6.0', 'huge')).toBeNull()
})

const repo = join(import.meta.dir, '..')
// A checkout on Windows has its own line endings.
const read = async (path: string) => (await Bun.file(join(repo, path)).text()).replaceAll('\r\n', '\n')

test('a release must have every build, the checksums and both installers', () => {
  expect(REQUIRED_ASSETS).toEqual(expect.arrayContaining(['cq-darwin-arm64', 'cq-darwin-x64', 'cq-linux-arm64', 'cq-linux-x64', 'cq-windows-x64.exe', 'SHA256SUMS', 'install.sh', 'install.ps1']))
  expect(missingAssets(REQUIRED_ASSETS)).toEqual([])
  expect(missingAssets(REQUIRED_ASSETS.filter(a => a !== 'cq-windows-x64.exe' && a !== 'install.ps1'))).toEqual(['cq-windows-x64.exe', 'install.ps1'])
})

test('the workflow makes, checksums, attests and publishes every one of them', async () => {
  const workflow = await read('.github/workflows/release.yml')
  const between = (from: string, to: string) => {
    const at = workflow.indexOf(from)
    return workflow.slice(at, workflow.indexOf(to, at)).split(/[\s\\]+/)
  }
  expect(between('shasum -a 256', '> SHA256SUMS').filter(word => /^(cq|tmux)-/.test(word))).toEqual(CHECKSUMMED)
  const published = between('gh release create', '--title').map(word => word.replace(/^dist\//, ''))
  expect(missingAssets(published)).toEqual([])
  expect(between('subject-path:', '- name')).toEqual(expect.arrayContaining(['dist/cq-*', 'dist/tmux-*']))
  // Every tmux has a build that makes it, in a workflow this one waits for.
  expect(workflow).toMatch(/uses: \.\/\.github\/workflows\/tmux\.yml\n  release:\n    needs: \[version, tmux\]\n/)
  const targets = [...(await read('.github/workflows/tmux.yml')).matchAll(/target: ((?:darwin|linux)-\w+)/g)].map(m => `tmux-${m[1]}`)
  expect(targets).toEqual(REQUIRED_ASSETS.filter(a => a.startsWith('tmux-')))
})

test('a push to main releases a version that has no tag yet, and only that', async () => {
  const workflow = await read('.github/workflows/release.yml')
  expect(workflow).toMatch(/\n  push:\n    branches: \[main\]\n    tags: \['v\*'\]\n/)
  // A version already tagged publishes nothing; the build and the release wait for that answer.
  expect(workflow).toContain('git ls-remote --exit-code --tags origin "refs/tags/$tag"')
  expect(workflow).toMatch(/  tmux:\n    needs: version\n    if: needs\.version\.outputs\.tag != ''\n/)
  // The release makes the tag on the commit that was built, so nothing pushes one by hand.
  expect(workflow).toContain('gh release create "$TAG"')
  expect(workflow).toContain('--target "$GITHUB_SHA"')
  expect(workflow).not.toContain('GITHUB_REF_NAME#v')
})

test('NOTICE credits everything that is linked into tmux', async () => {
  const notice = await read('NOTICE')
  const linked = [...(await read('scripts/build-tmux.sh')).matchAll(/^([A-Z0-9]+)_URL=/gm)].map(m => m[1]!.toLowerCase())
  expect(linked).toEqual(expect.arrayContaining(['tmux', 'libevent']))
  // The C library comes with the container the Linux ones are built in.
  for (const name of [...linked, 'musl']) expect(notice).toMatch(new RegExp(`^${name} \\(https://`, 'm'))
})

test('checksums: the names SHA256SUMS lists', () => {
  const sum = 'a'.repeat(64)
  const sums = CHECKSUMMED.map(name => `${sum}  ${name}`).join('\n') + '\n'
  expect(checksummedNames(sums)).toEqual(CHECKSUMMED)
  expect(missingAssets(checksummedNames(sums.replace(/.*windows.*\n/, '')), CHECKSUMMED)).toEqual(['cq-windows-x64.exe'])
  expect(checksummedNames(`${sum} *cq-linux-x64\nnot a line\n`)).toEqual(['cq-linux-x64'])
})

test('the version bump changes only the version line', () => {
  const text = '{\n  "name": "x",\n  "version": "0.6.0",\n  "dependencies": { "a": "1.0.0" }\n}\n'
  expect(withVersion(text, '0.7.0')).toBe(text.replace('0.6.0', '0.7.0'))
  expect(() => withVersion('{}', '1.0.0')).toThrow('no version')
})
