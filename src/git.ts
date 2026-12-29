/// <reference types="node" />
import { existsSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { run } from './exec'
import type { TicketKeys } from './keys'
import type { GitBranch, GitRepo } from './rules'

const LOCAL = 'refs/heads/'
const ORIGIN = 'refs/remotes/origin/'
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
 * Settings that make git run a program or change how it connects. Those in the person's global
 * settings are theirs, but a repo folder copied from someone else brings its own.
 */
const RUNS_ON_STATUS = /^filter\.[^]*\.(clean|process)$/
const RUNS_ON_FETCH =
  /^(core\.(sshcommand|gitproxy|askpass|alternaterefscommand)|(credential|protocol|url)\.[^]*|remote\.[^]*\.(uploadpack|vcs))$/

async function refuseOwnSettings(path: string, runs: RegExp, action: string): Promise<void> {
  const out = await run('git', ['config', '--includes', '--show-scope', '--name-only', '--null', '--list'], path)
  const fields = out.split('\0')
  // Scope and name alternate. `[^]` rather than `.`, as a name can hold line separators.
  const found = fields.find((name, index) => index % 2 === 1 && ['local', 'worktree'].includes(fields[index - 1]) && runs.test(name))
  if (found) throw new Error(`not ${action}, as its own git settings can run a program (${JSON.stringify(found)})`)
}

async function readStatus(path: string): Promise<string> {
  await refuseOwnSettings(path, RUNS_ON_STATUS, 'read')
  // Looking inside submodules would apply their settings, which were not checked.
  return run('git', ['status', '--porcelain', '--ignore-submodules=dirty'], path)
}

/** Updates `origin/*` only, whatever refspec the repo sets: that could write to its branches. */
export async function fetchOrigin(path: string): Promise<void> {
  await refuseOwnSettings(path, RUNS_ON_FETCH, 'fetched')
  await run('git', [
    'fetch', '--quiet', '--no-tags', '--no-recurse-submodules', '--no-auto-maintenance',
    // Empty: otherwise the repo's own refspec is applied as well.
    '--refmap=',
    'origin', '+refs/heads/*:refs/remotes/origin/*'
  ], path, FETCH_TIMEOUT_MS)
}

async function readRefs(path: string, prefix: string): Promise<Ref[]> {
  const out = await run('git', ['for-each-ref', '--format=%(refname) %(objectname) %(committerdate:unix)', prefix], path)
  return out.split('\n').filter(Boolean).map((line) => {
    const [name, sha, seconds] = line.split(' ')
    return { name: name.slice(prefix.length), sha, at: Number(seconds) * 1000 }
  })
}

async function readBranch(path: string, local: Ref, origin: Ref | undefined, released: Ref | undefined): Promise<GitBranch> {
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
    unreleasedAt: released ? await readUnreleasedAt(path, [local.sha, origin?.sha ?? local.sha], released) : null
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
  { keys, releaseBranch }: { keys: TicketKeys; releaseBranch: string }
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
  const tips = mine.flatMap((ref) => [ref.sha, originOf(ref)?.sha ?? ref.sha])
  const [branches, lastOwn] = await Promise.all([
    Promise.all(mine.map((ref) => readBranch(path, ref, originOf(ref), released))),
    readLastOwn(path, tips, released)
  ])
  return {
    name: basename(path),
    project: projectOf(remote),
    currentBranch: current.trim() || null,
    dirty: status !== '',
    branches,
    lastOwn
  }
}

export async function readBranchKeys(path: string, keys: TicketKeys): Promise<{ key: string; lastCommitAt: number }[]> {
  const newest = new Map<string, number>()
  for (const ref of await readRefs(path, LOCAL)) {
    for (const key of keys.findIn(ref.name)) newest.set(key, Math.max(ref.at, newest.get(key) ?? 0))
  }
  return [...newest].map(([key, lastCommitAt]) => ({ key, lastCommitAt }))
}
