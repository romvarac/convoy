// `orca plugin check` renders the panel once per scenario.
import { defineCheck } from 'orca/testing'
import { EMPTY_RECORD, NOW, SAMPLE } from './fixture'

const settings = { reposFolder: '~/code', ticketPrefixes: 'APP, OPS', gitlabHost: 'gitlab.com', releaseBranch: 'main' }

const onBranch = (branch: string) => ({
  'workspace.readContext': { workspaceId: 'w', branch, displayName: 'w', terminals: [] }
})

export default defineCheck({
  setup: { settings: { ...settings, reposFolder: '', ticketPrefixes: '' }, results: onBranch('master') },
  list: {
    settings, results: onBranch('master'),
    requests: { 'tickets.list': () => ({ problems: [], olderCount: 2, tickets: [
      { key: 'APP-179', repoCount: 10, lastCommitAt: NOW, latestRepo: 'web-app', stalled: false },
      { key: 'OPS-33', repoCount: 1, lastCommitAt: NOW - 45 * 86_400_000, latestRepo: 'reports', stalled: true }
    ] }) }
  },
  ticket: { settings, results: onBranch('feature/APP-179-x'), requests: { 'ticket.get': () => SAMPLE } },
  loggedOut: {
    settings, results: onBranch('feature/APP-179-x'),
    requests: { 'ticket.get': () => ({ ...SAMPLE, stage: null, needs: [], next: 'GitLab data incomplete',
      counts: { total: 2, code: 0, ci: 0, merged: 0, unknown: 2 }, problems: ['GitLab: Unauthenticated.'],
      repos: SAMPLE.repos.map((repo) => ({ ...repo, stage: null })) }) }
  },
  recorded: {
    settings, results: onBranch('feature/APP-179-x'),
    requests: { 'ticket.get': () => ({ ...SAMPLE, record: { ...EMPTY_RECORD, mergeOrder: ['web-app'], notes: ['Ask about the tax field'],
      decisions: [{ date: '2026-12-28', question: 'Release APP-180 with APP-102?', answer: 'Release together' }] } }) }
  }
})
