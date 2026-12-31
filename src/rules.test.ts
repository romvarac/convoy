import { assert, test } from 'orca/testing'
import { ticketKeys } from './keys'
import { buildTicket, type GitRepo, type Mr, type TicketInput } from './rules'

const NOW = Date.UTC(2026, 11, 29, 4)
const HOUR = 3_600_000
const DAY = 24 * HOUR

function repo(name: string, over: Partial<GitRepo> = {}): GitRepo {
  const branch = 'feature/APP-179-x'
  return {
    name, project: `g/${name}`, currentBranch: branch, dirty: false, lastOwn: null, devBranches: [],
    branches: [{ name: branch, originSha: `${name}-sha`, ahead: 0, behind: 0, isDev: false, behindRelease: 0, notInDev: 2, lastCommitAt: NOW - HOUR, unreleasedAt: NOW - HOUR }],
    ...over
  }
}
function mr(name: string, over: Partial<Mr> = {}): Mr {
  return {
    project: `g/${name}`, iid: 1, url: `https://gitlab.example.com/g/${name}/-/merge_requests/1`,
    title: 'feat(APP-179): x', state: 'open', draft: false, sourceBranch: 'feature/APP-179-x', targetBranch: 'master',
    sha: `${name}-sha`, ci: 'success', conflict: 'no', committedAt: null, createdAt: NOW - 2 * DAY, mergedAt: null, releaseCi: null,
    review: { openComments: 0, hasReviewer: false, approved: false }, ...over
  }
}
function build(over: Partial<TicketInput>) {
  return buildTicket({
    key: 'APP-179', keys: ticketKeys(['APP', 'OPS']), host: 'gitlab.example.com', url: null, releaseBranch: 'master', now: NOW, repos: [], mrs: [], searchFailure: null, projectFailures: {}, devPipelines: {}, merges: {},
    record: { mergeOrder: [], ignoreRepos: [] }, problems: [], ...over
  })
}
const texts = (t: ReturnType<typeof build>) => t.needs.map((n) => `${n.repo}: ${n.text}`)

