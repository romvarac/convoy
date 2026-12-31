import { assert, test } from 'orca/testing'
import { readMrs as readMrsWith, readDev, retryUnreached, type Get } from './gitlab'
import { ticketKeys } from './keys'

const readMrs = (key: string, local: { project: string; branch: string }[], get: Get) =>
  readMrsWith(key, local, { get, keys: ticketKeys(['APP']), host: 'gitlab.example.com', releaseBranch: 'master' })

const SHA = 'a'.repeat(40)
function raw(over: Record<string, unknown> = {}) {
  return { iid: 7, state: 'opened', title: 'feat(APP-179): x', source_branch: 'feature/APP-179-x', target_branch: 'master',
    draft: false, sha: SHA, web_url: 'https://gitlab.example.com/g/svc/-/merge_requests/7', references: { full: 'g/svc!7' },
    created_at: '2026-12-28T00:00:00Z', merged_at: null, reviewers: [], user_notes_count: 0, ...over }
}
const detail = (over: Record<string, unknown> = {}) =>
  raw({ head_pipeline: { status: 'success' }, detailed_merge_status: 'mergeable', has_conflicts: false, ...over })

/** Answers like GitLab's API, by path. An Error is thrown; an unlisted path is a test mistake. */
function gitlab(answers: { search?: unknown; branch?: unknown; detail?: unknown; commit?: unknown; approvals?: unknown; discussions?: unknown }) {
  const calls: string[] = []
  const get = async (path: string) => {
    calls.push(path)
    const kind = path.startsWith('merge_requests?') ? 'search' : path.includes('source_branch=') ? 'branch'
      : path.endsWith('/approvals') ? 'approvals' : path.includes('/discussions?') ? 'discussions'
      : path.includes('/repository/commits/') ? 'commit' : 'detail'
    const answer = answers[kind] ?? (kind === 'search' || kind === 'branch' ? [] : kind === 'approvals' ? { approved_by: [] } : undefined)
    if (answer === undefined) throw new Error(`unexpected ${path}`)
    if (answer instanceof Error) throw answer
    return answer
  }
  return { get, calls }
}
const LOCAL = [{ project: 'g/svc', branch: 'feature/APP-179-x' }]

test('reads an open MR found by title and by branch once', async () => {
  const { get } = gitlab({ search: [raw()], branch: [raw()], detail: detail({ head_pipeline: { status: 'manual' } }) })
  const result = await readMrs('APP-179', LOCAL, get)
  assert.deepEqual(result, { searchFailure: null, projectFailures: {}, mrs: [{ project: 'g/svc', iid: 7,
    url: 'https://gitlab.example.com/g/svc/-/merge_requests/7', title: 'feat(APP-179): x', state: 'open', draft: false,
    sourceBranch: 'feature/APP-179-x', targetBranch: 'master', sha: SHA, ci: 'manual', conflict: 'no', committedAt: null,
    createdAt: Date.parse('2026-12-28T00:00:00Z'), mergedAt: null, releaseCi: null, review: { openComments: 0, hasReviewer: false, approved: false } }] })
})
test('drops MRs of a longer ticket number', async () => {
  const other = raw({ title: 'feat(APP-1790): y', source_branch: 'feature/APP-1790' })
  assert.deepEqual((await readMrs('APP-179', [], gitlab({ search: [other] }).get)).mrs, [])
})
test('finds an MR by branch when its title names another ticket', async () => {
  const { get } = gitlab({ branch: [raw({ title: 'feat(APP-170): y' })], detail: detail() })
  assert.deepEqual((await readMrs('APP-179', LOCAL, get)).mrs.map((mr) => mr.title), ['feat(APP-170): y'])
})
test('drops closed MRs', async () => {
  assert.deepEqual((await readMrs('APP-179', [], gitlab({ search: [raw({ state: 'closed' })] }).get)).mrs, [])
})
test('counts a merge only when it went into master', async () => {
  const { get } = gitlab({ search: [raw({ iid: 1, state: 'merged', references: { full: 'g/svc!1' } }),
    raw({ iid: 2, state: 'merged', target_branch: 'develop', references: { full: 'g/svc!2' } })] })
  assert.deepEqual((await readMrs('APP-179', [], get)).mrs.map((mr) => [mr.iid, mr.state]), [[1, 'merged']])
})
test('no pipeline is "none", and an unchecked merge status is an unknown conflict', async () => {
  const { get } = gitlab({ branch: [raw()], detail: detail({ head_pipeline: null, detailed_merge_status: 'unchecked' }) })
  const [mr] = (await readMrs('APP-179', LOCAL, get)).mrs
  assert.deepEqual([mr.ci, mr.conflict], ['none', 'unknown'])
})
test('reports a conflict', async () => {
  const { get } = gitlab({ branch: [raw()], detail: detail({ detailed_merge_status: 'conflict', has_conflicts: true }) })
  assert.equal((await readMrs('APP-179', LOCAL, get)).mrs[0].conflict, 'yes')
})
test('reads the commit date when the branch is not local', async () => {
  const { get } = gitlab({ search: [raw()], detail: detail(), commit: { committed_date: '2026-12-01T00:00:00.000+07:00' } })
  assert.equal((await readMrs('APP-179', [], get)).mrs[0].committedAt, Date.parse('2026-11-30T17:00:00Z'))
})
test('a failed search is reported and branch results are kept', async () => {
  const { get } = gitlab({ search: new Error('401 Unauthorized'), branch: [raw()], detail: detail() })
  const result = await readMrs('APP-179', LOCAL, get)
  assert.equal(result.searchFailure, '401 Unauthorized')
  assert.equal(result.mrs.length, 1)
})
test('a failed branch lookup names its project', async () => {
  const result = await readMrs('APP-179', LOCAL, gitlab({ branch: new Error('timed out') }).get)
  assert.deepEqual(result.projectFailures, { 'g/svc': 'timed out' })
})
test('failed details leave CI and conflicts unknown', async () => {
  const result = await readMrs('APP-179', LOCAL, gitlab({ branch: [raw()], detail: new Error('502') }).get)
  assert.deepEqual([result.mrs[0].ci, result.mrs[0].conflict], ['unknown', 'unknown'])
  assert.deepEqual(result.projectFailures, { 'g/svc': '502' })
})
test('an answer with the wrong shape is a failure, not an empty list', async () => {
  const result = await readMrs('APP-179', [], gitlab({ search: { message: 'maintenance' } }).get)
  assert.equal(result.searchFailure, 'unexpected answer from GitLab')
})
test('a full page of results is reported as possibly incomplete', async () => {
  const page = Array.from({ length: 100 }, (_, i) => raw({ iid: i, state: 'closed' }))
  assert.equal((await readMrs('APP-179', [], gitlab({ search: page }).get)).searchFailure, 'more than 100 MRs match; some are missing')
})

