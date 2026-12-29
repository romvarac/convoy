/// <reference types="node" />
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { ticketKeys } from './keys'
import { fetchOrigin, findRepos, getLatest, mergeToDev, pullBranch, pushBranch, readBranchKeys, readChanges, readDiff, readRepo, switchBranch } from './git'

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
  assert.deepEqual(repo.branches, [{ name: BRANCH, originSha: git(path, ['rev-parse', 'HEAD']), ahead: 0, behind: 0, notInDev: null,
    lastCommitAt: Date.parse('2026-12-21T00:00:00Z'), unreleasedAt: Date.parse('2026-12-21T00:00:00Z') }])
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

test('dates the newest commit that is not in the release branch', async () => {
  const { path } = clone()
  assert.equal((await readRepo(path, 'APP-179', OPTIONS)).branches[0].unreleasedAt, Date.parse('2026-12-21T00:00:00Z'))
  git(path, ['update-ref', 'refs/remotes/origin/master', 'HEAD'])
  assert.equal((await readRepo(path, 'APP-179', OPTIONS)).branches[0].unreleasedAt, null)
})

/** The clone again, with an origin that can be fetched and has a commit the clone lacks. */
function behind() {
  const { root, path } = clone()
  const origin = join(root, 'origin.git')
  git(path, ['remote', 'set-url', 'origin', origin])
  const other = join(root, 'other')
  git(root, ['clone', '-q', '-b', BRANCH, origin, other])
  commit(other, 'from a teammate')
  git(other, ['push', '-q', 'origin', BRANCH])
  return { root, path, newest: git(other, ['rev-parse', 'HEAD']) }
}
test('fetching updates what is known of origin, and no branch or file', async () => {
  const { path, newest } = behind()
  writeFileSync(join(path, 'mine.txt'), 'unsaved work')
  const before = [git(path, ['rev-parse', 'HEAD']), git(path, ['status', '--porcelain', '-b']).split('\n').slice(1)]
  await fetchOrigin(path)
  assert.equal(git(path, ['rev-parse', `origin/${BRANCH}`]), newest)
  assert.deepEqual([git(path, ['rev-parse', 'HEAD']), git(path, ['status', '--porcelain', '-b']).split('\n').slice(1)], before)
})
test('fetching ignores a refspec that would overwrite local branches', async () => {
  const { path } = behind()
  git(path, ['config', '--replace-all', 'remote.origin.fetch', '+refs/heads/*:refs/heads/*'])
  git(path, ['checkout', '-q', 'master'])
  const before = git(path, ['rev-parse', BRANCH])
  await fetchOrigin(path)
  assert.equal(git(path, ['rev-parse', BRANCH]), before)
})
for (const setting of ['core.sshCommand', 'core.gitProxy', 'core.askPass', 'core.alternateRefsCommand', 'credential.helper',
  'credential.https://x.helper', 'remote.origin.uploadpack', 'remote.origin.vcs', 'protocol.ext.allow', 'url.ext::x.insteadOf',
  'http.proxy', 'http.sslVerify', 'http.sslCAInfo', 'http.https://x/.sslVerify', 'remote.origin.proxy', 'hook.x.command', 'some.newSetting']) {
  test(`does not fetch in a repo whose own settings have ${setting}`, async () => {
    const { root, path } = behind()
    const { ran, script } = trap(root)
    git(path, ['config', setting, script])
    await assert.rejects(fetchOrigin(path), /own git settings/)
    assert.equal(existsSync(ran), false)
  })
}
test('does not run a remote address that is a command', async () => {
  const { root, path } = clone()
  const { ran, script } = trap(root)
  git(path, ['remote', 'set-url', 'origin', `ext::${script}`])
  await assert.rejects(fetchOrigin(path))
  assert.equal(existsSync(ran), false)
})
test('fetches in a repo with everyday settings of its own', async () => {
  const { path, newest } = behind()
  for (const [name, value] of [['branch.x.vscode-merge-base', 'origin/master'], ['core.hooksPath', '.husky'], ['push.autoSetupRemote', 'true'],
    ['remote.origin.pushurl', 'git@gitlab.example.com:g/x.git'], ['remote.origin.glab-resolved-head', 'x'], ['extensions.worktreeConfig', 'true'],
    ['submodule.x.active', 'true'], ['lfs.repositoryFormatVersion', '0'], ['lfs.https://x/info/lfs.access', 'basic'], ['branch.x.rebase', 'true']]) git(path, ['config', name, value])
  await fetchOrigin(path)
  assert.equal(git(path, ['rev-parse', `origin/${BRANCH}`]), newest)
})

