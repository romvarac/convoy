/// <reference types="node" />
// A merge with conflicts that the person resolves in their editor. What is under way is read from git
// itself each time, so it is also seen after a restart, or when the editor made the commit.
import { lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { run, ToolError } from './exec'
import { commits, countNew, fetchOrigin, LOCAL, ORIGIN, readRefs, readStatus, requireSafeSettings } from './git'
import { CHANGE_TIMEOUT_MS, ConflictError, KEEP_IGNORED, listFiles, mergeCommits, mergeTree, moveBranch, moveForward, push, requireLatest, requireOneAddress, requireOrigin, requirePushed, switchBranch, updateLocal } from './git-merge'
import type { MergeView } from './protocol'
import type { GitRepo } from './rules'

type Merge = Pick<MergeView, 'branch' | 'into' | 'from'>
const isToDev = ({ branch, into }: Merge) => into !== branch
const messageOf = ({ into, from }: Merge) => `Merge branch '${from}' into ${into}`
const catchUpMessage = (dev: string) => `Merge branch '${dev}' of GitLab`

async function shaOf(path: string, name: string): Promise<string | null> {
  try {
    return (await run('git', ['rev-parse', '--quiet', '--verify', `${name}^{commit}`], path)).trim()
  } catch (error) {
    if (error instanceof ToolError && error.code === 1) return null
    throw error
  }
}

const MARKS = /^(<{7,}|>{7,})( |$)/m

/** Files that git still lists as conflicting and that show no sign of having been resolved. */
async function readLeft(path: string): Promise<string[]> {
  const stages = new Map<string, Map<string, string>>()
  for (const entry of (await run('git', ['ls-files', '--unmerged', '-z'], path)).split('\0').filter(Boolean)) {
    const [, sha, stage] = entry.slice(0, entry.indexOf('\t')).split(' ')
    const file = entry.slice(entry.indexOf('\t') + 1)
    stages.set(file, (stages.get(file) ?? new Map<string, string>()).set(stage, sha))
  }
  const isLeft = async ([file, shas]: [string, Map<string, string>]) => {
    const ours = shas.get('2')
    // Git writes no marks when one side deleted the file, so only staging it tells what was decided.
    if (!ours || !shas.has('3')) return true
    const info = await lstat(join(path, file)).catch(() => null)
    if (!info?.isFile() || MARKS.test(await readFile(join(path, file), 'utf8'))) return true
    // Nor for a binary file: it stays as ours, which looks the same as not having decided.
    return (await run('git', ['hash-object', '--', file], path)).trim() === ours
  }
  const files = [...stages]
  const left = await Promise.all(files.map(isLeft))
  return files.filter((_, index) => left[index]).map(([file]) => file)
}

/** What each commit that GitLab lacks merged into the checked-out branch, the newest first; null for one that is no merge. */
async function readTaken(path: string, pushed: string): Promise<(string | null)[]> {
  const out = await run('git', ['rev-list', '--first-parent', '--parents', `${pushed}..HEAD`], path)
  return out.split('\n').filter(Boolean).map((line) => line.split(' ')[2] ?? null)
}

/** How many commits of `sha` are in none of `refs`. */
const countOutside = async (path: string, sha: string, refs: string[]) =>
  Number(await run('git', ['rev-list', '--count', sha, '--not', ...refs], path))

type Branch = GitRepo['branches'][number]
const refsOf = ({ name, originSha }: Branch) => [`${LOCAL}${name}`, ...(originSha === null ? [] : [originSha])]

/** The ticket branch that was merged. It may have moved on since, as teammates push to it too. */
async function findSource(path: string, own: Branch[], taken: (string | null)[]): Promise<Branch | undefined> {
  const shas = taken.filter((sha) => sha !== null)
  const exact = own.find(({ originSha }) => originSha !== null && shas.includes(originSha))
  if (exact) return exact
  for (const branch of own) for (const sha of shas) if (await countOutside(path, sha, refsOf(branch)) === 0) return branch
}

/** The merge of this ticket that is under way in the repo, or committed to a dev branch but not pushed. */
export async function readMerge(
  path: string,
  { currentBranch, branches, devBranches }: Pick<GitRepo, 'currentBranch' | 'branches' | 'devBranches'>,
  releaseBranch: string
): Promise<MergeView | null> {
  if (currentBranch === null) return null
  const own = branches.filter(({ isDev }) => !isDev)
  const isOnDev = devBranches.some(({ name }) => name === currentBranch)
  if (!isOnDev && !own.some(({ name }) => name === currentBranch)) return null
  const incoming = await shaOf(path, 'MERGE_HEAD')
  if (!isOnDev) {
    if (!incoming || await countNew(path, `${ORIGIN}${releaseBranch}`, incoming) > 0) return null
    return { branch: currentBranch, into: currentBranch, from: releaseBranch, left: await readLeft(path), isCommitted: false }
  }
  const pushed = `${ORIGIN}${currentBranch}`
  const taken = [...await readTaken(path, pushed), ...(incoming ? [incoming] : [])]
  const branch = await findSource(path, own, taken)
  if (!branch) return null
  // Other commits that only this Mac has would be pushed along, so those are left to the person.
  for (const sha of taken) if (sha === null || await countOutside(path, sha, [pushed, ...refsOf(branch)]) > 0) return null
  return { branch: branch.name, into: currentBranch, from: branch.name, left: await readLeft(path), isCommitted: !incoming }
}

/** Checks out the dev branch as GitLab has it. */
async function switchToDev(path: string, dev: string, target: string): Promise<void> {
  if ((await readRefs(path, LOCAL)).some(({ name }) => name === dev)) {
    const own = await countNew(path, target, `${LOCAL}${dev}`)
    if (own > 0) throw new Error(`not started: your local ${dev} has ${commits(own)} that GitLab does not have`)
    await switchBranch(path, dev)
    return void await moveForward(path, target)
  }
  await run('git', ['switch', '--quiet', '--no-recurse-submodules', KEEP_IGNORED, '--track', '--create', dev, `${ORIGIN}${dev}`], path, CHANGE_TIMEOUT_MS)
}

/** Merges into the checked-out branch and leaves conflicts in the files. */
async function mergeInPlace(path: string, theirs: string, message: string): Promise<void> {
  const { tree } = await mergeTree(path, 'HEAD', theirs)
  const added = await run('git', ['diff-tree', '-r', '-z', '--no-renames', '--name-only', '--diff-filter=A', 'HEAD', tree], path)
  for (const file of added.split('\0').filter(Boolean)) {
    // Nothing is uncommitted here, so what is in the way is ignored, and `git merge` would replace it without a word.
    const isFree = await lstat(join(path, file)).then(() => false, (error) => error.code === 'ENOENT')
    if (!isFree) throw new Error(`not started: the merge would replace ${file}, which git ignores here`)
  }
  try {
    await run('git', ['merge', '--quiet', '--no-commit', '--no-ff', '--no-autostash', '--no-verify-signatures', '-m', message, theirs], path, CHANGE_TIMEOUT_MS)
  } catch (error) {
    // Stopping at a conflict is a failure to git, and what is wanted here.
    if (!(error instanceof ToolError) || error.code !== 1 || !await shaOf(path, 'MERGE_HEAD')) throw error
  }
}

export async function startMerge(path: string, merge: Merge): Promise<void> {
  if (!isToDev(merge)) return mergeInPlace(path, await requireLatest(path, merge.branch, merge.from), messageOf(merge))
  await fetchOrigin(path)
  if (await readStatus(path)) throw new Error('not started: this repo has uncommitted files')
  const [source, target] = [await requireOrigin(path, merge.branch), await requireOrigin(path, merge.into)]
  await requirePushed(path, merge.branch, source)
  await switchToDev(path, merge.into, target)
  try {
    await mergeInPlace(path, source, messageOf(merge))
  } catch (error) {
    await switchBranch(path, merge.branch)
    throw error
  }
}

/** Lines with conflict marks that neither side had. */
async function readStagedMarks(path: string): Promise<string[]> {
  const [ours, theirs] = await Promise.all(['HEAD', 'MERGE_HEAD'].map(async (side) =>
    (await run('git', ['diff', '--cached', '--name-only', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', '-G^(<{7}|>{7}) ', side], path)).split('\0').filter(Boolean)))
  return ours.filter((file) => theirs.includes(file))
}

async function commitMerge(path: string, merge: Merge): Promise<void> {
  const added = (await readStatus(path)).split('\n').filter((line) => line.startsWith('?? ')).map((line) => line.slice(3))
  if (added.length > 0) throw new Error(`not finished: ${listFiles(added)} is new and not part of the merge, so stage or delete it`)
  // Submodules are left out: their folders still have the commit of the other branch.
  const edited = (await run('git', ['diff-files', '--name-only', '-z', '--ignore-submodules=all'], path)).split('\0').filter(Boolean)
  if (edited.length > 0) await run('git', ['--literal-pathspecs', 'add', '--update', '--', ...new Set(edited)], path)
  const marked = await readStagedMarks(path)
  if (marked.length > 0) throw new Error(`not finished: conflict marks are left in ${listFiles(marked)}`)
  const isCatchUp = isToDev(merge) && await countNew(path, `${ORIGIN}${merge.into}`, 'MERGE_HEAD') === 0
  await run('git', ['commit', '--quiet', '-m', isCatchUp ? catchUpMessage(merge.into) : messageOf(merge)], path, CHANGE_TIMEOUT_MS)
}

/** Commits the merge; one to a dev branch is also pushed, and the ticket branch checked out again. Says what it did. */
export async function finishMerge(path: string, merge: MergeView): Promise<string> {
  const { branch, into, from, left, isCommitted } = merge
  if (left.length > 0) throw new Error(`not finished: ${left.length === 1 ? '1 file still has' : `${left.length} files still have`} conflicts: ${listFiles(left)}`)
  await requireSafeSettings(path, 'finished')
  if (!isToDev(merge)) {
    await commitMerge(path, merge)
    return `Merged ${from}. Not pushed yet.${await updateLocal(path, from, await requireOrigin(path, from))}`
  }
  await requireOneAddress(path)
  await fetchOrigin(path)
  const target = await requireOrigin(path, into)
  if (!isCommitted) await commitMerge(path, merge)
  const head = (await run('git', ['rev-parse', 'HEAD'], path)).trim()
  // Teammates may have pushed to dev while the conflicts were being resolved.
  const isBehind = await countNew(path, head, target) > 0
  const merged = isBehind ? await mergeCommits(path, head, target, into, catchUpMessage(into)).catch(async (error) => {
    if (!(error instanceof ConflictError)) throw error
    await mergeInPlace(path, target, catchUpMessage(into))
    throw new ConflictError(`Not pushed yet: GitLab has newer commits in ${into} that conflict in ${listFiles(error.files)}. Resolve that too, then finish again`, error.files)
  }) : head
  await push(path, merged, into, target)
  try {
    await switchBranch(path, branch)
  } catch (error) {
    return `Merged into ${into} and pushed. Still on ${into}: ${(error as Error).message}`
  }
  return `Merged into ${into} and pushed.${await updateLocal(path, into, merged)}`
}

/** Drops the merge and what was resolved so far, and checks out the ticket branch. */
export async function cancelMerge(path: string, merge: MergeView): Promise<void> {
  await requireSafeSettings(path, 'cancelled')
  if (!merge.isCommitted) await run('git', ['merge', '--abort'], path, CHANGE_TIMEOUT_MS)
  if (!isToDev(merge)) return
  await switchBranch(path, merge.branch)
  // What only the local dev branch has is this merge, or `readMerge` would not have shown it.
  await moveBranch(path, merge.into, await requireOrigin(path, merge.into))
}
