/// <reference types="node" />
import { existsSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { run } from './exec'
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

export const commits = (count: number) => `${count} commit${count === 1 ? '' : 's'}`

/** How many commits `to` has that `from` does not. */
export const countNew = async (path: string, from: string, to: string, ...options: string[]) =>
  Number(await run('git', ['rev-list', '--count', ...options, `${from}..${to}`], path))

export const currentBranchOf = async (path: string) => (await run('git', ['branch', '--show-current'], path)).trim()
