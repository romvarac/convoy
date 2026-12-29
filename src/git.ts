/// <reference types="node" />
import { existsSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { run, ToolError } from './exec'
import type { Config } from './config'
import type { TicketKeys } from './keys'
import type { BranchChanges, ChangedFile } from './protocol'
import type { GitBranch, GitRepo } from './rules'

/** How dev branches end, the likelier first: `shop-dev`, `shopdev` or `deploy-test`, but not `latest`. */
const DEV_ENDINGS = ['dev', '-test']
const devEnding = (name: string) => DEV_ENDINGS.findIndex((ending) => name.endsWith(ending))
const isDevName = (name: string) => devEnding(name) !== -1

export const LOCAL = 'refs/heads/'
export const ORIGIN = 'refs/remotes/origin/'
const FETCH_TIMEOUT_MS = 45_000
// Long, as stopping git halfway would leave files of both branches.
export const CHANGE_TIMEOUT_MS = 60_000
// By default git replaces an ignored file, such as a local .env, without a word.
export const KEEP_IGNORED = '--no-overwrite-ignore'
const SKIPPED_FOLDERS = new Set(['node_modules'])

/** Repos up to two folders below `root`. */
export async function findRepos(root: string): Promise<string[]> {
  const search = async (folder: string, depth: number): Promise<string[]> => {
    const entries = await readdir(folder, { withFileTypes: true })
    const children = entries
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && !SKIPPED_FOLDERS.has(entry.name))
      .map((entry) => join(folder, entry.name))
    const found = await Promise.all(
      children.map((child) => {
        if (existsSync(join(child, '.git'))) return [child]
        return depth > 1 ? search(child, depth - 1) : []
      })
    )
    return found.flat()
  }
  return search(root, 2)
}

type Ref = { name: string; sha: string; at: number }

/**
 * The names of the settings a repo brings itself, included files too. The person's global settings
 * are theirs to trust, but a repo folder copied from someone else may hold harmful ones.
 */
async function ownSettings(path: string): Promise<string[]> {
  const out = await run('git', ['config', '--includes', '--show-scope', '--name-only', '--null', '--list'], path)
  const fields = out.split('\0')
  // Scope and name alternate.
  return fields.filter((_, index) => index % 2 === 1 && ['local', 'worktree'].includes(fields[index - 1]))
}

// `[^]` rather than `.` in both, as a name can hold line separators.
const RUNS_ON_STATUS = /^filter\.[^]*\.(clean|process)$/
/**
 * For fetching and changing files. A list of what is allowed: other settings can start programs, send
 * the sign-in through a proxy or turn off certificate checks, and git keeps adding more.
 */
const SAFE_SETTINGS = new RegExp(`^(${[
  '(extensions|pull|rebase|user)\\.[^]*',
  // Not all: push options can tell GitLab to do more than take the commits.
  'push\\.(default|autosetupremote|followtags)',
  'branch\\.[^]*\\.(remote|merge|rebase|pushremote|description|vscode-merge-base|gh-merge-base)',
  'submodule\\.[^]*\\.(active|url|branch)',
  // Only what LFS writes itself: its other settings can name programs, which checking out files starts.
  'lfs\\.(repositoryformatversion|[^]*\\.(access|locksverify))',
  'core\\.(bare|filemode|ignorecase|precomposeunicode|symlinks|longpaths|autocrlf|eol|safecrlf|logallrefupdates|repositoryformatversion)',
  // Overridden on every call.
  'core\\.(hookspath|fsmonitor)',
  'remote\\.[^]*\\.(url|pushurl|fetch|prune|tagopt|gh-resolved|glab-resolved[a-z-]*)',
  'fetch\\.prune',
  // What they include is in the list as well.
  'include\\.path|includeif\\.[^]*\\.path'
].join('|')})$`)

export async function requireSafeSettings(path: string, action: string): Promise<void> {
  const unsafe = (await ownSettings(path)).find((name) => !SAFE_SETTINGS.test(name))
  if (unsafe) throw new Error(`not ${action}, as its own git settings have ${JSON.stringify(unsafe)}, which may be unsafe`)
}

export async function readStatus(path: string): Promise<string> {
  const filter = (await ownSettings(path)).find((name) => RUNS_ON_STATUS.test(name))
  if (filter) throw new Error(`not read, as its own git settings run a program (${JSON.stringify(filter)})`)
  // Looking inside submodules would apply their settings, which were not checked.
  return run('git', ['status', '--porcelain', '--ignore-submodules=dirty'], path)
}