test('a repo without an MR keeps the ticket at Code', () => {
  const t = build({ repos: [repo('a'), repo('b')], mrs: [mr('a')] })
  assert.equal(t.stage, 'code')
  assert.deepEqual(t.counts, { total: 2, code: 1, ci: 1, merged: 0, unknown: 0 })
  assert.deepEqual(texts(t), ['b: no MR'])
  assert.equal(t.next, 'Fix 1 item below')
})
test('ignoring a repo removes it from counts, stage and needs', () => {
  const t = build({
    repos: [repo('a'), repo('b')], mrs: [mr('a')],
    record: { mergeOrder: [], ignoreRepos: ['b'] }
  })
  assert.equal(t.stage, 'open')
  assert.equal(t.counts.total, 1)
  assert.deepEqual(t.needs, [])
  assert.deepEqual(t.repos.map((r) => [r.name, r.ignored]), [['a', false], ['b', true]])
})
test('flags an MR titled with another ticket', () => {
  const t = build({ repos: [repo('a')], mrs: [mr('a', { iid: 188, title: 'feat(APP-170): y' })] })
  assert.deepEqual(texts(t), ['a: !188 title says APP-170'])
})
test('a draft beside a ready MR is listed but does not hold the stage back', () => {
  const t = build({ repos: [repo('a')], mrs: [mr('a'), mr('a', { iid: 2, draft: true, ci: 'failed' })] })
  assert.equal(t.stage, 'open')
  assert.deepEqual(t.repos[0].branches[0].mrs.map((m) => m.iid), [1, 2])
  assert.deepEqual(t.needs, [])
})
test('a lone draft counts as Code', () => {
  const t = build({ repos: [repo('a')], mrs: [mr('a', { draft: true })] })
  assert.equal(t.stage, 'code')
  assert.deepEqual(texts(t), ['a: !1 is a draft'])
})
test('failed CI holds the ticket at CI', () => {
  const t = build({ repos: [repo('a')], mrs: [mr('a', { ci: 'failed' })] })
  assert.equal(t.stage, 'ci')
  assert.deepEqual(texts(t), ['a: CI failed'])
})
test('cancelled CI needs the person instead of waiting', () => {
  const t = build({ repos: [repo('a')], mrs: [mr('a', { ci: 'canceled' })] })
  assert.deepEqual(texts(t), ['a: CI cancelled'])
})
test('running CI is waited for', () => {
  const t = build({ repos: [repo('a')], mrs: [mr('a', { ci: 'running' })] })
  assert.deepEqual(t.needs, [])
  assert.equal(t.next, 'Wait for CI in 1 repo')
})
test('manual or missing CI does not hold the stage back', () => {
  const t = build({ repos: [repo('a'), repo('b')], mrs: [mr('a', { ci: 'manual' }), mr('b', { ci: 'none' })] })
  assert.equal(t.stage, 'open')
})
test('needs are ordered by urgency, not by repo', () => {
  const t = build({
    repos: [repo('a'), repo('b', { dirty: true }), repo('c'), repo('d')],
    mrs: [mr('b'), mr('c', { conflict: 'yes' }), mr('d', { ci: 'failed' })]
  })
  assert.deepEqual(texts(t), ['d: CI failed', 'c: resolve conflict', 'b: uncommitted files', 'a: no MR'])
})
test('uncommitted files on another branch are not this ticket\'s problem', () => {
  const t = build({ repos: [repo('a', { dirty: true, currentBranch: 'feature/OPS-1' })], mrs: [mr('a')] })
  assert.deepEqual(t.needs, [])
  assert.equal(t.repos[0].checkout, 'other-branch')
  assert.equal(t.rightBranch, 0)
})
test('shows commits to pull and push', () => {
  const r = repo('a')
  r.branches[0] = { ...r.branches[0], ahead: 2, behind: 11 }
  const t = build({ repos: [r], mrs: [mr('a')] })
  assert.deepEqual(texts(t), ['a: pull 11, push 2'])
})
test('an MR commit missing locally means fetch, and an uncertain date', () => {
  const t = build({ repos: [repo('a')], mrs: [mr('a', { sha: 'newer' })] })
  assert.deepEqual(t.repos[0].branches[0].sync, { kind: 'fetch-needed' })
  assert.equal(t.repos[0].lastCommitUncertain, true)
  assert.deepEqual(texts(t), ['a: fetch needed'])
})
test('a branch that was never pushed says so', () => {
  const r = repo('a')
  r.branches[0] = { ...r.branches[0], originSha: null }
  assert.deepEqual(texts(build({ repos: [r] })), ['a: branch not pushed', 'a: no MR'])
})
test('with several branches the sync item names the branch', () => {
  const r = repo('a')
  r.branches.push({ name: 'feature/APP-179-y', originSha: 'y', ahead: 0, behind: 15, lastCommitAt: NOW, unreleasedAt: null, isDev: false, behindRelease: 0, notInDev: null })
  assert.deepEqual(texts(build({ repos: [r], mrs: [mr('a')] })), ['a: pull 15 on APP-179-y'])
})
test('marks a repo stalled after more than 3 days without a commit', () => {
  const at = (ms: number) => { const r = repo('a'); r.branches[0].lastCommitAt = NOW - ms; return r }
  assert.equal(build({ repos: [at(4 * DAY)], mrs: [mr('a')] }).repos[0].stalled, true)
  assert.equal(build({ repos: [at(2 * DAY)], mrs: [mr('a')] }).repos[0].stalled, false)
  assert.equal(build({ repos: [at(4 * DAY)], mrs: [mr('a', { state: 'merged' })] }).repos[0].stalled, false)
})
test('a merged repo needs nothing even when its remote branch is gone', () => {
  const r = repo('a')
  r.branches[0] = { ...r.branches[0], originSha: null }
  const t = build({ repos: [r], mrs: [mr('a', { state: 'merged' })] })
  assert.deepEqual(t.needs, [])
  assert.equal(t.next, 'All merged')
})
test('next names the first unmerged repo in the merge order', () => {
  const record = { mergeOrder: ['b', 'c', 'a'], ignoreRepos: [] }
  const t = build({ repos: ['a', 'b', 'c'].map((n) => repo(n)), record,
    mrs: [mr('a'), mr('b', { state: 'merged' }), mr('c')] })
  assert.equal(t.next, 'Get 2 MRs reviewed and merged, starting with c')
})
test('next says when no merge order is set', () => {
  const t = build({ repos: [repo('a')], mrs: [mr('a')] })
  assert.equal(t.next, 'Get 1 MR reviewed and merged; merge order not set')
})
test('a merge order naming an unknown repo is reported', () => {
  const record = { mergeOrder: ['tripp'], ignoreRepos: [] }
  const t = build({ repos: [repo('a')], mrs: [mr('a')], record })
  assert.deepEqual(t.problems, ['Merge order names "tripp", which is not in this ticket'])
})
test('one repo failing leaves it unknown and the others intact', () => {
  const t = build({ repos: [repo('a'), repo('b')], mrs: [mr('a')], projectFailures: { 'g/b': 'timed out' } })
  assert.equal(t.stage, null)
  assert.equal(t.repos.find((r) => r.name === 'a')?.stage, 'open')
  assert.equal(t.repos.find((r) => r.name === 'b')?.stage, null)
  assert.equal(t.next, 'GitLab data incomplete')
  assert.deepEqual(t.needs, [])
  assert.deepEqual(t.problems, ['b: timed out'])
})
test('a failed ticket search never turns into "no MR"', () => {
  const t = build({ repos: [repo('a')], searchFailure: 'logged out' })
  assert.equal(t.stage, null)
  assert.deepEqual(t.needs, [])
  assert.deepEqual(t.problems, ['GitLab: logged out'])
})
test('an MR in a repo that is not cloned is listed', () => {
  const t = build({ mrs: [mr('z', { committedAt: NOW - HOUR })] })
  assert.deepEqual(t.repos.map((r) => [r.name, r.checkout, r.lastCommitAt]), [['z', 'not-cloned', NOW - HOUR]])
})
test('an MR in a cloned repo without the branch is listed', () => {
  const t = build({ repos: [repo('a', { branches: [], currentBranch: 'master' })], mrs: [mr('a')] })
  assert.equal(t.repos[0].checkout, 'no-local-branch')
})
test('repos with neither a branch nor an MR are left out', () => {
  assert.deepEqual(build({ repos: [repo('a', { branches: [] })] }).repos, [])
})
test('repos on another branch come first', () => {
  const t = build({ repos: [repo('a'), repo('b', { currentBranch: 'feature/OPS-1' })], mrs: [mr('a'), mr('b')] })
  assert.deepEqual(t.repos.map((r) => r.name), ['b', 'a'])
})
test('last work is the newest own commit across repos', () => {
  const t = build({ mrs: [mr('a'), mr('b')], repos: [
    repo('a', { lastOwn: { at: NOW - DAY, subject: 'old' } }), repo('b', { lastOwn: { at: NOW - HOUR, subject: 'new' } })] })
  assert.deepEqual(t.lastWork, { repo: 'b', at: NOW - HOUR, subject: 'new' })
})
test('says so when every repo is ignored', () => {
  const record = { mergeOrder: [], ignoreRepos: ['a'] }
  assert.equal(build({ repos: [repo('a')], record }).next, 'Every repo is ignored')
})
test('says so when nothing matches the ticket', () => {
  assert.equal(build({}).next, 'No branch or MR matches this ticket')
})
test('one shared GitLab failure is reported once', () => {
  const t = build({ repos: [repo('a'), repo('b')], searchFailure: 'Unauthenticated.',
    projectFailures: { 'g/a': 'Unauthenticated.', 'g/b': 'timed out' } })
  assert.deepEqual(t.problems, ['GitLab: Unauthenticated.', 'b: timed out'])
})

