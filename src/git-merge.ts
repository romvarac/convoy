/// <reference types="node" />
// Everything that changes a repo's branches or GitLab. Merges are made on the side first, so a conflict changes nothing.
import { run, ToolError } from './exec'
import { commits, countNew, currentBranchOf, fetchOrigin, LOCAL, ORIGIN, readRefs, readStatus, requireSafeSettings } from './git'

// Long, as stopping git halfway would leave files of both branches.
export const CHANGE_TIMEOUT_MS = 60_000
// By default git replaces an ignored file, such as a local .env, without a word.
export const KEEP_IGNORED = '--no-overwrite-ignore'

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



export async function requireOrigin(path: string, branch: string): Promise<string> {
  const ref = (await readRefs(path, ORIGIN)).find(({ name }) => name === branch)
  if (!ref) throw new Error(`not merged: GitLab has no branch ${branch}`)
  return ref.sha
}

const FILES_SHOWN = 5
export const listFiles = (files: string[]) => files.slice(0, FILES_SHOWN).join(', ') + (files.length > FILES_SHOWN ? ` and ${files.length - FILES_SHOWN} more` : '')

/** A merge that stopped at conflicts in `files`. */
export class ConflictError extends Error {
  constructor(message: string, readonly files: string[]) {
    super(message)
  }
}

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
  throw new ConflictError(`not merged: ${side} conflicts in ${listFiles(conflicts)}. Nothing was changed`, conflicts)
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

/** Points a local branch elsewhere. Unlike `update-ref`, refuses one that is checked out, here or in another worktree. */
export const moveBranch = (path: string, branch: string, target: string) =>
  run('git', ['branch', '--quiet', '--force', '--no-track', branch, target], path)

/**
 * Moves the person's own copy of a shared branch to `latest`, as they may work from it. Says what it did, and
 * never fails: what was asked for is done without it.
 */
export async function updateLocal(path: string, shared: string, latest: string): Promise<string> {
  try {
    const local = (await readRefs(path, LOCAL)).find(({ name }) => name === shared)
    if (!local || local.sha === latest) return ''
    const own = await countNew(path, latest, local.sha)
    if (own > 0) return ` Your local ${shared} has ${commits(own)} of its own, so it was left as it is.`
    await moveBranch(path, shared, latest)
  } catch (error) {
    return ` Your local ${shared} was left as it is: ${(error as Error).message}`
  }
  return ` Your local ${shared} is up to date too.`
}

/** Merges the release branch, as GitLab has it, into the checked-out branch, and updates the local one. Says what it did. */
export async function getLatest(path: string, branch: string, releaseBranch: string): Promise<string> {
  const latest = await requireLatest(path, branch, releaseBranch)
  const count = await countNew(path, 'HEAD', latest)
  if (count === 0) return `Already has the latest ${releaseBranch}.${await updateLocal(path, releaseBranch, latest)}`
  // On the side first: `git merge` would stop halfway at a conflict, and keeps ignored files only when moving forward.
  const head = (await run('git', ['rev-parse', 'HEAD'], path)).trim()
  await moveForward(path, await mergeCommits(path, head, latest, releaseBranch, `Merge branch '${releaseBranch}' into ${branch}`))
  return `Merged ${commits(count)} from ${releaseBranch}. Not pushed yet.${await updateLocal(path, releaseBranch, latest)}`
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
  if (await countNew(path, target, source) === 0) return `${dev} already has this branch.${await updateLocal(path, dev, target)}`
  const merged = await mergeCommits(path, target, source, dev, `Merge branch '${branch}' into ${dev}`)
  await push(path, merged, dev, target)
  return `Merged into ${dev} and pushed.${await updateLocal(path, dev, merged)}`
}