/** Updates `origin/*` only, whatever refspec the repo sets: that could write to its branches. */
export async function fetchOrigin(path: string): Promise<void> {
  await requireSafeSettings(path, 'fetched')
  await run('git', [
    'fetch', '--quiet', '--no-tags', '--no-recurse-submodules', '--no-auto-maintenance',
    // Empty: otherwise the repo's own refspec is applied as well.
    '--refmap=',
    'origin', '+refs/heads/*:refs/remotes/origin/*'
  ], path, FETCH_TIMEOUT_MS)
  // Only dev branches are forgotten once GitLab deletes them: a merged ticket branch still tells what was pushed.
  if (!(await readRefs(path, ORIGIN)).some(({ name }) => isDevName(name))) return
  await run('git', [
    'fetch', '--quiet', '--prune', '--no-tags', '--no-recurse-submodules', '--no-auto-maintenance', '--refmap=',
    'origin', ...DEV_ENDINGS.map((ending) => `+refs/heads/*${ending}:refs/remotes/origin/*${ending}`)
  ], path, FETCH_TIMEOUT_MS)
}

export async function readRefs(path: string, prefix: string): Promise<Ref[]> {
  const out = await run('git', ['for-each-ref', '--format=%(refname) %(objectname) %(committerdate:unix)', prefix], path)
  return out.split('\n').filter(Boolean).map((line) => {
    const [name, sha, seconds] = line.split(' ')
    return { name: name.slice(prefix.length), sha, at: Number(seconds) * 1000 }
  })
}

async function readBranch(
  path: string,
  local: Ref,
  { origin, released, dev, isDev }: { origin: Ref | undefined; released: Ref | undefined; dev: string | undefined; isDev: boolean }
): Promise<GitBranch> {
  let ahead = 0
  let behind = 0
  if (origin && origin.sha !== local.sha) {
    const out = await run('git', ['rev-list', '--left-right', '--count', `${local.sha}...${origin.sha}`], path)
    ;[ahead, behind] = out.trim().split(/\s+/).map(Number)
  }
  return {
    name: local.name,
    originSha: origin?.sha ?? null,
    ahead,
    behind,
    lastCommitAt: Math.max(local.at, origin?.at ?? 0),
    unreleasedAt: released ? await readUnreleasedAt(path, [local.sha, origin?.sha ?? local.sha], released) : null,
    isDev,
    behindRelease: released ? await countNew(path, local.sha, released.sha) : null,
    // Its own line only, or merging the release branch in would add every commit of that.
    notInDev: dev ? await countNew(path, `${ORIGIN}${dev}`, local.sha, '--first-parent') : null
  }
}

async function readUnreleasedAt(path: string, shas: string[], released: Ref): Promise<number | null> {
  const out = await run('git', [
    'log', '-1', '--no-show-signature', '--no-merges', '--first-parent', '--format=%ct', ...shas, '--not', released.sha
  ], path)
  return out.trim() ? Number(out) * 1000 : null
}

/** Only commits made on the branch itself: merged-in tickets and the release branch are other work. */
async function readLastOwn(path: string, shas: string[], released: Ref | undefined): Promise<GitRepo['lastOwn']> {
  // `git config` exits 1 when no address is set, which means no commit can be told apart as theirs.
  const email = await run('git', ['config', 'user.email'], path).then((out) => out.trim(), () => '')
  if (!email || shas.length === 0) return null
  const out = await run('git', [
    'log', '-1', '--no-show-signature', '--no-merges', '--first-parent', '--fixed-strings', `--author=<${email}>`, '--format=%ct %s',
    ...shas, ...(released ? ['--not', released.sha] : [])
  ], path)
  const match = /^(\d+) (.*)/.exec(out)
  return match ? { at: Number(match[1]) * 1000, subject: match[2] } : null
}

function projectOf(remoteUrl: string): string {
  const match = /^(?:[a-z]+:\/\/[^/]+\/|[^/:]+:)(.+?)(?:\.git)?\/?$/.exec(remoteUrl.trim())
  if (!match) throw new Error(`cannot read the GitLab project from ${remoteUrl.trim()}`)
  return match[1]
}