const waits = (t: ReturnType<typeof build>) => t.waiting.map((w) => [`${w.repo}: ${w.text}`, w.since])
const review = (over: object) => ({ openComments: 0, hasReviewer: false, approved: false, ...over })

test('open comments need the person', () => {
  const t = build({ repos: [repo('a')], mrs: [mr('a', { review: review({ openComments: 2, hasReviewer: true }) })] })
  assert.deepEqual(texts(t), ['a: 2 open comments'])
  assert.deepEqual(t.waiting, [])
})
test('an MR with a reviewer waits on them since it was opened', () => {
  const t = build({ repos: [repo('a')], mrs: [mr('a', { review: review({ hasReviewer: true }) })] })
  assert.deepEqual(t.needs, [])
  assert.deepEqual(waits(t), [['a: waiting for review', NOW - 2 * DAY]])
})
test('waits on nobody without a reviewer or once approved', () => {
  const t = build({ repos: [repo('a'), repo('b')], mrs: [mr('a'), mr('b', { review: review({ hasReviewer: true, approved: true }) })] })
  assert.deepEqual(t.waiting, [])
})
test('a review that could not be read does not hide the stage', () => {
  const t = build({ repos: [repo('a')], mrs: [mr('a', { review: null })] })
  assert.equal(t.stage, 'open')
  assert.deepEqual(t.waiting, [])
})
test('running CI is listed as waiting', () => {
  const t = build({ repos: [repo('a')], mrs: [mr('a', { ci: 'running' })] })
  assert.deepEqual(waits(t), [['a: CI running', null]])
})
test('an ignored repo waits on nobody', () => {
  const t = build({ repos: [repo('a')], mrs: [mr('a', { ci: 'running' })], record: { mergeOrder: [], ignoreRepos: ['a'] } })
  assert.deepEqual(t.waiting, [])
})
const branchAt = (name: string, unreleasedAt: number | null) =>
  ({ name, originSha: 'x', ahead: 0, behind: 0, isDev: false, behindRelease: 0, notInDev: 2, lastCommitAt: NOW - HOUR, unreleasedAt })