const note = (over: object) => ({ notes: [{ resolvable: true, resolved: false }, { resolvable: true, resolved: false }], ...over })
const readReview = async (over: Record<string, unknown>, answers: Parameters<typeof gitlab>[0]) =>
  (await readMrs('APP-179', LOCAL, gitlab({ branch: [raw()], detail: detail(over), ...answers }).get)).mrs[0].review

test('counts comment threads that are not resolved', async () => {
  const discussions = [note({}), note({ notes: [{ resolvable: true, resolved: true }] }), note({ notes: [{ resolvable: false }] })]
  assert.deepEqual(await readReview({ user_notes_count: 4 }, { discussions }), { openComments: 1, hasReviewer: false, approved: false })
})
test('reads the reviewer and the approval', async () => {
  const review = await readReview({ reviewers: [{ id: 1 }] }, { approvals: { approved_by: [{ user: { id: 1 } }] } })
  assert.deepEqual(review, { openComments: 0, hasReviewer: true, approved: true })
})
test('is not approved while more approvals are required', async () => {
  const review = await readReview({}, { approvals: { approved_by: [{}], approvals_left: 1 } })
  assert.equal(review?.approved, false)
})
test('a review that cannot be read leaves the rest of the MR known', async () => {
  const { get } = gitlab({ branch: [raw()], detail: detail(), approvals: new Error('403') })
  const result = await readMrs('APP-179', LOCAL, get)
  assert.deepEqual([result.mrs[0].ci, result.mrs[0].review, result.projectFailures], ['success', null, {}])
})
test('a full page of comments leaves the review unknown', async () => {
  const discussions = Array.from({ length: 100 }, () => note({}))
  assert.equal(await readReview({ user_notes_count: 200 }, { discussions }), null)
})
test('reads when an MR was merged', async () => {
  const { get } = gitlab({ search: [raw({ state: 'merged', merged_at: '2026-12-29T00:00:00Z' })] })
  assert.equal((await readMrs('APP-179', [], get)).mrs[0].mergedAt, Date.parse('2026-12-29T00:00:00Z'))
})