/** The clone with one file changed, one deleted, one added and one binary on the ticket branch. */
function changed() {
  const { root, path } = clone()
  git(path, ['checkout', '-q', 'master'])
  writeFileSync(join(path, 'keep.txt'), 'one\ntwo\n')
  writeFileSync(join(path, 'old.txt'), 'gone\n')
  git(path, ['add', '.'])
  commit(path, 'files')
  git(path, ['update-ref', 'refs/remotes/origin/master', 'master'])
  git(path, ['checkout', '-q', '-B', BRANCH])
  writeFileSync(join(path, 'keep.txt'), 'one\n2\nthree\n')
  git(path, ['rm', '-q', 'old.txt'])
  mkdirSync(join(path, 'a b'))
  writeFileSync(join(path, 'a b', 'nëw*.txt'), 'hi\n')
  writeFileSync(join(path, 'bin'), Buffer.from([0, 1, 2]))
  git(path, ['add', '.'])
  commit(path, 'work')
  // Later work by others on the release branch is not a change of this branch.
  git(path, ['update-ref', 'refs/remotes/origin/master', git(path, ['commit-tree', 'master^{tree}', '-p', 'master', '-m', 'other'])])
  return { root, path }
}
test('lists the files a branch changes', async () => {
  const { path } = changed()
  assert.deepEqual(await readChanges(path, BRANCH, 'master'), { branch: BRANCH, fileCount: 4, added: 3, removed: 2, files: [
    { path: 'a b/nëw*.txt', kind: 'new', added: 1, removed: 0 },
    { path: 'bin', kind: 'new', added: null, removed: null },
    { path: 'keep.txt', kind: 'changed', added: 2, removed: 1 },
    { path: 'old.txt', kind: 'deleted', added: 0, removed: 1 }
  ] })
})
test('shows the diff of one file, from its first change', async () => {
  const { path } = changed()
  assert.deepEqual(await readDiff(path, BRANCH, 'keep.txt', 'master'), { diff: '@@ -1,2 +1,3 @@\n one\n-two\n+2\n+three\n', isCut: false })
  assert.match((await readDiff(path, BRANCH, 'a b/nëw*.txt', 'master')).diff, /\+hi/)
  assert.match((await readDiff(path, BRANCH, 'bin', 'master')).diff, /^Binary files/)
})
test('cuts a long diff at a line, within what Orca draws', async () => {
  const { path } = changed()
  writeFileSync(join(path, 'keep.txt'), 'dòng này dài\n'.repeat(5000))
  git(path, ['commit', '-qam', 'long'])
  const { diff, isCut } = await readDiff(path, BRANCH, 'keep.txt', 'master')
  assert.equal(isCut, true)
  assert.ok(diff.endsWith('+dòng này dài\n'))
  const size = Buffer.byteLength(diff)
  assert.ok(size > 14_000 && size <= 16_000, String(size))
})
test('says when the file is not changed on the branch', async () => {
  const { path } = changed()
  await assert.rejects(readDiff(path, BRANCH, '../../etc/hosts', 'master'))
  await assert.rejects(readDiff(path, BRANCH, 'nope', 'master'), /no changes/)
})
test('says what is missing when the release branch or the branch is unknown', async () => {
  const { path } = changed()
  await assert.rejects(readChanges(path, BRANCH, 'main'), /origin\/main/)
  await assert.rejects(readChanges(path, '--output=x', 'master'), /no branch/)
})
test('does not run diff programs a repo names in its settings', async () => {
  const { root, path } = changed()
  const { ran, script } = trap(root)
  git(path, ['config', 'diff.external', script])
  git(path, ['config', 'diff.x.textconv', script])
  git(path, ['config', 'diff.x.command', script])
  writeFileSync(join(path, '.git', 'info', 'attributes'), '* diff=x\n')
  await readChanges(path, BRANCH, 'master')
  await readDiff(path, BRANCH, 'keep.txt', 'master')
  assert.equal(existsSync(ran), false)
})