const mergedYesterday = mr('a', { state: 'merged', mergedAt: NOW - DAY, sourceBranch: 'feature/APP-179-old', review: null })
test('new work after a merge puts the repo back at Code', () => {
  const t = build({ repos: [repo('a', { branches: [branchAt('feature/APP-179-x', NOW - HOUR)] })], mrs: [mergedYesterday] })
  assert.equal(t.stage, 'code')
  assert.deepEqual(texts(t), ['a: new work without an MR'])
})
test('new work on the merged branch itself also counts', () => {
  const t = build({ repos: [repo('a', { branches: [branchAt('feature/APP-179-old', NOW - HOUR)] })], mrs: [mergedYesterday] })
  assert.equal(t.stage, 'code')
})
test('a squashed branch or one without unreleased commits stays merged', () => {
  const branches = [branchAt('feature/APP-179-old', NOW - 2 * DAY), branchAt('feature/APP-179-y', null)]
  const t = build({ repos: [repo('a', { branches })], mrs: [mergedYesterday] })
  assert.equal(t.stage, 'merged')
  assert.deepEqual(t.needs, [])
})
test('a merged repo with a draft for its new work stays as it was', () => {
  const t = build({ repos: [repo('a')], mrs: [mergedYesterday, mr('a', { iid: 2, draft: true, sha: 'a-sha' })] })
  assert.equal(t.stage, 'merged')
})