export async function readRepo(
  path: string,
  key: string,
  { keys, releaseBranch, devBranches: devByRepo }: Pick<Config, 'keys' | 'releaseBranch' | 'devBranches'>
): Promise<GitRepo> {
  const [locals, origins, current, status, remote] = await Promise.all([
    readRefs(path, LOCAL),
    readRefs(path, ORIGIN),
    run('git', ['branch', '--show-current'], path),
    readStatus(path),
    run('git', ['remote', 'get-url', 'origin'], path)
  ])
  const mine = locals.filter((ref) => keys.isIn(ref.name, key))
  const originOf = (ref: Ref) => origins.find((origin) => origin.name === ref.name)
  const released = origins.find((ref) => ref.name === releaseBranch)
  const setDev = devByRepo.get(basename(path))
  const isDev = (name: string) => name !== releaseBranch && (name === setDev || isDevName(name))
  // One dev branch often takes every ticket, so its name says nothing about this one.
  const devBranches = origins.filter(({ name }) => isDev(name) && (!setDev || name === setDev))
    .map(({ name, at }) => ({ name, lastCommitAt: at })).sort((a, b) => devEnding(a.name) - devEnding(b.name) || b.lastCommitAt - a.lastCommitAt)
  const tips = mine.flatMap((ref) => [ref.sha, originOf(ref)?.sha ?? ref.sha])
  const [branches, lastOwn] = await Promise.all([
    Promise.all(mine.map((ref) => readBranch(path, ref, { origin: originOf(ref), released, dev: devBranches[0]?.name, isDev: isDev(ref.name) }))),
    readLastOwn(path, tips, released)
  ])
  return {
    name: basename(path),
    project: projectOf(remote),
    currentBranch: current.trim() || null,
    dirty: status !== '',
    branches,
    devBranches,
    lastOwn
  }
}

export async function readBranchKeys(path: string, keys: TicketKeys): Promise<{ key: string; lastCommitAt: number; names: string[] }[]> {
  const newest = new Map<string, { lastCommitAt: number; names: string[] }>()
  for (const ref of await readRefs(path, LOCAL)) {
    // The name of a dev branch says how it is used, not what the ticket is about.
    const name = isDevName(ref.name) ? '' : keys.nameIn(ref.name)
    for (const key of keys.findIn(ref.name)) {
      const seen = newest.get(key) ?? { lastCommitAt: 0, names: [] }
      newest.set(key, { lastCommitAt: Math.max(ref.at, seen.lastCommitAt), names: name ? [...seen.names, name] : seen.names })
    }
  }
  return [...newest].map(([key, found]) => ({ key, ...found }))
}

