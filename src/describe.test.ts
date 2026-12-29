import { assert, test } from 'orca/testing'
import { describeBranch, describeCheckout, describeFile } from './describe'
import { NOW, sampleRepo } from './fixture'

const mr = sampleRepo('a').branches[0].mrs[0]
const synced = { kind: 'counts', ahead: 0, behind: 0 } as const

test('describes a healthy MR briefly', () => {
  assert.equal(describeBranch({ name: 'b', createMrUrl: null, sync: synced, mrs: [mr] }, NOW), '!12 · CI passed')
})
test('describes everything that is unusual about an MR', () => {
  const odd = { ...mr, draft: true, ci: 'manual', conflict: 'unknown' as const }
  assert.equal(describeBranch({ name: 'b', createMrUrl: null, sync: { kind: 'counts', ahead: 2, behind: 11 }, mrs: [odd] }, NOW),
    'pull 11 · push 2 · !12 draft · CI manual · conflict ?')
})
test('says no MR only when GitLab was read', () => {
  assert.equal(describeBranch({ name: 'b', createMrUrl: null, sync: synced, mrs: [] }, NOW), 'no MR')
  assert.equal(describeBranch({ name: 'b', createMrUrl: null, sync: synced, mrs: [] }, NOW, true), 'MR ?')
})
test('shortens a long list of merged MRs', () => {
  const merged = [218, 216, 213].map((iid) => ({ ...mr, iid, state: 'merged' as const, ci: 'none' }))
  assert.equal(describeBranch({ name: null, createMrUrl: null, sync: null, mrs: merged }, NOW), '!218 merged, 2 more')
})
test('shows an unknown pipeline and one GitLab adds later', () => {
  assert.equal(describeBranch({ name: 'b', createMrUrl: null, sync: synced, mrs: [{ ...mr, ci: 'unknown' }] }, NOW), '!12 · CI ?')
  assert.equal(describeBranch({ name: 'b', createMrUrl: null, sync: { kind: 'fetch-needed' }, mrs: [{ ...mr, ci: 'waiting_for_resource' }] }, NOW),
    'fetch needed · !12 · CI waiting for resource')
})
test('names the other branch a repo is on', () => {
  assert.equal(describeCheckout(sampleRepo('a', { checkout: 'other-branch', currentBranch: 'feature/OPS-32-dev' })), 'on OPS-32-dev')
  assert.equal(describeCheckout(sampleRepo('a', { checkout: 'other-branch', currentBranch: null })), 'on no branch')
  assert.equal(describeCheckout(sampleRepo('a')), null)
})
test('shows open comments, an approval and how long the MR has been open', () => {
  const old = { ...mr, createdAt: NOW - 26 * 86_400_000, review: { openComments: 1, hasReviewer: true, approved: true } }
  assert.equal(describeBranch({ name: 'b', createMrUrl: null, sync: synced, mrs: [old] }, NOW), '!12 · CI passed · 1 open comment · approved · open 26d')
})
test('says when the review could not be read', () => {
  assert.equal(describeBranch({ name: 'b', createMrUrl: null, sync: synced, mrs: [{ ...mr, review: null }] }, NOW), '!12 · CI passed · review ?')
})
test('describes a changed file', () => {
  assert.equal(describeFile({ path: 'a', kind: 'changed', added: 120, removed: 14 }), '+120 −14')
  assert.equal(describeFile({ path: 'a', kind: 'new', added: 88, removed: 0 }), 'new · +88')
  assert.equal(describeFile({ path: 'a', kind: 'deleted', added: 0, removed: 5 }), 'deleted · −5')
  assert.equal(describeFile({ path: 'a', kind: 'changed', added: null, removed: null }), 'binary')
  assert.equal(describeFile({ path: 'a', kind: 'new', added: 0, removed: 0 }), 'new')
})