const NEW_MR = 'https://gitlab.example.com/g/a/-/merge_requests/new?merge_request%5Bsource_branch%5D=feature%2FAPP-179-x&merge_request%5Btarget_branch%5D=master'
test('a pushed branch without an MR links to creating one', () => {
  const t = build({ repos: [repo('a')] })
  assert.equal(t.repos[0].branches[0].createMrUrl, NEW_MR)
  assert.deepEqual(t.needs.map((n) => [n.text, n.linkText, n.url]), [['no MR', 'Create MR', NEW_MR]])
})
test('does not offer an MR for a branch GitLab does not have', () => {
  const r = repo('a')
  r.branches[0].originSha = null
  const t = build({ repos: [r] })
  assert.equal(t.repos[0].branches[0].createMrUrl, null)
  assert.deepEqual(t.needs.map((n) => [n.text, n.linkText, n.url]), [['branch not pushed', null, null], ['no MR', null, null]])
})
test('does not offer an MR when one is open, all is merged, or GitLab was not read', () => {
  const urls = (over: Partial<TicketInput>) => build({ repos: [repo('a')], ...over }).repos[0].branches[0].createMrUrl
  assert.equal(urls({ mrs: [mr('a')] }), null)
  assert.equal(urls({ mrs: [mr('a', { state: 'merged', mergedAt: NOW, review: null })] }), null)
  assert.equal(urls({ projectFailures: { 'g/a': 'timed out' } }), null)
})
test('new work after a merge links to creating its MR', () => {
  const t = build({ repos: [repo('a')], mrs: [mergedYesterday] })
  assert.deepEqual(t.needs.map((n) => [n.text, n.linkText]), [['new work without an MR', 'Create MR']])
})
test('marks failed CI and conflicts as broken, and nothing else', () => {
  const t = build({ repos: [repo('a'), repo('b')], mrs: [mr('a', { ci: 'failed', conflict: 'yes', review: review({ openComments: 1 }) })] })
  assert.deepEqual(t.needs.map((n) => [n.text, n.isBroken]), [['CI failed', true], ['resolve conflict', true], ['1 open comment', false], ['no MR', false]])
})
test('offers to merge the ticket branch to dev, whichever branch is checked out', () => {
  const devBranches = [{ name: 'feature/OPS-3-dev', lastCommitAt: NOW }]
  const [own] = repo('a').branches
  const other = { ...own, name: 'feature/APP-179-y' }
  const dev = { ...own, name: 'shared', isDev: true }
  const devMerge = (over: Partial<GitRepo>) => build({ repos: [repo('a', { devBranches, ...over })] }).repos[0].devMerge
  assert.deepEqual(devMerge({}), { branch: own.name, targets: devBranches, missing: 2, pipeline: null })
  assert.deepEqual(devMerge({ currentBranch: 'master' }), { branch: own.name, targets: devBranches, missing: 2, pipeline: null })
  assert.equal(devMerge({ currentBranch: other.name, branches: [own, other] })?.branch, other.name)
  assert.equal(devMerge({ currentBranch: dev.name, branches: [own, dev] })?.branch, own.name)
  // Which of the two is meant is not known until one is checked out.
  assert.equal(devMerge({ currentBranch: 'master', branches: [own, other] }), null)
  assert.equal(devMerge({ currentBranch: dev.name, branches: [dev] }), null)
  assert.equal(devMerge({ devBranches: [], branches: [{ ...own, notInDev: null }] }), null)
  assert.equal(build({ repos: [repo('a', { devBranches })], mrs: [mr('a', { state: 'merged', mergedAt: NOW })] }).repos[0].devMerge, null)
})
test('says how far a branch is behind the release branch, unless it is merged or a dev branch', () => {
  const [own] = repo('a').branches
  const behind = (over: object, mrs: Mr[] = []) => build({ repos: [repo('a', { branches: [{ ...own, behindRelease: 12, ...over }] })], mrs }).repos[0].branches[0].behindRelease
  assert.deepEqual(behind({}), { name: 'master', commits: 12 })
  assert.equal(behind({ behindRelease: 0 }), null)
  assert.equal(behind({ behindRelease: null }), null)
  assert.equal(behind({ isDev: true }), null)
  assert.equal(behind({}, [mr('a', { state: 'merged', mergedAt: NOW })]), null)
})
test('gives the pipeline of the dev branch to the repo of that project', () => {
  const pipeline = { status: 'running', mrUrl: 'https://gitlab.example.com/p/1' }
  const t = build({ repos: ['a', 'b'].map((name) => repo(name, { devBranches: [{ name: 'shop-dev', lastCommitAt: NOW }] })), devPipelines: { 'g/b': pipeline } })
  assert.deepEqual(t.repos.map(({ devMerge }) => devMerge?.pipeline), [null, pipeline])
})
test('gives a merge under way to the repo of that project', () => {
  const merge = { branch: 'x', into: 'shop-dev', from: 'x', left: ['a.go'], isCommitted: false }
  assert.deepEqual(build({ repos: [repo('a'), repo('b')], merges: { 'g/b': merge } }).repos.map((item) => item.merge), [null, merge])
})
test('next names a merge under way before anything else', () => {
  const merge = { branch: 'x', into: 'shop-dev', from: 'x', left: ['a.go'], isCommitted: false }
  const t = build({ repos: [repo('a'), repo('b')], merges: { 'g/b': merge } })
  assert.equal(t.next, 'Finish the merge in b')
})
test('next asks for a merge to dev once nothing is broken and CI is done', () => {
  const devBranches = [{ name: 'shop-dev', lastCommitAt: NOW }]
  const [branch] = repo('c').branches
  const level = { devBranches, branches: [{ ...branch, notInDev: 0 }] }
  const mrs = [mr('a'), mr('b'), mr('c')]
  const next = (over: Partial<TicketInput>) => build({ repos: [repo('a', { devBranches }), repo('b', { devBranches }), repo('c', level)], mrs, ...over }).next
  assert.equal(next({}), 'Merge 2 repos to dev')
  assert.equal(next({ repos: [repo('a')], mrs: [mr('a')] }), 'Get 1 MR reviewed and merged; merge order not set')
  assert.equal(next({ record: { mergeOrder: [], ignoreRepos: ['a'] } }), 'Merge 1 repo to dev')
  assert.equal(next({ mrs: [mr('a', { ci: 'running' }), mr('b'), mr('c')] }), 'Wait for CI in 1 repo')
  assert.equal(next({ mrs: [mr('a', { ci: 'failed' }), mr('b'), mr('c')] }), 'Fix 1 item below')
})
test('says which repos have uncommitted files', () => {
  assert.deepEqual(build({ repos: [repo('a', { dirty: true }), repo('b')] }).repos.map(({ dirty }) => dirty), [true, false])
})
const DEV_BRANCH = 'feature/APP-179-dev'
const withDevBranch = (over: Partial<GitRepo> = {}) => {
  const [own] = repo('a').branches
  return repo('a', { branches: [own, { ...own, name: DEV_BRANCH, isDev: true, behind: 16 }], ...over })
}
const devMr = mr('a', { iid: 23, sourceBranch: DEV_BRANCH, ci: 'failed' })
test('the MR and missing commits of a dev branch are not work of the ticket', () => {
  const t = build({ repos: [withDevBranch()], mrs: [mr('a'), devMr] })
  assert.equal(t.stage, 'open')
  assert.deepEqual(t.needs, [])
  assert.equal(t.next, 'Get 1 MR reviewed and merged; merge order not set')
})
test('a ticket is merged although the MR of its dev branch stays open', () => {
  assert.equal(build({ repos: [withDevBranch()], mrs: [mr('a', { state: 'merged', mergedAt: NOW }), devMr] }).next, 'All merged')
})
test('the MR of a dev branch does not stand in for that of the ticket branch', () => {
  // The second one is only on GitLab.
  for (const repos of [[withDevBranch()], [repo('a', { devBranches: [{ name: DEV_BRANCH, lastCommitAt: NOW }] })]]) {
    const t = build({ repos, mrs: [devMr] })
    assert.equal(t.stage, 'code')
    assert.deepEqual(t.needs.map((n) => [n.text, n.url]), [['no MR', NEW_MR]])
  }
})
test('a repo on the dev branch is not on the ticket', () => {
  const t = build({ repos: [withDevBranch({ currentBranch: DEV_BRANCH })], mrs: [mr('a')] })
  assert.equal(t.rightBranch, 0)
  assert.equal(t.repos[0].checkout, 'other-branch')
})
test('a repo with nothing but a dev-like branch counts that one, as it may be the ticket branch', () => {
  const [own] = repo('a').branches
  const t = build({ repos: [repo('a', { currentBranch: DEV_BRANCH, branches: [{ ...own, name: DEV_BRANCH, isDev: true }] })], mrs: [{ ...devMr, ci: 'success' }] })
  assert.equal(t.stage, 'open')
  assert.equal(t.rightBranch, 1)
})
test('an MR into another branch than the release branch is shown but does not count', () => {
  const t = build({ repos: [repo('a')], mrs: [mr('a', { targetBranch: 'develop' })] })
  assert.equal(t.stage, 'code')
  assert.deepEqual(t.needs.map((n) => [n.text, n.linkText, n.url]), [['no MR into master', 'Create MR', NEW_MR]])
  assert.deepEqual(t.repos[0].branches[0].mrs.map(({ iid, into }) => [iid, into]), [[1, 'develop']])
  assert.equal(build({ repos: [repo('a')], mrs: [mr('a')] }).repos[0].branches[0].mrs[0].into, null)
})
test('an MR into the branch of another ticket counts, as the work is built on that', () => {
  const into = (targetBranch: string) => {
    const t = build({ repos: [repo('a')], mrs: [mr('a', { targetBranch })] })
    return [t.stage, t.needs.length, t.repos[0].branches[0].createMrUrl, t.repos[0].branches[0].mrs[0].into]
  }
  assert.deepEqual(into('feature/OPS-102-base'), ['open', 0, null, 'feature/OPS-102-base'])
  assert.deepEqual(into('feature/OPS-102-dev'), ['code', 1, NEW_MR, 'feature/OPS-102-dev'])
})
test('sorts repos by how far they are, the least first and ignored ones last', () => {
  const away = { currentBranch: 'main' }
  const names = ['a-merged', 'b-ready', 'c-ci', 'd-code', 'e-ignored', 'f-ready-away', 'g-unknown']
  const t = build({
    repos: names.map((name) => repo(name, name.endsWith('away') ? away : {})),
    mrs: [mr('a-merged', { state: 'merged', mergedAt: NOW }), mr('b-ready'), mr('c-ci', { ci: 'running' }), mr('f-ready-away')],
    projectFailures: { 'g/g-unknown': 'timed out' }, record: { mergeOrder: [], ignoreRepos: ['e-ignored'] }
  })
  assert.deepEqual(t.repos.map(({ name, stage }) => [name, stage]), [['g-unknown', null], ['d-code', 'code'], ['c-ci', 'ci'],
    ['f-ready-away', 'open'], ['b-ready', 'open'], ['a-merged', 'merged'], ['e-ignored', 'code']])
})
const released = (name: string, status: string, over: Partial<Mr> = {}) =>
  mr(name, { state: 'merged', mergedAt: NOW - HOUR, releaseCi: { branch: 'master', status, url: `https://gitlab.example.com/p/${name}` }, ...over })
