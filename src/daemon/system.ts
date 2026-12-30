import { randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { branchNames, PLAIN, type DiffFile, type Naming } from '@afterhours/protocol'
import { BRAND } from '../shared/brand'
import { cleanEnv } from '../shared/config'

export interface Worktree {
  /** Where Claude runs: the worktree, or the subfolder matching the one you picked. */
  dir: string
  branch: string
  /** The commit it started from. */
  base: string
}

/**
 * What a shell says of a program that isn't there, where Bun throws. git can be missing (install.sh goes
 * on without it), and then every folder is one that isn't in git: tasks run right in it.
 */
const NOT_THERE = 127

async function run(argv: string[], cwd?: string): Promise<{ code: number; out: string }> {
  try {
    const proc = Bun.spawn(argv, { cwd, env: cleanEnv(), stdin: 'ignore', stdout: 'pipe', stderr: 'ignore' })
    const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
    return { code, out }
  } catch {
    return { code: NOT_THERE, out: '' }
  }
}

/** Runs git with extra environment and a time limit; stdout as bytes. A timeout counts as failure. */
async function gitBytes(argv: string[], o: { env?: Record<string, string>; timeoutMs?: number } = {}): Promise<{ code: number; out: Uint8Array }> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const proc = Bun.spawn(['git', ...argv], { env: { ...cleanEnv(), ...o.env }, stdin: 'ignore', stdout: 'pipe', stderr: 'ignore' })
    timer = setTimeout(() => proc.kill(), o.timeoutMs ?? 30_000)
    const [out, code] = await Promise.all([new Response(proc.stdout).arrayBuffer(), proc.exited])
    return { code, out: new Uint8Array(out) }
  } catch {
    return { code: NOT_THERE, out: new Uint8Array() }
  } finally {
    clearTimeout(timer)
  }
}

async function gitText(argv: string[], o: { env?: Record<string, string>; timeoutMs?: number } = {}): Promise<{ code: number; out: string }> {
  const r = await gitBytes(argv, o)
  return { code: r.code, out: new TextDecoder().decode(r.out) }
}

/** The top of the repo `dir` is in, or null outside git. */
async function topLevel(dir: string): Promise<string | null> {
  const r = await gitText(['-C', dir, 'rev-parse', '--show-toplevel'])
  return r.code === 0 ? r.out.trim() : null
}

/**
 * What says a worktree or a branch is a task's, now that its name doesn't: a file in the worktree's own
 * git folder, and `branch.<name>.afterhours` in the repo's config. Both stay on this computer (nothing of
 * them is ever pushed), and git removes them with the worktree or the branch.
 */
const MARK = BRAND.slug
export const branchMark = (branch: string) => `branch.${branch}.${MARK}`

