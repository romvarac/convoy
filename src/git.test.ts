/// <reference types="node" />
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { ticketKeys } from './keys'
import { findRepos, readBranchKeys, readRepo } from './git'

const ME = 'me@example.com'
const OPTIONS = { keys: ticketKeys(['APP']), releaseBranch: 'master' }
const BRANCH = 'feature/APP-179-x'

function git(cwd: string, args: string[], at = '2026-12-20T00:00:00Z', email = ME) {
  return execFileSync('git', args, {
    cwd, encoding: 'utf8', stdio: 'pipe',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 'n', GIT_COMMITTER_NAME: 'n',
      GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_EMAIL: email, GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at }
  }).trim()
}
const commit = (cwd: string, subject: string, at?: string, email?: string) =>
  git(cwd, ['commit', '-q', '--allow-empty', '-m', subject], at, email)

/** A clone whose origin has master and the ticket branch. */
function clone() {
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

test('finds repos one and two folders down, and not inside a repo', async () => {
  const root = mkdtempSync(join(tmpdir(), 'convoy-'))
  for (const p of ['a/.git', 'group/b/.git', 'a/nested/.git', 'x/y/z/.git']) mkdirSync(join(root, p), { recursive: true })
  assert.deepEqual((await findRepos(root)).sort(), [join(root, 'a'), join(root, 'group/b')])
})
test('reads a clean pushed ticket branch', async () => {
  const { path } = clone()
  const repo = await readRepo(path, 'APP-179', OPTIONS)
  assert.equal(repo.name, 'svc')
  assert.equal(repo.project, 'team/group/svc')
  assert.equal(repo.currentBranch, BRANCH)
  assert.equal(repo.dirty, false)
  assert.deepEqual(repo.branches, [{ name: BRANCH, originSha: git(path, ['rev-parse', 'HEAD']), ahead: 0, behind: 0,
    lastCommitAt: Date.parse('2026-12-21T00:00:00Z') }])
})
test('counts commits to push and to pull', async () => {
  const { path } = clone()
  commit(path, 'pushed elsewhere', '2026-12-27T00:00:00Z')
  git(path, ['update-ref', `refs/remotes/origin/${BRANCH}`, 'HEAD'])
  git(path, ['reset', '-q', '--hard', 'HEAD~1'])
  commit(path, 'local one', '2026-12-22T00:00:00Z')
  commit(path, 'local two', '2026-12-23T00:00:00Z')
  const [branch] = (await readRepo(path, 'APP-179', OPTIONS)).branches
  assert.deepEqual([branch.ahead, branch.behind], [2, 1])
  assert.equal(branch.lastCommitAt, Date.parse('2026-12-27T00:00:00Z'))
})
test('a branch with no remote copy has no origin commit', async () => {
  const { path } = clone()
  git(path, ['checkout', '-q', '-b', 'feature/APP-180-new'])
  assert.equal((await readRepo(path, 'APP-180', OPTIONS)).branches[0].originSha, null)
})
test('sees uncommitted files, untracked ones included', async () => {
  const { path } = clone()
  writeFileSync(join(path, 'new.txt'), 'x')
  assert.equal((await readRepo(path, 'APP-179', OPTIONS)).dirty, true)
})
test('last own commit skips merges, other people and master', async () => {
  const { path } = clone()
  commit(path, 'by someone else', '2026-12-24T00:00:00Z', 'other@example.com')
  git(path, ['checkout', '-q', '-b', 'feature/APP-1-side', 'master'])
  commit(path, 'mine on another ticket', '2026-12-25T00:00:00Z')
  git(path, ['checkout', '-q', BRANCH])
  git(path, ['merge', '-q', '--no-ff', '-m', 'Merge side', 'feature/APP-1-side'], '2026-12-26T00:00:00Z')
  assert.deepEqual((await readRepo(path, 'APP-179', OPTIONS)).lastOwn, { at: Date.parse('2026-12-21T00:00:00Z'), subject: 'feat: work' })
})
test('has no last own commit when the person has none on the branch', async () => {
  const { path } = clone()
  git(path, ['config', 'user.email', 'nobody@example.com'])
  assert.equal((await readRepo(path, 'APP-179', OPTIONS)).lastOwn, null)
})
test('reading a repo changes nothing in it', async () => {
  const { path } = clone()
  const state = () => [readFileSync(join(path, '.git/index')).toString('hex'), git(path, ['for-each-ref']), git(path, ['branch', '--show-current'])]
  const before = state()
  await readRepo(path, 'APP-179', OPTIONS)
  assert.deepEqual(state(), before)
})
test('lists ticket keys with the newest commit for each', async () => {
  const { path } = clone()
  git(path, ['checkout', '-q', '-b', 'feature/APP-179-dev'])
  commit(path, 'later', '2026-12-29T00:00:00Z')
  assert.deepEqual(await readBranchKeys(path, OPTIONS.keys), [{ key: 'APP-179', lastCommitAt: Date.parse('2026-12-29T00:00:00Z') }])
})

/** A command that leaves a file behind, so a test can see whether git ran it. */
function trap(root: string) {
  const ran = join(root, 'ran')
  const script = join(root, 'trap.sh')
  writeFileSync(script, `#!/bin/sh\ntouch '${ran}'\ncat\n`, { mode: 0o755 })
  return { ran, script }
}
test('does not run the file watcher a repo names in its settings', async () => {
  const { root, path } = clone()
  const { ran, script } = trap(root)
  git(path, ['config', 'core.fsmonitor', script])
  await readRepo(path, 'APP-179', OPTIONS)
  assert.equal(existsSync(ran), false)
})
test('does not run the signature program a repo names in its settings', async () => {
  const { root, path } = clone()
  const { ran, script } = trap(root)
  const signed = git(path, ['cat-file', 'commit', 'HEAD']).replace('\n\n', '\ngpgsig -----BEGIN PGP SIGNATURE-----\n x\n -----END PGP SIGNATURE-----\n\n')
  writeFileSync(join(root, 'signed'), signed + '\n')
  git(path, ['reset', '-q', '--soft', git(path, ['hash-object', '-t', 'commit', '-w', join(root, 'signed')])])
  git(path, ['config', 'log.showSignature', 'true'])
  git(path, ['config', 'gpg.program', script])
  await readRepo(path, 'APP-179', OPTIONS)
  assert.equal(existsSync(ran), false)
})
// A name may hold characters that a pattern's `.` does not match.
for (const name of ['x', 'x\u2028y', 'x\ry']) for (const kind of ['clean', 'process']) {
  const setting = `filter.${name}.${kind}`
  test(`refuses a repo whose own settings have ${JSON.stringify(setting)}, without running it`, async () => {
    const { root, path } = clone()
    const { ran, script } = trap(root)
    writeFileSync(join(path, 'a.txt'), 'one')
    git(path, ['add', 'a.txt'])
    commit(path, 'add a file')
    writeFileSync(join(path, '.git', 'info', 'attributes'), `* filter=${name}\n`)
    writeFileSync(join(path, 'a.txt'), 'two')
    // Through an include, which a plain look at .git/config would miss.
    writeFileSync(join(root, 'extra'), '')
    git(path, ['config', '--file', join(root, 'extra'), setting, script])
    git(path, ['config', 'include.path', join(root, 'extra')])
    await assert.rejects(readRepo(path, 'APP-179', OPTIONS), /own git settings/)
    assert.equal(existsSync(ran), false)
  })
}