test('a pipeline that failed after the merge needs the person', () => {
  const t = build({ repos: [repo('a'), repo('b')], mrs: [released('a', 'failed'), released('b', 'canceled', { releaseCi: { branch: 'master', status: 'canceled', url: null } })] })
  assert.deepEqual(t.needs.map(({ repo, text, linkText, isBroken }) => [repo, text, linkText, isBroken]), [['a', 'master CI failed', 'Open pipeline', true], ['b', 'master CI cancelled', 'Open !1', true]])
  assert.equal(t.needs[0].url, 'https://gitlab.example.com/p/a')
  assert.deepEqual([t.stage, t.next], ['merged', 'Fix 2 items below'])
})
test('waits for the pipeline that runs after the merge, and says when all passed', () => {
  const of = (...mrs: Mr[]) => build({ repos: [repo('a'), repo('b')], mrs })
  const running = of(released('a', 'running'), released('b', 'success'))
  assert.deepEqual(running.waiting.map(({ repo, text, linkText }) => [repo, text, linkText]), [['a', 'master CI running', 'Open pipeline']])
  assert.equal(running.next, 'Wait for master CI in 1 repo')
  assert.equal(of(released('a', 'success'), released('b', 'success')).next, 'All merged, and master CI passed')
  assert.equal(of(released('a', 'success'), released('b', 'none')).next, 'All merged')
})
test('expects a pipeline in the first minutes after a merge', () => {
  const statusAt = (mergedAt: number) => build({ repos: [repo('a')], mrs: [released('a', 'none', { mergedAt })] }).repos[0].branches[0].mrs[0].releaseCi?.status
  assert.deepEqual([statusAt(NOW - 60_000), statusAt(NOW - HOUR)], ['pending', 'none'])
})
