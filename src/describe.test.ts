import { assert, test } from 'orca/testing'
import { describeBranch, describeCheckout } from './describe'
import { sampleRepo } from './fixture'

const mr = sampleRepo('a').branches[0].mrs[0]
const synced = { kind: 'counts', ahead: 0, behind: 0 } as const

test('describes a healthy MR briefly', () => {
  assert.equal(describeBranch({ name: 'b', sync: synced, mrs: [mr] }), '!12 · CI passed')
})
test('describes everything that is unusual about an MR', () => {
  const odd = { ...mr, draft: true, ci: 'manual', conflict: 'unknown' as const }
  assert.equal(describeBranch({ name: 'b', sync: { kind: 'counts', ahead: 2, behind: 11 }, mrs: [odd] }),
    'pull 11 · push 2 · !12 draft · CI manual · conflict ?')
})
test('says no MR only when GitLab was read', () => {
  assert.equal(describeBranch({ name: 'b', sync: synced, mrs: [] }), 'no MR')
  assert.equal(describeBranch({ name: 'b', sync: synced, mrs: [] }, true), 'MR ?')
})
test('shortens a long list of merged MRs', () => {
  const merged = [218, 216, 213].map((iid) => ({ ...mr, iid, state: 'merged' as const, ci: 'none' }))
  assert.equal(describeBranch({ name: null, sync: null, mrs: merged }), '!218 merged, 2 more')
})
test('shows an unknown pipeline and one GitLab adds later', () => {
  assert.equal(describeBranch({ name: 'b', sync: synced, mrs: [{ ...mr, ci: 'unknown' }] }), '!12 · CI ?')
  assert.equal(describeBranch({ name: 'b', sync: { kind: 'fetch-needed' }, mrs: [{ ...mr, ci: 'waiting_for_resource' }] }),
    'fetch needed · !12 · CI waiting for resource')
})
test('names the other branch a repo is on', () => {
  assert.equal(describeCheckout(sampleRepo('a', { checkout: 'other-branch', currentBranch: 'feature/OPS-32-dev' })), 'on OPS-32-dev')
  assert.equal(describeCheckout(sampleRepo('a', { checkout: 'other-branch', currentBranch: null })), 'on no branch')
  assert.equal(describeCheckout(sampleRepo('a')), null)
})