const branchOf = (path: string) => git(path, ['branch', '--show-current'])
test('switches to a branch', async () => {
  const { path } = clone()
  git(path, ['checkout', '-q', 'master'])
  await switchBranch(path, BRANCH)
  assert.equal(branchOf(path), BRANCH)
})
test('does not switch with uncommitted files, new ones included', async () => {
  const { path } = clone()
  git(path, ['checkout', '-q', 'master'])
  writeFileSync(join(path, 'new.txt'), 'mine')
  await assert.rejects(switchBranch(path, BRANCH), /uncommitted files/)
  assert.equal(branchOf(path), 'master')
})
test('does not create a branch when switching', async () => {
  const { path } = clone()
  git(path, ['update-ref', 'refs/remotes/origin/feature/other', 'HEAD'])
  await assert.rejects(switchBranch(path, 'feature/other'))
  assert.equal(branchOf(path), BRANCH)
})
test('pulls the newest commits, and keeps uncommitted work in other files', async () => {
  const { path, newest } = behind()
  writeFileSync(join(path, 'mine.txt'), 'unsaved work')
  await pullBranch(path, BRANCH)
  assert.equal(git(path, ['rev-parse', 'HEAD']), newest)
  assert.equal(readFileSync(join(path, 'mine.txt'), 'utf8'), 'unsaved work')
})
test('does not pull over an uncommitted file', async () => {
  const { root, path } = behind()
  const other = join(root, 'other')
  writeFileSync(join(other, 'same.txt'), 'theirs')
  git(other, ['add', '.'])
  commit(other, 'same file')
  git(other, ['push', '-q', 'origin', BRANCH])
  writeFileSync(join(path, 'same.txt'), 'mine')
  const before = git(path, ['rev-parse', 'HEAD'])
  await assert.rejects(pullBranch(path, BRANCH), /would be overwritten/)
  assert.equal(git(path, ['rev-parse', 'HEAD']), before)
  assert.equal(readFileSync(join(path, 'same.txt'), 'utf8'), 'mine')
})
test('does not pull a branch that has commits of its own', async () => {
  const { path } = behind()
  commit(path, 'mine')
  const before = git(path, ['rev-parse', 'HEAD'])
  await assert.rejects(pullBranch(path, BRANCH), /1 commit that GitLab does not have/)
  assert.equal(git(path, ['rev-parse', 'HEAD']), before)
})
test('pulls only the branch that is checked out', async () => {
  const { path } = behind()
  git(path, ['checkout', '-q', 'master'])
  await assert.rejects(pullBranch(path, BRANCH), /switch to it first/)
})
for (const [setting, attribute] of [['filter.x.smudge', 'filter=x'], ['merge.x.driver', 'merge=x']]) {
  test(`does not change a repo whose own settings have ${setting}`, async () => {
    const { root, path } = behind()
    const { ran, script } = trap(root)
    git(path, ['config', setting, script])
    writeFileSync(join(path, '.git', 'info', 'attributes'), `* ${attribute}\n`)
    await assert.rejects(switchBranch(path, 'master'), /own git settings/)
    await assert.rejects(pullBranch(path, BRANCH), /own git settings/)
    assert.equal(existsSync(ran), false)
  })
}
test('does not run the hooks of a repo when switching or pulling', async () => {
  const { root, path } = behind()
  const { ran, script } = trap(root)
  mkdirSync(join(path, '.git', 'hooks'), { recursive: true })
  for (const hook of ['post-checkout', 'post-merge', 'reference-transaction']) writeFileSync(join(path, '.git', 'hooks', hook), `#!/bin/sh\nexec '${script}'\n`, { mode: 0o755 })
  await pullBranch(path, BRANCH)
  await switchBranch(path, 'master')
  assert.equal(existsSync(ran), false)
})
for (const setting of ['lfs.customtransfer.x.path', 'lfs.standalonetransferagent', 'lfs.https://x.standalonetransferagent', 'lfs.extension.x.smudge',
  'lfs.url', 'branch.x.mergeOptions', 'submodule.x.update']) {
  test(`neither switches nor pulls in a repo whose own settings have ${setting}`, async () => {
    const { path } = behind()
    git(path, ['config', setting, 'anything'])
    await assert.rejects(switchBranch(path, 'master'), /own git settings/)
    await assert.rejects(pullBranch(path, BRANCH), /own git settings/)
    assert.equal(branchOf(path), BRANCH)
  })
}
test('neither pulls nor switches over a file that git ignores', async () => {
  const { root, path } = behind()
  const other = join(root, 'other')
  writeFileSync(join(other, 'local.env'), 'theirs')
  git(other, ['add', '-f', '.'])
  commit(other, 'tracks a file others ignore')
  git(other, ['push', '-q', 'origin', BRANCH, `${BRANCH}:tracked`])
  writeFileSync(join(path, '.git', 'info', 'exclude'), 'local.env\n')
  writeFileSync(join(path, 'local.env'), 'mine')
  await assert.rejects(pullBranch(path, BRANCH), /would be overwritten/)
  assert.equal(readFileSync(join(path, 'local.env'), 'utf8'), 'mine')
  git(path, ['branch', 'tracked', 'origin/tracked'])
  await assert.rejects(switchBranch(path, 'tracked'), /would be overwritten/)
  assert.equal(readFileSync(join(path, 'local.env'), 'utf8'), 'mine')
  assert.equal(branchOf(path), BRANCH)
})

