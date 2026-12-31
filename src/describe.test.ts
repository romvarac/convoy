import { assert, test } from 'orca/testing'
import { branchFacts, describeCheckout, devFact, groupOf, isCiRunning, nameParts, pipelineFact, stageTone, worstTone, type Fact } from './describe'
import { NOW, sampleRepo } from './fixture'

const describeBranch = (...input: Parameters<typeof branchFacts>) => branchFacts(...input).map(({ text }) => text).join(' · ')
const tones = (...input: Parameters<typeof branchFacts>) => Object.fromEntries(branchFacts(...input).map(({ text, tone }) => [text, tone]))
const mr = sampleRepo('a').branches[0].mrs[0]
const synced = { kind: 'counts', ahead: 0, behind: 0 } as const

test('describes a healthy MR briefly', () => {
  assert.equal(describeBranch({ name: 'b', createMrUrl: null, isDev: false, behindRelease: null, sync: synced, mrs: [mr] }, NOW), '!12 · CI passed')
})
test('describes everything that is unusual about an MR', () => {
  const odd = { ...mr, draft: true, ci: 'manual', conflict: 'unknown' as const }
  assert.equal(describeBranch({ name: 'b', createMrUrl: null, isDev: false, behindRelease: null, sync: { kind: 'counts', ahead: 2, behind: 11 }, mrs: [odd] }, NOW),
    'pull 11 · push 2 · !12 draft · CI manual · conflict ?')
})
test('says no MR only when GitLab was read', () => {
  assert.equal(describeBranch({ name: 'b', createMrUrl: null, isDev: false, behindRelease: null, sync: synced, mrs: [] }, NOW), 'no MR')
  assert.equal(describeBranch({ name: 'b', createMrUrl: null, isDev: false, behindRelease: null, sync: synced, mrs: [] }, NOW, true), 'MR ?')
})
test('shortens a long list of merged MRs', () => {
  const merged = [218, 216, 213].map((iid) => ({ ...mr, iid, state: 'merged' as const, ci: 'none' }))
  assert.equal(describeBranch({ name: null, createMrUrl: null, isDev: false, behindRelease: null, sync: null, mrs: merged }, NOW), '!218 merged, 2 more')
})
test('shows an unknown pipeline and one GitLab adds later', () => {
  assert.equal(describeBranch({ name: 'b', createMrUrl: null, isDev: false, behindRelease: null, sync: synced, mrs: [{ ...mr, ci: 'unknown' }] }, NOW), '!12 · CI ?')
  assert.equal(describeBranch({ name: 'b', createMrUrl: null, isDev: false, behindRelease: null, sync: { kind: 'fetch-needed' }, mrs: [{ ...mr, ci: 'waiting_for_resource' }] }, NOW),
    'fetch needed · !12 · CI waiting for resource')
})
test('names the other branch a repo is on', () => {
  assert.equal(describeCheckout(sampleRepo('a', { checkout: 'other-branch', currentBranch: 'feature/OPS-32-dev' })), 'on OPS-32-dev')
  assert.equal(describeCheckout(sampleRepo('a', { checkout: 'other-branch', currentBranch: null })), 'on no branch')
  assert.equal(describeCheckout(sampleRepo('a')), null)
})
test('shows open comments, an approval and how long the MR has been open', () => {
  const old = { ...mr, createdAt: NOW - 26 * 86_400_000, review: { openComments: 1, hasReviewer: true, approved: true } }
  assert.equal(describeBranch({ name: 'b', createMrUrl: null, isDev: false, behindRelease: null, sync: synced, mrs: [old] }, NOW), '!12 · CI passed · 1 open comment · approved · open 26d')
})
test('says when the review could not be read', () => {
  assert.equal(describeBranch({ name: 'b', createMrUrl: null, isDev: false, behindRelease: null, sync: synced, mrs: [{ ...mr, review: null }] }, NOW), '!12 · CI passed · review ?')
})
test('colours a fact by what it asks of the person', () => {
  const bad = { ...mr, ci: 'failed', conflict: 'yes' as const, review: { openComments: 1, hasReviewer: true, approved: true } }
  assert.deepEqual(tones({ name: 'b', createMrUrl: null, isDev: false, behindRelease: null, sync: { kind: 'counts', ahead: 0, behind: 11 }, mrs: [bad] }, NOW),
    { 'pull 11': 'warning', '!12': undefined, 'CI failed': 'danger', conflict: 'danger', '1 open comment': 'warning', approved: 'success' })
  assert.deepEqual(tones({ name: 'b', createMrUrl: null, isDev: false, behindRelease: null, sync: synced, mrs: [mr] }, NOW), { '!12': undefined, 'CI passed': 'success' })
  assert.deepEqual(tones({ name: 'b', createMrUrl: null, isDev: false, behindRelease: null, sync: synced, mrs: [{ ...mr, ci: 'running' }] }, NOW), { '!12': undefined, 'CI running': 'warning' })
  assert.deepEqual(tones({ name: 'b', createMrUrl: null, isDev: false, behindRelease: null, sync: synced, mrs: [{ ...mr, ci: 'manual', conflict: 'unknown' }] }, NOW),
    { '!12': undefined, 'CI manual': 'neutral', 'conflict ?': undefined })
})
test('colours a missing MR only when GitLab was read, and a merged one as done', () => {
  const none = { name: 'b', createMrUrl: null, isDev: false, behindRelease: null, sync: synced, mrs: [] }
  assert.deepEqual(tones(none, NOW), { 'no MR': 'warning' })
  assert.deepEqual(tones(none, NOW, true), { 'MR ?': undefined })
  assert.deepEqual(tones({ ...none, sync: null, mrs: [{ ...mr, state: 'merged' }] }, NOW), { '!12 merged': 'success' })
})
test('colours the stages from waiting on the person to done', () => {
  assert.deepEqual([stageTone('code'), stageTone('ci'), stageTone('open'), stageTone('merged'), stageTone(null)],
    ['warning', 'warning', 'accent', 'success', 'neutral'])
})
test('says whether the dev branch in use has the work', () => {
  const targets = [{ name: 'feature/OPS-3-dev', lastCommitAt: NOW }, { name: 'old-dev', lastCommitAt: 0 }]
  assert.deepEqual(devFact({ branch: 'b', targets, pipeline: null, missing: 0 }), { text: 'in OPS-3-dev', tone: 'success' })
  assert.deepEqual(devFact({ branch: 'b', targets, pipeline: null, missing: 1 }), { text: '1 commit not in OPS-3-dev', tone: 'warning' })
  assert.deepEqual(devFact({ branch: 'b', targets, pipeline: null, missing: 3 }), { text: '3 commits not in OPS-3-dev', tone: 'warning' })
})
test('says how far a branch is behind the release branch', () => {
  const branch = (commits: number) => ({ name: 'b', createMrUrl: null, isDev: false, behindRelease: { name: 'main', commits }, sync: synced, mrs: [mr] })
  assert.equal(describeBranch(branch(12), NOW), '12 commits behind main · !12 · CI passed')
  assert.equal(describeBranch(branch(1), NOW), '1 commit behind main · !12 · CI passed')
})
test('says how the pipeline of the dev branch went', () => {
  assert.deepEqual(pipelineFact('success'), { text: 'dev CI passed', tone: 'success' })
  assert.deepEqual(pipelineFact('failed'), { text: 'dev CI failed', tone: 'danger' })
  assert.deepEqual(pipelineFact('running'), { text: 'dev CI running', tone: 'warning' })
  assert.deepEqual(pipelineFact('manual'), { text: 'dev CI manual', tone: 'neutral' })
  assert.deepEqual(pipelineFact('none'), { text: 'no dev CI' })
  assert.deepEqual(pipelineFact('unknown'), { text: 'dev CI ?' })
})
test('picks the most urgent colour of several facts', () => {
  const worst = (...tones: Fact['tone'][]) => worstTone(tones.map((tone) => ({ text: 'x', tone })))
  assert.equal(worst('success', 'warning', 'danger', undefined), 'danger')
  assert.equal(worst('success', 'warning', 'neutral'), 'warning')
  assert.equal(worst('success', 'neutral', undefined), undefined)
})
test('tells whether CI is running for the ticket, on an MR or on dev', () => {
  const [branch] = sampleRepo('x').branches
  const withCi = (ci: string, over = {}) => [sampleRepo('x', { branches: [{ ...branch, mrs: [{ ...branch.mrs[0], ci }] }], ...over })]
  const onDev = (status: string) => [sampleRepo('x', { devMerge: { branch: 'b', targets: [], missing: 0, pipeline: { status, mrUrl: null } } })]
  assert.deepEqual(['running', 'pending', 'created', 'success', 'failed', 'manual', 'none', 'unknown'].map((ci) => isCiRunning(withCi(ci))),
    [true, true, true, false, false, false, false, false])
  assert.deepEqual([isCiRunning(onDev('running')), isCiRunning(onDev('manual'))], [true, false])
  assert.equal(isCiRunning(withCi('running', { ignored: true })), false)
})
test('says where an MR goes when that is not the release branch, and expects none for a dev branch', () => {
  const [branch] = sampleRepo('x').branches
  assert.equal(branchFacts({ ...branch, mrs: [{ ...branch.mrs[0], into: 'develop' }] }, NOW)[0].text, '!12 into develop')
  assert.deepEqual(branchFacts({ ...branch, isDev: true, mrs: [] }, NOW), [])
})
test('puts a ticket under what its Jira status means', () => {
  const started = (name: string) => groupOf({ name, stage: 'started' })
  assert.deepEqual([groupOf({ name: 'Ready for review', stage: 'new' }), groupOf({ name: 'Live', stage: 'done' }), groupOf(null)], ['todo', 'done', 'none'])
  assert.deepEqual(['In Review', 'Code review'].map(started), Array(2).fill('review'))
  assert.deepEqual(['In Progress', 'Ready to Test', 'Testing', 'Blocked'].map(started), Array(4).fill('progress'))
})
test('splits the part in brackets off the name of a ticket', () => {
  assert.deepEqual(nameParts('[Shop App] Pay by card'), { area: 'Shop App', name: 'Pay by card' })
  assert.deepEqual(nameParts('[web/api] [Admin] list'), { area: 'web/api', name: '[Admin] list' })
  assert.deepEqual(nameParts('checkout page'), { area: null, name: 'Checkout page' })
  assert.deepEqual([nameParts('[only]'), nameParts('')], [{ area: null, name: '[only]' }, { area: null, name: '' }])
})
test('says how the pipeline after a merge went, and refreshes while it runs', () => {
  const merged = (status: string) => ({ ...mr, state: 'merged' as const, releaseCi: { branch: 'main', status, url: null } })
  const branch = (status: string) => ({ name: 'b', createMrUrl: null, isDev: false, behindRelease: null, sync: null, mrs: [merged(status)] })
  assert.deepEqual(['success', 'running', 'failed', 'none', 'unknown'].map((status) => tones(branch(status), NOW)), [
    { '!12 merged': 'success', 'main CI passed': 'success' }, { '!12 merged': 'success', 'main CI running': 'warning' }, { '!12 merged': 'success', 'main CI failed': 'danger' },
    { '!12 merged': 'success', 'no main CI': undefined }, { '!12 merged': 'success', 'main CI ?': undefined }])
  const running = (status: string) => isCiRunning([{ ...sampleRepo('a'), devMerge: null, branches: [branch(status)] }])
  assert.deepEqual([running('running'), running('success')], [true, false])
})