/** Every branch there is, here and on the remotes (as last fetched), without the remote's name. */
async function branchesOf(root: string): Promise<string[]> {
  const r = await gitText(['-C', root, 'for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes'])
  return r.out.split('\n').filter(Boolean).map(ref => ref.replace(/^refs\/(heads|remotes\/[^/]+)\//, ''))
}

/** Whether a new branch can't have this name: one has it, or is in its way (`a` and `a/b` can't both be). */
function isTaken(name: string, branches: string[]): boolean {
  const n = name.toLowerCase()
  // A Mac's and Windows' disks don't tell Fix from fix.
  return branches.some(b => {
    const other = b.toLowerCase()
    return other === n || other.startsWith(`${n}/`) || n.startsWith(`${other}/`)
  })
}

/**
 * The top of a worktree this program made for a task; null for any other folder, Claude Code's own
 * worktrees beside ours too. What's uncommitted there may be thrown away, so its name is no proof
 * (only the names from before 0.13.0, `afterhours-14`, which had no mark).
 */
async function ourWorktree(dir: string): Promise<string | null> {
  const top = existsSync(dir) ? await topLevel(dir) : null
  if (!top) return null
  // A linked worktree has its own git dir; the repo's is shared by all of them.
  const [mine, shared] = await Promise.all([gitText(['-C', top, 'rev-parse', '--git-dir']), gitText(['-C', top, 'rev-parse', '--git-common-dir'])])
  const linked = mine.code === 0 && shared.code === 0 && resolve(top, mine.out.trim()) !== resolve(top, shared.out.trim())
  const parent = dirname(top)
  if (!linked || basename(parent) !== 'worktrees' || basename(dirname(parent)) !== '.claude') return null
  return existsSync(join(resolve(top, mine.out.trim()), MARK)) || /^afterhours-\d+$/.test(basename(top)) ? top : null
}

/** A folder in `parent` that isn't there yet: `name`, else name-2, name-3… */
function freeFolder(parent: string, name: string): string {
  const dir = join(parent, name)
  for (let n = 1; ; n++) {
    const next = n === 1 ? dir : `${dir}-${n}`
    if (!existsSync(next)) return next
  }
}

/** With no git identity (a fresh server, a container), commits are signed the way Claude Code signs its own there. */
const NOBODY = ['-c', 'user.name=Claude', '-c', 'user.email=noreply@anthropic.com']

/** Most files a diff lists; a task that touched more says so. */
const MAX_DIFF_FILES = 500
/** Biggest single-file diff sent to a phone. */
const MAX_PATCH_BYTES = 300 * 1024

/** `git diff -z --numstat` and `--name-status` merged into one entry per file. */
export function parseDiffLists(numstat: string, nameStatus: string): DiffFile[] {
  const counts = new Map<string, { added: number | null; removed: number | null }>()
  const n = numstat.split('\0')
  for (let i = 0; i < n.length; i++) {
    const head = n[i]
    if (!head) continue
    const [a, r, path] = head.split('\t')
    const added = a === '-' ? null : Number(a)
    const removed = r === '-' ? null : Number(r)
    if (path === '') {
      // A rename: the old and new paths follow as their own fields.
      const to = n[i + 2] ?? ''
      i += 2
      counts.set(to, { added, removed })
    } else if (path !== undefined) {
      counts.set(path, { added, removed })
    }
  }
  const files: DiffFile[] = []
  const f = nameStatus.split('\0')
  for (let i = 0; i < f.length; i++) {
    const code = f[i]
    if (!code) continue
    const letter = code[0]
    if (letter === 'R' || letter === 'C') {
      const from = f[i + 1] ?? ''
      const to = f[i + 2] ?? ''
      i += 2
      const c = counts.get(to) ?? { added: null, removed: null }
      files.push({ path: to, from, status: letter === 'R' ? 'renamed' : 'added', added: c.added, removed: c.removed, binary: c.added === null })
      continue
    }
    const path = f[i + 1] ?? ''
    i += 1
    const c = counts.get(path) ?? { added: null, removed: null }
    const status = letter === 'A' ? 'added' : letter === 'D' ? 'deleted' : 'modified'
    files.push({ path, status, added: c.added, removed: c.removed, binary: c.added === null && c.removed === null })
  }
  return files
}

export const git = {
  async head(dir: string): Promise<string | null> {
    const r = await run(['git', '-C', dir, 'rev-parse', 'HEAD'])
    return r.code === 0 ? r.out.trim() : null
  },

  /** "3 files changed, 120 insertions(+), 8 deletions(-) · 2 new files" since `since` (or HEAD). */
  async diffStat(dir: string, since: string | null): Promise<string | null> {
    const inside = await run(['git', '-C', dir, 'rev-parse', '--is-inside-work-tree'])
    if (inside.code !== 0) return null
    const diff = await run(['git', '-C', dir, 'diff', '--shortstat', since ?? 'HEAD'])
    const untracked = await run(['git', '-C', dir, 'ls-files', '--others', '--exclude-standard'])
    const newFiles = untracked.code === 0 ? untracked.out.split('\n').filter(Boolean).length : 0
    const parts = [diff.code === 0 ? diff.out.trim() : '', newFiles > 0 ? `${newFiles} untracked file${newFiles === 1 ? '' : 's'}` : '']
    const text = parts.filter(Boolean).join(' · ')
    return text || 'no file changes'
  },

  /**
   * A new branch in its own worktree under <repo>/.claude/worktrees (where Claude Code keeps its
   * own), starting from your last commit, or from `base` (an earlier task's branch, to build on
   * it). Null when the folder isn't a git repo with a commit, or `base` is gone. The branch gets the
   * first name for `text` that's free here and on the remotes, and isn't in `taken` (`naming`: how the machine wants them).
   */
  async worktree(projectDir: string, jobId: number, text: string, base?: string, o: { naming?: Naming; taken?: string[] } = {}): Promise<Worktree | null> {
    const naming = o.naming ?? PLAIN
    const top = await run(['git', '-C', projectDir, 'rev-parse', '--show-toplevel'])
    if (top.code !== 0) return null
    const root = top.out.trim()
    const head = await run(['git', '-C', root, 'rev-parse', '--verify', '--quiet', `${base ?? 'HEAD'}^{commit}`])
    if (head.code !== 0) return null // no commits yet
    const parent = join(root, '.claude', 'worktrees')
    mkdirSync(parent, { recursive: true })
    // Keeps the worktrees out of your repo's `git status`.
    const ignore = join(parent, '.gitignore')
    if (!existsSync(ignore)) writeFileSync(ignore, '*\n')
    const user = naming.branches?.includes('{user}') ? (await gitText(['-C', root, 'config', 'user.name'])).out.trim() : null
    const taken = [...(await branchesOf(root)), ...(o.taken ?? [])]
    const branch = branchNames(naming, { id: jobId, text, user }).find(name => !isTaken(name, taken))
    if (!branch) return null
    const dir = freeFolder(parent, branch.replaceAll('/', '-'))
    const add = await run(['git', '-C', root, 'worktree', 'add', '-b', branch, dir, head.out.trim()])
    if (add.code !== 0) return null
    const own = await gitText(['-C', dir, 'rev-parse', '--git-dir'])
    if (own.code === 0) writeFileSync(join(resolve(dir, own.out.trim()), MARK), `${jobId}\n`)
    await gitText(['-C', root, 'config', branchMark(branch), 'true'])
    const rel = relative(root, realpathSync(projectDir))
    return { dir: rel && !rel.startsWith('..') ? join(dir, rel) : dir, branch, base: head.out.trim() }
  },

  /**
   * The folder's files as they are now, as a git tree in the repo's object store: everything
   * tracked plus untracked files that aren't ignored. Uses a scratch copy of the index, so your
   * index, refs and files are never touched. Null outside git, or when it takes too long.
   */
  async snapshot(dir: string): Promise<string | null> {
    if (!existsSync(dir)) return null
    const where = await gitText(['-C', dir, 'rev-parse', '--git-path', 'index'])
    if (where.code !== 0) return null
    const index = resolve(dir, where.out.trim())
    const scratch = join(tmpdir(), `afterhours-index-${process.pid}-${randomUUID()}`)
    try {
      if (existsSync(index)) copyFileSync(index, scratch)
      const env = { GIT_INDEX_FILE: scratch }
      const add = await gitText(['-C', dir, 'add', '-A'], { env, timeoutMs: 60_000 })
      if (add.code !== 0) return null
      const tree = await gitText(['-C', dir, 'write-tree'], { env })
      return tree.code === 0 && /^[0-9a-f]{40,64}$/.test(tree.out.trim()) ? tree.out.trim() : null
    } finally {
      rmSync(scratch, { force: true })
      rmSync(`${scratch}.lock`, { force: true })
    }
  },

  /** What changed from tree (or commit) `from` to `to`, paths relative to the repo's top. */
  async changes(dir: string, from: string, to: string): Promise<{ files: DiffFile[]; truncated: boolean } | null> {
    const top = await topLevel(dir)
    if (!top) return null
    const base = ['-C', top, 'diff', '--no-color', '--no-ext-diff', '-M', '-z']
    const [numstat, names] = await Promise.all([gitText([...base, '--numstat', from, to]), gitText([...base, '--name-status', from, to])])
    if (numstat.code !== 0 || names.code !== 0) return null
    const files = parseDiffLists(numstat.out, names.out)
    return { files: files.slice(0, MAX_DIFF_FILES), truncated: files.length > MAX_DIFF_FILES }
  },

  /** One file's unified diff between two trees (both paths of a rename). */
  async patch(dir: string, from: string, to: string, path: string, oldPath?: string): Promise<{ patch: string; binary: boolean; truncated: boolean } | null> {
    const top = await topLevel(dir)
    if (!top) return null
    const paths = oldPath && oldPath !== path ? [`:(top)${oldPath}`, `:(top)${path}`] : [`:(top)${path}`]
    const r = await gitBytes(['-C', top, 'diff', '--no-color', '--no-ext-diff', '-M', from, to, '--', ...paths])
    if (r.code !== 0) return null
    const truncated = r.out.length > MAX_PATCH_BYTES
    const text = new TextDecoder().decode(truncated ? r.out.slice(0, MAX_PATCH_BYTES) : r.out)
    const patch = truncated ? text.slice(0, text.lastIndexOf('\n') + 1) : text
    return { patch, binary: /^Binary files .* differ$/m.test(patch) && !/^@@/m.test(patch), truncated }
  },

  /** A file's bytes as `tree` holds it (the path relative to the repo's top). */
  async show(dir: string, tree: string, path: string): Promise<Uint8Array | null> {
    const top = await topLevel(dir)
    if (!top) return null
    const r = await gitBytes(['-C', top, 'cat-file', 'blob', `${tree}:${path}`])
    return r.code === 0 ? r.out : null
  },

  /** The top folder of the repo `dir` is in, or null outside git. */
  top: topLevel,

  /** The tree a commit points at, e.g. the commit a task started from. */
  async treeOf(dir: string, commit: string): Promise<string | null> {
    const r = await gitText(['-C', dir, 'rev-parse', '--verify', '--quiet', `${commit}^{tree}`])
    return r.code === 0 ? r.out.trim() : null
  },

  /**
   * Merges a task's branch into whatever your checkout has checked out, as a merge commit, then
   * removes its worktree and branch. Only into a checkout with nothing uncommitted, and only if it
   * merges cleanly (otherwise nothing changes). `keep`: something is still at work in the
   * worktree, so only what's committed is merged, and the worktree and branch stay. `rest`: the
   * message for what isn't committed there yet.
   */
  async mergeBranch(projectDir: string, branch: string, worktree: string | null, message: string, o: { keep?: boolean; rest?: string } = {}): Promise<{ ok: boolean; text: string }> {
    const top = await topLevel(projectDir)
    if (!top) return { ok: false, text: `${projectDir} isn't a git repo any more.` }
    if (!o.keep && worktree && existsSync(worktree)) await git.commitAll(worktree, o.rest ?? message)
    const dirty = await gitText(['-C', top, 'status', '--porcelain', '--untracked-files=no'])
    if (dirty.code !== 0) return { ok: false, text: 'Git couldn’t read your checkout.' }
    if (dirty.out.trim()) return { ok: false, text: 'Your checkout has uncommitted changes. Commit or stash them, then merge.' }
    const current = (await gitText(['-C', top, 'branch', '--show-current'])).out.trim()
    if (!current) return { ok: false, text: 'Your checkout isn’t on a branch, so there’s nothing to merge into.' }
    if (current === branch) return { ok: false, text: `Your checkout is on ${branch} already.` }
    const named = (await gitText(['-C', top, 'config', 'user.email'])).out.trim() !== ''
    const identity = named ? [] : NOBODY
    const merge = await gitText(['-C', top, ...identity, 'merge', '--no-ff', '--no-edit', '-m', message, branch], { timeoutMs: 120_000 })
    if (merge.code !== 0) {
      await gitText(['-C', top, 'merge', '--abort'])
      return { ok: false, text: `${branch} doesn’t merge cleanly into ${current}. Merge it on the computer.` }
    }
    if (!o.keep) await git.discardBranch(projectDir, branch, worktree, { merged: true })
    return { ok: true, text: `Merged ${branch} into ${current}.` }
  },

  /** The branch checked out in `dir`; null outside git, or on no branch. */
  async branchOf(dir: string): Promise<string | null> {
    const r = await gitText(['-C', dir, 'branch', '--show-current'])
    return r.code === 0 ? r.out.trim() || null : null
  },

  /**
   * Throws away everything uncommitted in a worktree we made (what git ignores stays: installed
   * dependencies, .env). Never anywhere else, so never in your checkout: false there.
   */
  async dropChanges(dir: string): Promise<boolean> {
    const top = await ourWorktree(dir)
    if (!top) return false
    const reset = await gitText(['-C', top, 'reset', '--hard', '--quiet'])
    const clean = await gitText(['-C', top, 'clean', '-fd', '--quiet'], { timeoutMs: 60_000 })
    return reset.code === 0 && clean.code === 0
  },

  /**
   * Moves a worktree's branch up to what your checkout has, when your checkout already holds all
   * of the branch's commits (it was merged, or has none yet) and nothing is uncommitted there: the
   * next work starts from the latest. Returns whether it moved.
   */
  async catchUp(projectDir: string, dir: string): Promise<boolean> {
    const top = await ourWorktree(dir)
    const [mine, yours] = [top && (await git.head(top)), await git.head(projectDir)]
    if (!top || !mine || !yours || mine === yours) return false
    if ((await gitText(['-C', top, 'merge-base', '--is-ancestor', mine, yours])).code !== 0) return false
    if ((await gitText(['-C', top, 'status', '--porcelain'])).out.trim()) return false
    return (await gitText(['-C', top, 'merge', '--ff-only', '--quiet', yours])).code === 0
  },

  /** Goes on on a new branch in a worktree, from where it is, uncommitted changes and all. False when the name is taken. */
  async branchOff(dir: string, name: string): Promise<boolean> {
    const top = await ourWorktree(dir)
    if (!top || isTaken(name, await branchesOf(top))) return false
    if ((await gitText(['-C', top, 'switch', '--quiet', '-c', name])).code !== 0) return false
    await gitText(['-C', top, 'config', branchMark(name), 'true'])
    return true
  },

  /** Removes a branch and its worktree when it holds nothing of its own: no commit that no other branch has. */
  async removeEmpty(projectDir: string, branch: string, worktree: string): Promise<boolean> {
    const top = await topLevel(projectDir)
    if (!top || !(await ourWorktree(worktree))) return false
    const own = await gitText(['-C', top, 'rev-list', '--max-count=1', `refs/heads/${branch}`, '--not', `--exclude=${branch}`, '--branches', '--remotes'])
    if (own.code !== 0 || own.out.trim()) return false
    return (await git.discardBranch(projectDir, branch, worktree)).ok
  },

  /** Removes a task's worktree and its branch (merged: only if git agrees it's merged). */
  async discardBranch(projectDir: string, branch: string, worktree: string | null, o: { merged?: boolean } = {}): Promise<{ ok: boolean; text: string }> {
    const top = await topLevel(projectDir)
    if (!top) return { ok: false, text: `${projectDir} isn't a git repo any more.` }
    if (worktree && existsSync(worktree)) {
      const root = (await topLevel(worktree)) ?? worktree
      await gitText(['-C', top, 'worktree', 'remove', '--force', root])
    }
    await gitText(['-C', top, 'worktree', 'prune'])
    const del = await gitText(['-C', top, 'branch', o.merged ? '-d' : '-D', branch])
    return del.code === 0 ? { ok: true, text: `Removed ${branch}.` } : { ok: false, text: `Couldn’t remove ${branch}.` }
  },

  /** Pushes a task's branch to `origin` and opens a pull request with GitHub's `gh`. */
  async pullRequest(dir: string, branch: string, title: string, body: string): Promise<{ ok: boolean; text: string; url?: string }> {
    const gh = Bun.which('gh')
    if (!gh) return { ok: false, text: 'GitHub’s gh isn’t installed on this machine.' }
    const top = await topLevel(dir)
    if (!top) return { ok: false, text: 'The task’s folder isn’t a git repo any more.' }
    const remote = await gitText(['-C', top, 'remote', 'get-url', 'origin'])
    if (remote.code !== 0) return { ok: false, text: 'The repo has no origin to push to.' }
    const push = await gitText(['-C', top, 'push', '-u', 'origin', branch], { timeoutMs: 120_000 })
    if (push.code !== 0) return { ok: false, text: `Couldn’t push ${branch} to origin.` }
    const proc = Bun.spawn([gh, 'pr', 'create', '--head', branch, '--title', title, '--body', body], { cwd: top, env: cleanEnv(), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' })
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
    if (code !== 0) return { ok: false, text: `gh couldn’t open the pull request: ${err.trim().split('\n')[0] ?? 'unknown error'}` }
    const url = out.trim().split('\n').pop() ?? ''
    return { ok: true, text: `Opened ${url}`, url }
  },

  /** Commits everything changed in a task's worktree, so its branch holds the work. */
  async commitAll(dir: string, message: string): Promise<boolean> {
    await run(['git', '-C', dir, 'add', '-A'])
    const unchanged = await run(['git', '-C', dir, 'diff', '--cached', '--quiet'])
    if (unchanged.code === 0) return false
    const named = (await run(['git', '-C', dir, 'config', 'user.email'])).out.trim() !== ''
    const identity = named ? [] : NOBODY
    return (await run(['git', '-C', dir, ...identity, 'commit', '--no-verify', '-m', message])).code === 0
  },
}
