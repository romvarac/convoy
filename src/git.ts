/// <reference types="node" />
import { existsSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { run } from './exec'
import type { TicketKeys } from './keys'
import type { GitBranch, GitRepo } from './rules'

const LOCAL = 'refs/heads/'
const ORIGIN = 'refs/remotes/origin/'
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
 * `git status` runs any filter program the settings name. Those in the person's global settings are
 * theirs, but a repo folder copied from someone else brings its own.
 */
async function readStatus(path: string): Promise<string> {
  const out = await run('git', ['config', '--includes', '--show-scope', '--name-only', '--null', '--list'], path)
  const fields = out.split('\0')
  // Scope and name alternate. Plain comparisons, as a filter's name can hold almost any character.
  const filter = fields.find((name, index) => index % 2 === 1 && ['local', 'worktree'].includes(fields[index - 1])
    && name.startsWith('filter.') && (name.endsWith('.clean') || name.endsWith('.process')))
  if (filter) throw new Error(`not read, as its own git settings run a program (${JSON.stringify(filter)})`)
  // Looking inside submodules would apply their settings, which were not checked.
  return run('git', ['status', '--porcelain', '--ignore-submodules=dirty'], path)
}

async function readRefs(path: string, prefix: string): Promise<Ref[]> {
  const out = await run('git', ['for-each-ref', '--format=%(refname) %(objectname) %(committerdate:unix)', prefix], path)
  return out.split('\n').filter(Boolean).map((line) => {
    const [name, sha, seconds] = line.split(' ')
    return { name: name.slice(prefix.length), sha, at: Number(seconds) * 1000 }
  })
}

async function readBranch(path: string, local: Ref, origin: Ref | undefined): Promise<GitBranch> {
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
    lastCommitAt: Math.max(local.at, origin?.at ?? 0)
  }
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
  const tips = mine.flatMap((ref) => [ref.sha, originOf(ref)?.sha ?? ref.sha])
  const [branches, lastOwn] = await Promise.all([
    Promise.all(mine.map((ref) => readBranch(path, ref, originOf(ref)))),
    readLastOwn(path, tips, origins.find((ref) => ref.name === releaseBranch))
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
