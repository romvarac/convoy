/// <reference types="node" />
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { fetchOrigin, readRepo } from './git'
import { getLatest, mergeToDev, pushBranch, updateLocal } from './git-merge'
import { behind, BRANCH, commit, DEV, git, mergeable, OPTIONS } from './git.fixture'

test('gets the latest release branch into the checked-out branch, and pushes nothing', async () => {
  const { path, onOrigin } = mergeable()
  const before = onOrigin(BRANCH)
  assert.equal(await getLatest(path, BRANCH, 'master'), 'Merged 1 commit from master. Not pushed yet. Your local master is up to date too.')
  assert.equal(git(path, ['rev-parse', 'master']), onOrigin('master'))
  assert.equal(readFileSync(join(path, 'theirs.txt'), 'utf8'), 'from master')
  assert.equal(readFileSync(join(path, 'mine.txt'), 'utf8'), 'mine')
  assert.equal(git(path, ['log', '-1', '--format=%s']), `Merge branch 'master' into ${BRANCH}`)
  assert.equal(git(path, ['status', '--porcelain']), '')
  assert.equal(onOrigin(BRANCH), before)
  assert.equal(await getLatest(path, BRANCH, 'master'), 'Already has the latest master.')
})
test('getting the latest updates the local release branch although the ticket branch has it all', async () => {
  const { path, onOrigin } = mergeable()
  const old = git(path, ['rev-parse', 'master'])
  await getLatest(path, BRANCH, 'master')
  git(path, ['branch', '--force', 'master', old])
  assert.equal(await getLatest(path, BRANCH, 'master'), 'Already has the latest master. Your local master is up to date too.')
  assert.equal(git(path, ['rev-parse', 'master']), onOrigin('master'))
})
test('getting the latest leaves a local release branch with commits of its own alone', async () => {
  const { path } = mergeable()
  git(path, ['checkout', '-q', 'master'])
  commit(path, 'only here')
  const own = git(path, ['rev-parse', 'master'])
  git(path, ['checkout', '-q', BRANCH])
  assert.equal(await getLatest(path, BRANCH, 'master'), 'Merged 1 commit from master. Not pushed yet. Your local master has 1 commit of its own, so it was left as it is.')
  assert.equal(git(path, ['rev-parse', 'master']), own)
})
test('getting the latest needs no local release branch, and makes none', async () => {
  const { path } = mergeable()
  git(path, ['branch', '-D', 'master'])
  assert.equal(await getLatest(path, BRANCH, 'master'), 'Merged 1 commit from master. Not pushed yet.')
  assert.equal(git(path, ['branch', '--list', 'master']), '')
})
test('getting the latest does not move a release branch that is checked out in another folder', async () => {
  const { root, path } = mergeable()
  git(path, ['worktree', 'add', '-q', join(root, 'beside'), 'master'])
  const old = git(path, ['rev-parse', 'master'])
  assert.match(await getLatest(path, BRANCH, 'master'), /^Merged 1 commit from master\. Not pushed yet\. Your local master was left as it is: .*worktree/)
  assert.equal(git(path, ['rev-parse', 'master']), old)
  assert.equal(git(join(root, 'beside'), ['status', '--porcelain']), '')
})
test('getting the latest names the conflicting files and changes nothing', async () => {
  const { path, state } = mergeable('mine.txt')
  const before = state()
  const old = git(path, ['rev-parse', 'master'])
  await assert.rejects(getLatest(path, BRANCH, 'master'), /^Error: not merged: master conflicts in mine\.txt/)
  assert.equal(git(path, ['rev-parse', 'master']), old)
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
test('counts the commits of the release branch that a branch lacks', async () => {
  const { path } = mergeable()
  await fetchOrigin(path)
  git(path, ['remote', 'set-url', 'origin', 'git@gitlab.example.com:team/group/svc.git'])
  assert.equal((await readRepo(path, 'APP-179', OPTIONS)).branches[0].behindRelease, 1)
  assert.equal((await readRepo(path, 'APP-179', { ...OPTIONS, releaseBranch: 'gone' })).branches[0].behindRelease, null)
})
test('takes only the dev branch that is set for a repo, and never the release branch', async () => {
  const { path, other } = mergeable()
  git(other, ['push', '-q', 'origin', 'HEAD:refs/heads/develop', 'HEAD:refs/heads/feature/APP-179-shared'])
  await fetchOrigin(path)
  git(path, ['branch', '-q', '--no-track', 'feature/APP-179-shared', 'origin/feature/APP-179-shared'])
  git(path, ['remote', 'set-url', 'origin', 'git@gitlab.example.com:team/group/svc.git'])
  const read = async (repo: string, dev: string) => {
    const { devBranches, branches } = await readRepo(path, 'APP-179', { ...OPTIONS, devBranches: new Map([[repo, dev]]) })
    return [devBranches.map(({ name }) => name), branches.filter(({ isDev }) => isDev).map(({ name }) => name)]
  }
  assert.deepEqual(await read('svc', 'develop'), [['develop'], []])
  assert.deepEqual(await read('svc', 'feature/APP-179-shared'), [['feature/APP-179-shared'], ['feature/APP-179-shared']])
  assert.deepEqual(await read('svc', 'gone'), [[], []])
  assert.deepEqual(await read('svc', 'master'), [[], []])
  assert.deepEqual(await read('other', 'develop'), [[DEV], []])
})
test('counts branches ending in -test as dev branches, after those ending in dev', async () => {
  const { path, other } = mergeable()
  const push = (name: string, at: string) => { commit(other, 'x', at); git(other, ['push', '-q', 'origin', `HEAD:refs/heads/${name}`]) }
  push('feature/APP-1-deploy-test', '2026-12-28T00:00:00Z')
  push('feature/APP-2-test', '2026-12-29T00:00:00Z')
  push('feature/APP-3-latest', '2026-12-29T01:00:00Z')
  await fetchOrigin(path)
  const names = async () => {
    const url = git(path, ['remote', 'get-url', 'origin'])
    git(path, ['remote', 'set-url', 'origin', 'git@gitlab.example.com:team/group/svc.git'])
    const { devBranches } = await readRepo(path, 'APP-179', OPTIONS)
    git(path, ['remote', 'set-url', 'origin', url])
    return devBranches.map(({ name }) => name)
  }
  assert.deepEqual(await names(), [DEV, 'feature/APP-2-test', 'feature/APP-1-deploy-test'])
  git(other, ['push', '-q', 'origin', '--delete', 'feature/APP-2-test', DEV])
  await fetchOrigin(path)
  assert.deepEqual(await names(), ['feature/APP-1-deploy-test'])
})
test('merging to dev updates the local dev branch too', async () => {
  const { path, onOrigin } = mergeable()
  git(path, ['fetch', '-q', 'origin'])
  git(path, ['branch', '-q', DEV, `origin/${DEV}`])
  const old = git(path, ['rev-parse', DEV])
  assert.equal(await mergeToDev(path, BRANCH, DEV), `Merged into ${DEV} and pushed. Your local ${DEV} is up to date too.`)
  assert.notEqual(onOrigin(DEV), old)
  assert.equal(git(path, ['rev-parse', DEV]), onOrigin(DEV))
  assert.equal(git(path, ['branch', '--show-current']), BRANCH)
  git(path, ['branch', '-q', '--force', DEV, old])
  assert.equal(await mergeToDev(path, BRANCH, DEV), `${DEV} already has this branch. Your local ${DEV} is up to date too.`)
  assert.equal(git(path, ['rev-parse', DEV]), onOrigin(DEV))
})
test('merging to dev leaves a local dev branch with commits of its own alone', async () => {
  const { path, onOrigin } = mergeable()
  git(path, ['fetch', '-q', 'origin'])
  git(path, ['checkout', '-q', '-b', DEV, `origin/${DEV}`])
  commit(path, 'only here')
  const own = git(path, ['rev-parse', DEV])
  git(path, ['checkout', '-q', BRANCH])
  assert.equal(await mergeToDev(path, BRANCH, DEV), `Merged into ${DEV} and pushed. Your local ${DEV} has 1 commit of its own, so it was left as it is.`)
  assert.equal(git(path, ['rev-parse', DEV]), own)
  assert.notEqual(onOrigin(DEV), own)
})
test('says why a local branch was not updated rather than fail, as the rest is done', async () => {
  const { path } = mergeable()
  assert.match(await updateLocal(path, BRANCH, '0'.repeat(40)), new RegExp(`^ Your local ${BRANCH} was left as it is: `))
})
