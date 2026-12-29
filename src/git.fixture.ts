/// <reference types="node" />
// Temporary repos for the git tests.
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ticketKeys } from './keys'

export const ME = 'me@example.com'
export const OPTIONS = { keys: ticketKeys(['APP']), releaseBranch: 'master', devBranches: new Map<string, string>() }
export const BRANCH = 'feature/APP-179-x'

export function git(cwd: string, args: string[], at = '2026-12-20T00:00:00Z', email = ME) {
  return execFileSync('git', args, {
    cwd, encoding: 'utf8', stdio: 'pipe',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 'n', GIT_COMMITTER_NAME: 'n',
      GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_EMAIL: email, GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at }
  }).trim()
}
export const commit = (cwd: string, subject: string, at?: string, email?: string) =>
  git(cwd, ['commit', '-q', '--allow-empty', '-m', subject], at, email)

/** A clone whose origin has master and the ticket branch. */
export function clone() {
  const root = mkdtempSync(join(tmpdir(), 'convoy-'))
  const origin = join(root, 'origin.git')
  const path = join(root, 'code', 'svc')
  mkdirSync(path, { recursive: true })
  git(root, ['init', '-q', '--bare', origin])
  git(path, ['init', '-q', '-b', 'master'])
  git(path, ['config', 'user.email', ME])
  git(path, ['remote', 'add', 'origin', origin])
  commit(path, 'mine on master', '2026-12-28T00:00:00Z')
  git(path, ['push', '-q', 'origin', 'master'])
  git(path, ['checkout', '-q', '-b', BRANCH])
  commit(path, 'feat: work', '2026-12-21T00:00:00Z')
  git(path, ['push', '-q', 'origin', BRANCH])
  // readRepo names the GitLab project from this; nothing contacts it.
  git(path, ['remote', 'set-url', 'origin', 'git@gitlab.example.com:team/group/svc.git'])
  return { root, path }
}

/** The clone again, with an origin that can be fetched and has a commit the clone lacks. */
export function behind() {
  const { root, path } = clone()
  const origin = join(root, 'origin.git')
  git(path, ['remote', 'set-url', 'origin', origin])
  const other = join(root, 'other')
  git(root, ['clone', '-q', '-b', BRANCH, origin, other])
  commit(other, 'from a teammate')
  git(other, ['push', '-q', 'origin', BRANCH])
  return { root, path, newest: git(other, ['rev-parse', 'HEAD']) }
}

export const branchOf = (path: string) => git(path, ['branch', '--show-current'])
export const DEV = 'feature/APP-179-dev'
/** As `behind`, but level on the ticket branch, with new work on master and a dev branch on origin. */
export function mergeable(file = 'theirs.txt') {
  const { root, path } = behind()
  const other = join(root, 'other')
  const write = (cwd: string, name: string, text: string) => { writeFileSync(join(cwd, name), text); git(cwd, ['add', '-f', name]) }
  write(path, 'mine.txt', 'mine')
  git(path, ['pull', '-q', '--ff-only', 'origin', BRANCH])
  commit(path, 'adds mine.txt')
  git(path, ['push', '-q', 'origin', BRANCH])
  for (const branch of ['master', DEV]) {
    git(other, branch === DEV ? ['checkout', '-q', '-b', DEV, 'origin/master'] : ['checkout', '-q', 'master'])
    write(other, file, `from ${branch}`)
    commit(other, `work on ${branch}`)
    git(other, ['push', '-q', 'origin', branch])
  }
  const state = () => [git(path, ['rev-parse', 'HEAD']), git(path, ['status', '--porcelain']), branchOf(path)]
  const onOrigin = (branch: string) => git(join(root, 'origin.git'), ['rev-parse', branch])
  return { root, path, other, write, state, onOrigin }
}
/** As `mergeable`, with an address that git can reach and that also reads as a GitLab project. */
export function conflicting() {
  const made = mergeable('mine.txt')
  git(made.path, ['remote', 'set-url', 'origin', `file://${join(made.root, 'origin.git')}`])
  return made
}