const DEV = 'feature/APP-179-dev'
/** As `behind`, but level on the ticket branch, with new work on master and a dev branch on origin. */
function mergeable(file = 'theirs.txt') {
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
test('gets the latest release branch into the checked-out branch, and pushes nothing', async () => {
  const { path, onOrigin } = mergeable()
  const before = onOrigin(BRANCH)
  assert.equal(await getLatest(path, BRANCH, 'master'), 'Merged 1 commit from master. Not pushed yet.')
  assert.equal(readFileSync(join(path, 'theirs.txt'), 'utf8'), 'from master')
  assert.equal(readFileSync(join(path, 'mine.txt'), 'utf8'), 'mine')
  assert.equal(git(path, ['log', '-1', '--format=%s']), `Merge branch 'master' into ${BRANCH}`)
  assert.equal(git(path, ['status', '--porcelain']), '')
  assert.equal(onOrigin(BRANCH), before)
  assert.equal(await getLatest(path, BRANCH, 'master'), 'Already has the latest master.')
})
test('getting the latest names the conflicting files and changes nothing', async () => {
  const { path, state } = mergeable('mine.txt')
  const before = state()
  await assert.rejects(getLatest(path, BRANCH, 'master'), /^Error: not merged: master conflicts in mine\.txt/)
  assert.deepEqual(state(), before)
  assert.equal(existsSync(join(path, '.git', 'MERGE_HEAD')), false)
})
test('getting the latest refuses uncommitted files, another branch, and a branch that is behind', async () => {
  const { path, other, state } = mergeable()
  await assert.rejects(getLatest(path, 'feature/APP-179-y', 'master'), /not checked out/)
  writeFileSync(join(path, 'mine.txt'), 'edited')
  await assert.rejects(getLatest(path, BRANCH, 'master'), /uncommitted files/)
  git(path, ['checkout', '-q', '--', 'mine.txt'])
  git(other, ['fetch', '-q'])
  git(other, ['checkout', '-q', '-B', BRANCH, `origin/${BRANCH}`])
  commit(other, 'teammate again')
  git(other, ['push', '-q', 'origin', BRANCH])
  const before = state()
  await assert.rejects(getLatest(path, BRANCH, 'master'), /GitLab has 1 commit this branch does not have/)
  assert.deepEqual(state(), before)
})
test('getting the latest keeps a file that git ignores', async () => {
  const { path } = mergeable('local.env')
  writeFileSync(join(path, '.git', 'info', 'exclude'), 'local.env\n')
  writeFileSync(join(path, 'local.env'), 'mine')
  await assert.rejects(getLatest(path, BRANCH, 'master'), /would be overwritten/)
  assert.equal(readFileSync(join(path, 'local.env'), 'utf8'), 'mine')
})
test('merges the pushed branch into dev on origin, and leaves the repo as it is', async () => {
  const { path, root, state, onOrigin } = mergeable()
  writeFileSync(join(path, 'mine.txt'), 'edited, not committed')
  const before = state()
  const [oldDev, source] = [onOrigin(DEV), onOrigin(BRANCH)]
  assert.equal(await mergeToDev(path, BRANCH, DEV), 'Merged into feature/APP-179-dev and pushed.')
  assert.deepEqual(state(), before)
  const origin = join(root, 'origin.git')
  assert.equal(git(origin, ['log', '-1', '--format=%P|%s', DEV]), `${oldDev} ${source}|Merge branch '${BRANCH}' into ${DEV}`)
  assert.equal(git(origin, ['show', `${DEV}:mine.txt`]), 'mine')
  assert.equal(git(origin, ['show', `${DEV}:theirs.txt`]), `from ${DEV}`)
  assert.equal(git(path, ['branch', '--list', DEV]), '')
  assert.equal(await mergeToDev(path, BRANCH, DEV), 'feature/APP-179-dev already has this branch.')
})
test('moves dev forward without a merge commit when it has nothing of its own', async () => {
  const { path, root, onOrigin } = mergeable()
  git(join(root, 'origin.git'), ['branch', '-f', DEV, 'master~1'])
  await mergeToDev(path, BRANCH, DEV)
  assert.equal(onOrigin(DEV), onOrigin(BRANCH))
})
test('merging to dev names the conflicting files and pushes nothing', async () => {
  const { path, state, onOrigin } = mergeable('mine.txt')
  const before = [...state(), onOrigin(DEV)]
  await assert.rejects(mergeToDev(path, BRANCH, DEV), /^Error: not merged: feature\/APP-179-dev conflicts in mine\.txt/)
  assert.deepEqual([...state(), onOrigin(DEV)], before)
})
test('merging to dev refuses commits that are not pushed, and branches GitLab does not have', async () => {
  const { path, onOrigin } = mergeable()
  const before = onOrigin(DEV)
  await assert.rejects(mergeToDev(path, BRANCH, 'feature/APP-179-gone-dev'), /GitLab has no branch feature\/APP-179-gone-dev/)
  commit(path, 'not pushed')
  await assert.rejects(mergeToDev(path, BRANCH, DEV), /1 commit that GitLab does not have, so push first/)
  assert.equal(onOrigin(DEV), before)
})
test('neither gets the latest nor merges to dev in a repo whose own settings may run a program', async () => {
  const { path, state, onOrigin } = mergeable()
  for (const setting of ['merge.x.driver', 'push.pushOption', 'push.gpgSign']) {
    git(path, ['config', setting, 'anything'])
    const before = [...state(), onOrigin(DEV)]
    await assert.rejects(getLatest(path, BRANCH, 'master'), /own git settings/)
    await assert.rejects(mergeToDev(path, BRANCH, DEV), /own git settings/)
    assert.deepEqual([...state(), onOrigin(DEV)], before)
    git(path, ['config', '--unset', setting])
  }
})
test('finds every dev branch on origin, whatever its ticket, the most recently used first', async () => {
  const { path, other } = mergeable()
  const push = (name: string, at: string) => { commit(other, 'x', at); git(other, ['push', '-q', 'origin', `HEAD:refs/heads/${name}`]) }
  push('feature/APP-102-dev', '2026-12-29T00:00:00Z')
  push('shopdev', '2026-12-28T00:00:00Z')
  push('feature/APP-179-device', '2026-12-29T01:00:00Z')
  push('develop', '2026-12-29T01:00:00Z')
  await fetchOrigin(path)
  git(path, ['remote', 'set-url', 'origin', 'git@gitlab.example.com:team/group/svc.git'])
  assert.deepEqual((await readRepo(path, 'APP-179', OPTIONS)).devBranches, [
    { name: 'feature/APP-102-dev', lastCommitAt: Date.parse('2026-12-29T00:00:00Z') },
    { name: 'shopdev', lastCommitAt: Date.parse('2026-12-28T00:00:00Z') },
    { name: DEV, lastCommitAt: Date.parse('2026-12-20T00:00:00Z') }
  ])
  assert.deepEqual((await readRepo(path, 'APP-179', { ...OPTIONS, releaseBranch: 'shopdev' })).devBranches.map(({ name }) => name), ['feature/APP-102-dev', DEV])
})
test('does not merge to dev when the repo would push somewhere other than origin', async () => {
  for (const setting of ['remote.origin.pushurl', 'remote.origin.url']) {
    const { root, path, onOrigin } = mergeable()
    const elsewhere = join(root, 'elsewhere.git')
    git(root, ['init', '-q', '--bare', elsewhere])
    git(path, ['config', '--add', setting, elsewhere])
    const before = onOrigin(DEV)
    await assert.rejects(mergeToDev(path, BRANCH, DEV), /not pushed: this repo pushes to another address/)
    assert.equal(onOrigin(DEV), before)
    assert.equal(git(elsewhere, ['for-each-ref']), '')
  }
})
test('merges to dev when the push address is set to the same as origin', async () => {
  const { path } = mergeable()
  git(path, ['config', 'remote.origin.pushurl', git(path, ['config', 'remote.origin.url'])])
  assert.equal(await mergeToDev(path, BRANCH, DEV), 'Merged into feature/APP-179-dev and pushed.')
})
test('never brings back a dev branch that was deleted on GitLab, and stops offering it', async () => {
  const { root, path } = mergeable()
  git(join(root, 'origin.git'), ['branch', 'feature/APP-5', 'master'])
  await fetchOrigin(path)
  git(join(root, 'origin.git'), ['branch', '-D', DEV, 'feature/APP-5'])
  await assert.rejects(mergeToDev(path, BRANCH, DEV), /GitLab has no branch feature\/APP-179-dev/)
  assert.equal(git(join(root, 'origin.git'), ['branch', '--list', DEV]), '')
  assert.equal(git(path, ['branch', '-r', '--list', `origin/${DEV}`]), '')
  // Another branch that GitLab deleted, as it does after a merge, stays known: its commits still count.
  assert.equal(git(path, ['branch', '-r', '--list', 'origin/feature/APP-5']), 'origin/feature/APP-5')
})
test('says in the words of GitLab why it refused a push to dev', async () => {
  const { root, path, onOrigin } = mergeable()
  const before = onOrigin(DEV)
  writeFileSync(join(root, 'origin.git', 'hooks', 'pre-receive'), '#!/bin/sh\necho >&2; echo "=====" >&2; echo "GitLab: You are not allowed to push code to protected branches." >&2; exit 1\n', { mode: 0o755 })
  await assert.rejects(mergeToDev(path, BRANCH, DEV), /^Error: GitLab: You are not allowed to push code to protected branches\.$/)
  assert.equal(onOrigin(DEV), before)
})
test('does not push to dev when it was deleted or moved after it was read', async () => {
  for (const change of [['branch', '-D', DEV], ['branch', '-f', DEV, 'master']]) {
    const { root, path } = mergeable()
    const origin = join(root, 'origin.git')
    // Runs between reading dev and pushing, as the push starts.
    const hook = join(root, 'change.sh')
    writeFileSync(hook, `#!/bin/sh\nunset GIT_DIR\ngit -C '${origin}' ${change.join(' ')} >/dev/null 2>&1\nexec git-receive-pack "$@"\n`, { mode: 0o755 })
    const real = process.env.GIT_CONFIG_GLOBAL
    writeFileSync(join(root, 'global'), `[remote "origin"]\n\treceivepack = ${hook}\n`)
    process.env.GIT_CONFIG_GLOBAL = join(root, 'global')
    try {
      await assert.rejects(mergeToDev(path, BRANCH, DEV), /not pushed: GitLab moved or deleted feature\/APP-179-dev since it was read/)
    } finally {
      if (real === undefined) delete process.env.GIT_CONFIG_GLOBAL
      else process.env.GIT_CONFIG_GLOBAL = real
    }
    assert.equal(git(origin, ['for-each-ref', '--format=%(objectname)', `refs/heads/${DEV}`]), change[1] === '-D' ? '' : git(origin, ['rev-parse', 'master']))
  }
})
test('pushes the commits GitLab does not have, and touches no file', async () => {
  const { path, state, onOrigin } = mergeable()
  commit(path, 'one')
  commit(path, 'two')
  writeFileSync(join(path, 'mine.txt'), 'edited, not committed')
  const before = state()
  assert.equal(await pushBranch(path, BRANCH), 'Pushed 2 commits to feature/APP-179-x.')
  assert.equal(onOrigin(BRANCH), git(path, ['rev-parse', 'HEAD']))
  assert.deepEqual(state(), before)
  assert.equal(await pushBranch(path, BRANCH), 'GitLab already has every commit of this branch.')
})
test('pushes a branch that is new on GitLab, and lets git pull it later', async () => {
  const { path, onOrigin } = mergeable()
  git(path, ['checkout', '-q', '-b', 'feature/APP-179-new'])
  assert.equal(await pushBranch(path, 'feature/APP-179-new'), 'Pushed feature/APP-179-new, which is new on GitLab.')
  assert.equal(onOrigin('feature/APP-179-new'), git(path, ['rev-parse', 'HEAD']))
  assert.equal(git(path, ['rev-parse', '--abbrev-ref', '@{u}']), 'origin/feature/APP-179-new')
})
test('does not push over commits of a teammate, nor bring back a deleted branch', async () => {
  const { root, path, other, onOrigin } = mergeable()
  commit(path, 'mine')
  git(other, ['fetch', '-q'])
  git(other, ['checkout', '-q', '-B', BRANCH, `origin/${BRANCH}`])
  commit(other, 'theirs')
  git(other, ['push', '-q', 'origin', BRANCH])
  const theirs = onOrigin(BRANCH)
  await assert.rejects(pushBranch(path, BRANCH), /not pushed: GitLab has 1 commit this branch does not have/)
  assert.equal(onOrigin(BRANCH), theirs)
  git(path, ['reset', '-q', '--hard', `origin/${BRANCH}`])
  commit(path, 'mine again')
  git(join(root, 'origin.git'), ['branch', '-D', BRANCH])
  await assert.rejects(pushBranch(path, BRANCH), /not pushed: GitLab moved or deleted feature\/APP-179-x since it was read/)
  assert.equal(git(join(root, 'origin.git'), ['branch', '--list', BRANCH]), '')
})
test('does not push a branch to another address, or with unsafe settings', async () => {
  for (const [setting, reason] of [['remote.origin.pushurl', /another address/], ['push.pushOption', /own git settings/]] as const) {
    const { path, onOrigin } = mergeable()
    commit(path, 'mine')
    git(path, ['config', setting, '/elsewhere.git'])
    const before = onOrigin(BRANCH)
    await assert.rejects(pushBranch(path, BRANCH), reason)
    assert.equal(onOrigin(BRANCH), before)
  }
})
test('counts what the dev branch in use lacks, with a merge as one commit, and nothing once merged', async () => {
  const { path } = mergeable()
  await fetchOrigin(path)
  const missing = async () => {
    const url = git(path, ['remote', 'get-url', 'origin'])
    git(path, ['remote', 'set-url', 'origin', 'git@gitlab.example.com:team/group/svc.git'])
    const { branches } = await readRepo(path, 'APP-179', OPTIONS)
    git(path, ['remote', 'set-url', 'origin', url])
    return branches[0].notInDev
  }
  const before = await missing()
  await getLatest(path, BRANCH, 'master')
  assert.equal(await missing(), (before ?? 0) + 1)
  await pushBranch(path, BRANCH)
  await mergeToDev(path, BRANCH, DEV)
  assert.equal(await missing(), 0)
  // Three of its own: the first work, the teammate's, and mine.txt.
  assert.equal(before, 3)
})