const UNREACHED = 'Get "https://gitlab.example.com/api/v4/x": dial tcp 10.0.0.1:443: i/o timeout'
const failing = (...messages: string[]) => {
  const calls: string[] = []
  const get: Get = async (path) => {
    calls.push(path)
    const message = messages.shift()
    if (message) throw new Error(message)
    return 'answer'
  }
  return { calls, get: retryUnreached(get) }
}
test('asks once more when GitLab was not reached', async () => {
  const { calls, get } = failing(UNREACHED)
  assert.equal(await get('x'), 'answer')
  assert.deepEqual(calls, ['x', 'x'])
})
test('gives up after the second try, in plain words', async () => {
  const { calls, get } = failing(UNREACHED, UNREACHED)
  await assert.rejects(get('x'), /^Error: could not reach GitLab$/)
  assert.equal(calls.length, 2)
})
test('does not repeat a question GitLab refused', async () => {
  const { calls, get } = failing('403 Forbidden')
  await assert.rejects(get('x'), /^Error: 403 Forbidden$/)
  assert.equal(calls.length, 1)
})
test("reads a dev branch's newest pipeline and its own open MR", async () => {
  const asked: string[] = []
  const read = (commit: unknown, mrs: unknown) => readDev(async (path) => {
    asked.push(path)
    const answer = path.includes('/merge_requests?') ? mrs : commit
    if (answer instanceof Error) throw answer
    return answer
  }, 'gitlab.example.com', 'g/svc', 'feature/x-dev')
  const mrUrl = 'https://gitlab.example.com/g/svc/-/merge_requests/7'
  const failed = { last_pipeline: { status: 'failed' } }
  assert.deepEqual(await read(failed, [raw()]), { status: 'failed', mrUrl })
  assert.deepEqual(asked, ['projects/g%2Fsvc/repository/commits/feature%2Fx-dev', 'projects/g%2Fsvc/merge_requests?state=opened&source_branch=feature%2Fx-dev&per_page=1'])
  assert.deepEqual(await read({ last_pipeline: null }, []), { status: 'none', mrUrl: null })
  assert.deepEqual(await read(new Error('404'), [raw()]), { status: 'unknown', mrUrl })
  assert.deepEqual(await read(failed, new Error('500')), { status: 'failed', mrUrl: null })
  assert.deepEqual(await read(failed, [raw({ web_url: 'https://elsewhere.example.com/7' })]), { status: 'failed', mrUrl: null })
})
/** Merged requests, and the pipeline of each commit or branch; an Error is thrown. */
async function releaseCi(merged: Record<string, unknown>[], pipelines: Record<string, string | Error | null>) {
  const asked: string[] = []
  const get: Get = async (path) => {
    if (path.startsWith('merge_requests?')) return merged.map((over) => raw({ state: 'merged', merged_at: '2026-12-29T00:00:00Z', ...over }))
    const ref = path.split('/repository/commits/')[1]
    asked.push(ref)
    const status = pipelines[ref]
    if (status === undefined || status instanceof Error) throw status ?? new Error(`unexpected ${path}`)
    return { last_pipeline: status === null ? null : { status, web_url: `https://gitlab.example.com/p/${ref}` } }
  }
  const { mrs, projectFailures } = await readMrs('APP-179', [], get)
  assert.deepEqual(projectFailures, {})
  return { found: mrs.map((mr) => mr.releaseCi && [mr.iid, mr.releaseCi.status, mr.releaseCi.url]), asked }
}
test('reads the pipeline that ran on the release branch after a merge', async () => {
  assert.deepEqual(await releaseCi([{ merge_commit_sha: 'm1' }], { m1: 'running' }), { found: [[7, 'running', 'https://gitlab.example.com/p/m1']], asked: ['m1'] })
  assert.deepEqual((await releaseCi([{ merge_commit_sha: null, squash_commit_sha: 's1' }], { s1: 'success' })).asked, ['s1'])
  assert.deepEqual((await releaseCi([{}], { [SHA]: null })).found, [[7, 'none', null]])
  assert.deepEqual((await releaseCi([{ merge_commit_sha: 'm1' }], { m1: new Error('timed out') })).found, [[7, 'unknown', null]])
})
test('reads it only for the newest merge of a repo', async () => {
  const old = { iid: 1, references: { full: 'g/svc!1' }, merge_commit_sha: 'old', merged_at: '2026-12-20T00:00:00Z' }
  assert.deepEqual(await releaseCi([old, { merge_commit_sha: 'new' }], { new: 'success' }), { found: [null, [7, 'success', 'https://gitlab.example.com/p/new']], asked: ['new'] })
})
test('a failed pipeline no longer counts once a newer one of the release branch passed or runs', async () => {
  const after = async (newest: string | Error | null) => (await releaseCi([{ merge_commit_sha: 'm1' }], { m1: 'failed', master: newest })).found[0]?.[1]
  assert.deepEqual([await after('success'), await after('running'), await after('failed'), await after('skipped'), await after(null), await after(new Error('x'))],
    ['success', 'running', 'failed', 'failed', 'failed', 'failed'])
})
