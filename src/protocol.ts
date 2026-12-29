// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.

export type Stage = 'code' | 'ci' | 'open' | 'merged'

/** Counts are as of the last fetch, which only the Fetch button runs. */
export type Sync =
  | { kind: 'counts'; ahead: number; behind: number }
  | { kind: 'fetch-needed' }
  | { kind: 'not-pushed' }

export type MrView = {
  iid: number
  url: string
  state: 'open' | 'merged'
  draft: boolean
  /** GitLab's pipeline status, `none` without a pipeline, `unknown` when the lookup failed. */
  ci: string
  conflict: 'yes' | 'no' | 'unknown'
  createdAt: number
  /** Null when it was not read: a merged one, or a failed lookup. */
  review: Review | null
}

export type Review = { openComments: number; hasReviewer: boolean; approved: boolean }

export type BranchView = {
  /** Null for merge requests whose branch is not in the local clone. */
  name: string | null
  sync: Sync | null
  mrs: MrView[]
  /** GitLab's page for a new merge request, when the branch is pushed and has none open. */
  createMrUrl: string | null
}

/** A branch on GitLab, as of the last fetch, that tickets are merged into for testing. */
export type DevBranch = { name: string; lastCommitAt: number }

export type RepoView = {
  name: string
  ignored: boolean
  checkout: 'ok' | 'other-branch' | 'no-local-branch' | 'not-cloned'
  currentBranch: string | null
  /** Null when GitLab could not be read for this repo. */
  stage: Stage | null
  lastCommitAt: number | null
  /** The local copy is behind GitLab, so `lastCommitAt` may be too old. */
  lastCommitUncertain: boolean
  stalled: boolean
  branches: BranchView[]
  /** What can be merged to dev: `branch` into any of `targets`, the most recently used first. */
  devMerge: { branch: string; targets: DevBranch[] } | null
}

/** `added` and `removed` count lines, and are null for a binary file. */
export type ChangedFile = { path: string; kind: 'new' | 'deleted' | 'changed'; added: number | null; removed: number | null }

/** Commits on the local branch since it left the release branch. */
export type BranchChanges = {
  branch: string
  /** The first files only, when there are more than `fileCount`. */
  files: ChangedFile[]
  fileCount: number
  added: number
  removed: number
}

export type LinkView = { repo: string; text: string; url: string; linkText: string }
/** `isBroken`: something failed, rather than being left to do. */
export type NeedView = LinkView & { isBroken: boolean }
/** `since`: when the waiting began, if known. */
export type WaitView = LinkView & { since: number | null }
export type Decision = { date: string; question: string; answer: string }

/** What the person records about a ticket, kept in one JSON file per ticket. */
export type TicketRecord = {
  mergeOrder: string[]
  ignoreRepos: string[]
  notes: string[]
  decisions: Decision[]
}

export type TicketView = {
  key: string
  /** The ticket's page, when its address is set. */
  url: string | null
  stage: Stage | null
  counts: { total: number; code: number; ci: number; merged: number; unknown: number }
  rightBranch: number
  next: string
  needs: NeedView[]
  waiting: WaitView[]
  repos: RepoView[]
  lastWork: { repo: string; at: number; subject: string } | null
  record: TicketRecord
  /** Things that could not be read, in words for the person. */
  problems: string[]
  readAt: number
}

export type TicketListItem = {
  key: string
  repoCount: number
  lastCommitAt: number
  latestRepo: string
  stalled: boolean
}

declare module 'orca' {
  interface PluginRequests {
    /** Every ticket with a local branch. Git only, no GitLab calls. */
    'tickets.list': { output: { tickets: TicketListItem[]; problems: string[] } }
    /** Updates `origin/*` in the ticket's repos: never a branch or a file. */
    'ticket.fetch': { input: { key: string }; output: { problems: string[] } }
    'repo.changes': { input: { key: string; repo: string }; output: { branches: BranchChanges[] } }
    /** `isCut`: the diff was too long to show whole. */
    'repo.diff': { input: { key: string; repo: string; branch: string; path: string }; output: { diff: string; isCut: boolean } }
    /** Checks out a branch of the ticket. Refused with uncommitted files. */
    'repo.switch': { input: { key: string; repo: string; branch: string }; output: { done: true } }
    /** Fetches, then moves the checked-out branch forward to origin's. Never merges. */
    'repo.pull': { input: { key: string; repo: string; branch: string }; output: { done: true } }
    /** Merges the release branch into the checked-out branch, without pushing. A conflict changes nothing. */
    'repo.getLatest': { input: { key: string; repo: string; branch: string }; output: { message: string } }
    /** Merges the branch, as GitLab has it, into a dev branch and pushes that. Never touches the repo's files. */
    'repo.mergeToDev': { input: { key: string; repo: string; branch: string; dev: string }; output: { message: string } }
    'repo.openFile': { input: { repo: string; path: string }; output: { done: true } }
    'repo.openTerminal': { input: { repo: string }; output: { done: true } }
    'ticket.get': { input: { key: string }; output: TicketView }
    'record.save': { input: { key: string; record: TicketRecord }; output: { saved: true } }
  }
}
