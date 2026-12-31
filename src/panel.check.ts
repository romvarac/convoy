// `orca plugin check` renders the panel once per scenario.
import { defineCheck } from 'orca/testing'
import { EMPTY_RECORD, NOW, SAMPLE, SAMPLE_TAG, sampleRepo } from './fixture'

const settings = { reposFolder: '~/code', ticketPrefixes: 'APP, OPS', gitlabHost: 'gitlab.com', releaseBranch: 'main' }

const onBranch = (branch: string) => ({
  'workspace.readContext': { workspaceId: 'w', branch, displayName: 'w', terminals: [] }
})

const noTags = () => ({ tags: [], problems: [] })

export default defineCheck({
  setup: { settings: { ...settings, reposFolder: '', ticketPrefixes: '' }, results: onBranch('master') },
  list: {
    settings, results: onBranch('master'),
    requests: { 'tags.get': () => ({ tags: [SAMPLE_TAG], problems: [] }), 'tickets.list': () => ({ problems: [], olderCount: 2,
      assigned: [{ key: 'APP-190', name: 'export report', status: { name: 'To Do', stage: 'new' }, url: 'https://example.atlassian.net/browse/APP-190' }],
      done: [{ key: 'APP-150', name: 'login page', status: { name: 'Live', stage: 'done' }, repoCount: 2, lastCommitAt: NOW, latestRepo: 'web-app', stalled: false }], tickets: [
      { key: 'APP-179', name: 'checkout page', status: { name: 'In Review', stage: 'started' }, repoCount: 10, lastCommitAt: NOW, latestRepo: 'web-app', stalled: false },
      { key: 'OPS-33', name: '', status: null, repoCount: 1, lastCommitAt: NOW - 45 * 86_400_000, latestRepo: 'reports', stalled: true }
    ] }) }
  },
  ticket: { settings, results: onBranch('feature/APP-179-x'), requests: { 'tags.get': noTags, 'ticket.get': () => SAMPLE } },
  loggedOut: {
    settings, results: onBranch('feature/APP-179-x'),
    requests: { 'tags.get': noTags, 'ticket.get': () => ({ ...SAMPLE, stage: null, needs: [], next: 'GitLab data incomplete',
      counts: { total: 2, code: 0, ci: 0, merged: 0, unknown: 2 }, problems: ['GitLab: Unauthenticated.'],
      repos: SAMPLE.repos.map((repo) => ({ ...repo, stage: null })) }) }
  },
  merging: {
    settings, results: onBranch('feature/APP-179-x'),
    requests: { 'tags.get': noTags, 'ticket.get': () => ({ ...SAMPLE, repos: [sampleRepo('web-app', { checkout: 'other-branch', currentBranch: 'feature/APP-179-dev',
      merge: { branch: 'feature/APP-179-x', into: 'feature/APP-179-dev', from: 'feature/APP-179-x', left: ['src/cart.ts'], isCommitted: false } })] }) }
  },
  recorded: {
    settings, results: onBranch('feature/APP-179-x'),
    requests: { 'tags.get': noTags, 'ticket.get': () => ({ ...SAMPLE, record: { ...EMPTY_RECORD, mergeOrder: ['web-app'] } }) }
  }
})
