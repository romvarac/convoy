// Sample answers for the panel's tests and for `orca plugin check`.
import type { BranchChanges, RepoView, TagView, TicketRecord, TicketView } from './protocol'

export const NOW = Date.UTC(2026, 11, 29, 4)
const HOUR = 3_600_000
export const EMPTY_RECORD: TicketRecord = { mergeOrder: [], ignoreRepos: [] }

export function sampleRepo(name: string, over: Partial<RepoView> = {}): RepoView {
  return {
    name, ignored: false, checkout: 'ok', currentBranch: 'feature/APP-179-x', stage: 'open', lastCommitAt: NOW - HOUR,
    lastCommitUncertain: false, stalled: false, devMerge: null, merge: null, dirty: false,
    branches: [{ name: 'feature/APP-179-x', sync: { kind: 'counts', ahead: 0, behind: 0 }, mrs: [{ iid: 12,
      url: 'https://gitlab.example.com/g/x/-/merge_requests/12', state: 'open', draft: false, ci: 'success', conflict: 'no',
      createdAt: NOW - HOUR, into: null, releaseCi: null, review: { openComments: 0, hasReviewer: false, approved: false } }], createMrUrl: null, isDev: false, behindRelease: null }],
    ...over
  }
}

export const SAMPLE: TicketView = {
  key: 'APP-179', url: 'https://jira.example.com/browse/APP-179', stage: 'code', counts: { total: 2, code: 1, ci: 1, merged: 0, unknown: 0 }, rightBranch: 1,
  next: 'Fix 1 item below',
  needs: [{ repo: 'billing-service', text: 'no MR', url: 'https://gitlab.example.com/new-mr', linkText: 'Create MR', isBroken: false }],
  waiting: [{ repo: 'web-app', text: 'waiting for review', url: 'https://gitlab.example.com/g/x/-/merge_requests/12', linkText: 'Open !12', since: NOW - 2 * 24 * HOUR }],
  repos: [
    sampleRepo('billing-service', { checkout: 'other-branch', currentBranch: 'feature/APP-102-long', stage: 'code',
      stalled: true, branches: [{ name: 'feature/APP-179-x', sync: { kind: 'counts', ahead: 0, behind: 0 }, mrs: [], createMrUrl: 'https://gitlab.example.com/new-mr', isDev: false, behindRelease: null }] }),
    sampleRepo('web-app')
  ],
  lastWork: { repo: 'web-app', at: NOW - HOUR, subject: 'feat: add checkout page' },
  record: EMPTY_RECORD, problems: [], readAt: NOW
}

export const SAMPLE_TAG: TagView = {
  key: 'APP-102', title: 'checkout page', author: 'Sam', at: NOW - HOUR, text: '@Lee can you check the totals?',
  url: 'https://example.atlassian.net/browse/APP-102?focusedCommentId=12', ids: ['12', '11']
}

export const SAMPLE_CHANGES: BranchChanges = {
  branch: 'feature/APP-179-x', fileCount: 3, added: 208, removed: 14,
  files: [
    { path: 'internal/trip/cost.go', kind: 'new', added: 88, removed: 0 },
    { path: 'internal/trip/service.go', kind: 'changed', added: 120, removed: 14 },
    { path: 'logo.png', kind: 'changed', added: null, removed: null }
  ]
}
