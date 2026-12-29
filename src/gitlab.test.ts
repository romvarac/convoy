import { assert, test } from 'orca/testing'
import { readMrs as readMrsWith, type Get } from './gitlab'
import { ticketKeys } from './keys'

const readMrs = (key: string, local: { project: string; branch: string }[], get: Get) =>
  readMrsWith(key, local, { get, keys: ticketKeys(['APP']), host: 'gitlab.example.com', releaseBranch: 'master' })

const SHA = 'a'.repeat(40)
function raw(over: Record<string, unknown> = {}) {
  return { iid: 7, state: 'opened', title: 'feat(APP-179): x', source_branch: 'feature/APP-179-x', target_branch: 'master',
    draft: false, sha: SHA, web_url: 'https://gitlab.example.com/g/svc/-/merge_requests/7', references: { full: 'g/svc!7' }, ...over }
}
const detail = (over: Record<string, unknown> = {}) =>
  raw({ head_pipeline: { status: 'success' }, detailed_merge_status: 'mergeable', has_conflicts: false, ...over })

/** Answers like GitLab's API, by path. An Error is thrown; an unlisted path is a test mistake. */
function gitlab(answers: { search?: unknown; branch?: unknown; detail?: unknown; commit?: unknown }) {
  const calls: string[] = []
  const get = async (path: string) => {
    calls.push(path)
    const kind = path.startsWith('merge_requests?') ? 'search' : path.includes('source_branch=') ? 'branch'
      : path.includes('/repository/commits/') ? 'commit' : 'detail'
    const answer = answers[kind] ?? (kind === 'search' || kind === 'branch' ? [] : undefined)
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
    sourceBranch: 'feature/APP-179-x', sha: SHA, ci: 'manual', conflict: 'no', committedAt: null }] })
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