// No renames: a renamed file shows as deleted and new. A repo's own diff programs never run.
const DIFF = ['diff', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color', '--submodule=short']
// Orca draws at most 16 KiB in one text, and 5000 elements in a panel.
const DIFF_MAX_BYTES = 15_500
const FILES_MAX = 200

/** From where the branch left the release branch to its newest local commit. */
async function readRange(path: string, branch: string, releaseBranch: string): Promise<[string, string]> {
  const [locals, origins] = await Promise.all([readRefs(path, LOCAL), readRefs(path, ORIGIN)])
  const tip = locals.find((ref) => ref.name === branch)
  if (!tip) throw new Error(`no branch ${branch} here`)
  const released = origins.find((ref) => ref.name === releaseBranch)
  if (!released) throw new Error(`no origin/${releaseBranch} here; check the Release branch setting, or fetch`)
  return [(await run('git', ['merge-base', released.sha, tip.sha], path)).trim(), tip.sha]
}

const KINDS: Record<string, ChangedFile['kind']> = { A: 'new', D: 'deleted' }

export async function readChanges(path: string, branch: string, releaseBranch: string): Promise<BranchChanges> {
  const range = await readRange(path, branch, releaseBranch)
  const fields = (await run('git', [...DIFF, '--raw', '--numstat', '-z', ...range], path)).split('\0')
  const kinds = new Map<string, ChangedFile['kind']>()
  const files: ChangedFile[] = []
  for (let i = 0; i < fields.length; i++) {
    // Raw entries come first, `:modes shas STATUS` and then the path; numstat has all in one field.
    if (fields[i].startsWith(':')) {
      const status = fields[i].slice(-1)
      kinds.set(fields[++i], KINDS[status] ?? 'changed')
      continue
    }
    const match = /^(\d+|-)\t(\d+|-)\t([^]+)$/.exec(fields[i])
    if (!match) continue
    const count = (text: string) => (text === '-' ? null : Number(text))
    files.push({ path: match[3], kind: kinds.get(match[3]) ?? 'changed', added: count(match[1]), removed: count(match[2]) })
  }
  const total = (side: 'added' | 'removed') => files.reduce((sum, file) => sum + (file[side] ?? 0), 0)
  return { branch, files: files.slice(0, FILES_MAX), fileCount: files.length, added: total('added'), removed: total('removed') }
}

export async function readDiff(
  path: string,
  branch: string,
  file: string,
  releaseBranch: string
): Promise<{ diff: string; isCut: boolean }> {
  const range = await readRange(path, branch, releaseBranch)
  const out = await run('git', ['--literal-pathspecs', ...DIFF, ...range, '--', file], path)
  if (!out) throw new Error(`no changes in ${file}`)
  // The lines before the first change only repeat the path.
  const start = out.search(/^(@@|Binary files)/m)
  const diff = start === -1 ? out : out.slice(start)
  if (Buffer.byteLength(diff) <= DIFF_MAX_BYTES) return { diff, isCut: false }
  const head = Buffer.from(diff).subarray(0, DIFF_MAX_BYTES)
  return { diff: head.subarray(0, head.lastIndexOf('\n') + 1).toString(), isCut: true }
}

/** Checks out a local branch. Any uncommitted file stops it, so work never moves to another branch. */
export async function switchBranch(path: string, branch: string): Promise<void> {
  await requireSafeSettings(path, 'switched')
  if (await readStatus(path)) throw new Error('not switched: this repo has uncommitted files')
  await run('git', ['switch', '--quiet', '--no-guess', '--no-recurse-submodules', KEEP_IGNORED, branch], path, CHANGE_TIMEOUT_MS)
}

/** Only ever moves forward. Git itself refuses when that would overwrite an uncommitted file. */
export async function pullBranch(path: string, branch: string): Promise<void> {
  const current = (await run('git', ['branch', '--show-current'], path)).trim()
  if (current !== branch) throw new Error(`not pulled: ${branch} is not checked out, so switch to it first`)
  await fetchOrigin(path)
  const target = `${ORIGIN}${branch}`
  const own = Number(await run('git', ['rev-list', '--count', `${target}..HEAD`], path))
  if (own > 0) throw new Error(`not pulled: the branch has ${own} commit${own === 1 ? '' : 's'} that GitLab does not have`)
  await moveForward(path, target)
}

export const commits = (count: number) => `${count} commit${count === 1 ? '' : 's'}`

/** How many commits `to` has that `from` does not. */
export const countNew = async (path: string, from: string, to: string, ...options: string[]) =>
  Number(await run('git', ['rev-list', '--count', ...options, `${from}..${to}`], path))

export async function requireOrigin(path: string, branch: string): Promise<string> {
  const ref = (await readRefs(path, ORIGIN)).find(({ name }) => name === branch)
  if (!ref) throw new Error(`not merged: GitLab has no branch ${branch}`)
  return ref.sha
}

const CONFLICTS_SHOWN = 5

/** A merge that stopped at conflicts, before anything was changed. */
export class ConflictError extends Error {}

/** The files of `theirs` merged into `ours`, with marks in the conflicting ones, made without touching the repo's own. */
export async function mergeTree(path: string, ours: string, theirs: string): Promise<{ tree: string; conflicts: string[] }> {
  const args = ['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', ours, theirs]
  const out = await run('git', args, path).catch((error) => {
    // 1 means conflicts: the tree, then each file.
    if (error instanceof ToolError && error.code === 1) return error.stdout
    throw error
  })
  const [tree, ...conflicts] = out.split('\0').filter(Boolean)
  return { tree, conflicts }
}

/** `side` names the other one. */
async function mergeFiles(path: string, ours: string, theirs: string, side: string): Promise<string> {
  const { tree, conflicts } = await mergeTree(path, ours, theirs)
  if (conflicts.length === 0) return tree
  const more = conflicts.length > CONFLICTS_SHOWN ? ` and ${conflicts.length - CONFLICTS_SHOWN} more` : ''
  throw new ConflictError(`not merged: ${side} conflicts in ${conflicts.slice(0, CONFLICTS_SHOWN).join(', ')}${more}. Nothing was changed`)
}

/** A commit that merges `theirs` into `ours`, or `theirs` itself when `ours` has nothing of its own. Moves no branch. */
export async function mergeCommits(path: string, ours: string, theirs: string, side: string, message: string): Promise<string> {
  if (await countNew(path, theirs, ours) === 0) return theirs
  const files = await mergeFiles(path, ours, theirs, side)
  return (await run('git', ['commit-tree', files, '-p', ours, '-p', theirs, '-m', message], path)).trim()
}

/** Moves the checked-out branch forward. Git refuses when that would overwrite an uncommitted or ignored file. */
export const moveForward = (path: string, target: string) =>
  run('git', ['merge', '--ff-only', '--quiet', '--no-autostash', '--no-verify-signatures', KEEP_IGNORED, target], path, CHANGE_TIMEOUT_MS)

export const currentBranchOf = async (path: string) => (await run('git', ['branch', '--show-current'], path)).trim()

/** The release branch as GitLab has it, once `branch` is ready to take it. */
export async function requireLatest(path: string, branch: string, releaseBranch: string): Promise<string> {
  if (await currentBranchOf(path) !== branch) throw new Error(`not merged: ${branch} is not checked out, so switch to it first`)
  await fetchOrigin(path)
  if (await readStatus(path)) throw new Error('not merged: this repo has uncommitted files')
  const pushed = (await readRefs(path, ORIGIN)).find(({ name }) => name === branch)
  const missing = pushed ? await countNew(path, 'HEAD', pushed.sha) : 0
  if (missing > 0) throw new Error(`not merged: GitLab has ${commits(missing)} this branch does not have, so pull first`)
  return requireOrigin(path, releaseBranch)
}

/** Merges the release branch, as GitLab has it, into the checked-out branch. Says what it did. */
export async function getLatest(path: string, branch: string, releaseBranch: string): Promise<string> {
  const latest = await requireLatest(path, branch, releaseBranch)
  const count = await countNew(path, 'HEAD', latest)
  if (count === 0) return `Already has the latest ${releaseBranch}.`
  // On the side first: `git merge` would stop halfway at a conflict, and keeps ignored files only when moving forward.
  const head = (await run('git', ['rev-parse', 'HEAD'], path)).trim()
  await moveForward(path, await mergeCommits(path, head, latest, releaseBranch, `Merge branch '${releaseBranch}' into ${branch}`))
  return `Merged ${commits(count)} from ${releaseBranch}. Not pushed yet.`
}

/** A repo can name other addresses to push to than the one it fetches from. */
export async function requireOneAddress(path: string): Promise<void> {
  const out = await run('git', ['config', '--includes', '--null', '--get-regexp', '^remote\\.origin\\.(push)?url$'], path)
  // Each is the name, a line break and the address.
  const addresses = new Set(out.split('\0').filter(Boolean).map((entry) => entry.slice(entry.indexOf('\n') + 1)))
  if (addresses.size !== 1) throw new Error('not pushed: this repo pushes to another address than it fetches from')
}

/** Refused unless GitLab's branch is still at `seen` (empty: not there): a plain push would bring back a deleted one. */
export async function push(path: string, sha: string, branch: string, seen: string, ...options: string[]): Promise<void> {
  const ref = `${LOCAL}${branch}`
  try {
    await run('git', [
      'push', '--quiet', '--no-follow-tags', '--recurse-submodules=no', `--force-with-lease=${ref}:${seen}`, ...options, 'origin', `${sha}:${ref}`
    ], path, CHANGE_TIMEOUT_MS)
  } catch (error) {
    if (!(error as Error).message.includes('stale info')) throw error
    throw new Error(`not pushed: GitLab moved or deleted ${branch} since it was read`, { cause: error })
  }
}

/** Pushes a branch that has every commit GitLab has of it. Says what it did. */
export async function pushBranch(path: string, branch: string): Promise<string> {
  await requireOneAddress(path)
  await fetchOrigin(path)
  const local = `${LOCAL}${branch}`
  const pushed = (await readRefs(path, ORIGIN)).find(({ name }) => name === branch)
  if (!pushed) {
    // From the branch by name, as only that can be linked to the one on GitLab for later pulls.
    await push(path, local, branch, '', '--set-upstream')
    return `Pushed ${branch}, which is new on GitLab.`
  }
  const missing = await countNew(path, local, pushed.sha)
  if (missing > 0) throw new Error(`not pushed: GitLab has ${commits(missing)} this branch does not have, so pull or merge those first`)
  const count = await countNew(path, pushed.sha, local)
  if (count === 0) return 'GitLab already has every commit of this branch.'
  await push(path, local, branch, pushed.sha)
  return `Pushed ${commits(count)} to ${branch}.`
}

export async function requirePushed(path: string, branch: string, pushed: string): Promise<void> {
  const unpushed = await countNew(path, pushed, `${LOCAL}${branch}`)
  if (unpushed > 0) throw new Error(`not merged: the branch has ${commits(unpushed)} that GitLab does not have, so push first`)
}

/** Merges `branch` into `dev`, both as GitLab has them, and pushes `dev`. Checks nothing out. Says what it did. */
export async function mergeToDev(path: string, branch: string, dev: string): Promise<string> {
  await requireOneAddress(path)
  await fetchOrigin(path)
  const [source, target] = [await requireOrigin(path, branch), await requireOrigin(path, dev)]
  await requirePushed(path, branch, source)
  if (await countNew(path, target, source) === 0) return `${dev} already has this branch.`
  const merged = await mergeCommits(path, target, source, dev, `Merge branch '${branch}' into ${dev}`)
  await push(path, merged, dev, target)
  return `Merged into ${dev} and pushed.`
}
