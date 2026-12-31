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
  /** Null when it goes into the release branch. */
  into: string | null
  /** Null when it was not read: a merged one, or a failed lookup. */
  review: Review | null
  /** Only of the newest merge in a repo. */
  releaseCi: ReleaseCi | null
}

/** The pipeline that ran on the release branch, named `branch`, after a merge. `status` as in `MrView.ci`. */
export type ReleaseCi = { branch: string; status: string; url: string | null }

export type Review = { openComments: number; hasReviewer: boolean; approved: boolean }

export type BranchView = {
  /** Null for merge requests whose branch is not in the local clone. */
  name: string | null
  sync: Sync | null
  mrs: MrView[]
  /** GitLab's page for a new merge request, when the branch is pushed and has none open. */
  createMrUrl: string | null
  /** Tickets are merged into it for testing. */
  isDev: boolean
  /** How many commits of the release branch it lacks, as of the last fetch; null when none, or when it does not matter. */
  behindRelease: { name: string; commits: number } | null
}

/** A branch on GitLab, as of the last fetch, that tickets are merged into for testing. */
export type DevBranch = { name: string; lastCommitAt: number }

/**
 * Of the newest commit on a dev branch. `status` is GitLab's, or `none` or `unknown` as for a merge request.
 * `mrUrl`: the open merge request of the dev branch itself, null when there is none or it was not read.
 */
export type Pipeline = { status: string; mrUrl: string | null }

/** `missing`: how many commits of `branch` the first target lacks. `pipeline` is that target's. */
export type DevMerge = { branch: string; targets: DevBranch[]; missing: number; pipeline: Pipeline | null }

/**
 * A merge the person is resolving: of `from` into `into`, which is a dev branch, or `branch` itself when
 * it gets the latest. `left`: files with conflicts.
 */
export type MergeView = { branch: string; into: string; from: string; left: string[]; isCommitted: boolean }

/** `hasConflict`: nothing was merged, and the person can resolve it. */
export type MergeAnswer = { message: string; hasConflict?: boolean }

export type RepoView = {
  name: string
  ignored: boolean
  checkout: 'ok' | 'other-branch' | 'no-local-branch' | 'not-cloned'
  currentBranch: string | null
  /** Has uncommitted files. */
  dirty: boolean
  /** Null when GitLab could not be read for this repo. */
  stage: Stage | null
  lastCommitAt: number | null
  /** The local copy is behind GitLab, so `lastCommitAt` may be too old. */
  lastCommitUncertain: boolean
  stalled: boolean
  branches: BranchView[]
  /** What can be merged to dev: `branch` into any of `targets`, the most recently used first. */
  devMerge: DevMerge | null
  merge: MergeView | null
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
/** `isBroken`: something failed, rather than being left to do. The link is null for what is only on this computer. */
export type NeedView = { repo: string; text: string; url: string | null; linkText: string | null; isBroken: boolean }
/** `since`: when the waiting began, if known. */
export type WaitView = LinkView & { since: number | null }

/** What the person records about a ticket, kept in one JSON file per ticket. */
export type TicketRecord = {
  mergeOrder: string[]
  ignoreRepos: string[]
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

/** Three sprints of two weeks. */
export const LISTED_WEEKS = 6

/** In Jira. `name` is the team's own word, and `stage` what Jira counts it as. */
export type TicketStatus = { name: string; stage: 'new' | 'started' | 'done' }

export type TicketListItem = {
  key: string
  /** From its branch names, or else its title in Jira; empty when neither is known. */
  name: string
  /** Null when Jira was not read or does not have it. */
  status: TicketStatus | null
  repoCount: number
  lastCommitAt: number
  latestRepo: string
  stalled: boolean
}

/** Assigned to the person in Jira, with no branch in any repo, so all there is to open is its page. */
export type AssignedTicket = { key: string; name: string; status: TicketStatus; url: string }

/** The newest comment of one ticket that tags the person and is neither answered nor done. `ids`: all of those. */
export type TagView = { key: string; title: string; author: string; at: number; text: string; url: string; ids: string[] }
export type TagsAnswer = { tags: TagView[]; problems: string[] }

declare module 'orca' {
  interface PluginRequests {
    /** Tickets with a local branch and a recent commit; `olderCount` are left out. Git only, no GitLab calls. */
    'tickets.list': { output: { tickets: TicketListItem[]; done: TicketListItem[]; assigned: AssignedTicket[]; olderCount: number; problems: string[] } }
    /** Updates `origin/*` in the ticket's repos: never a branch or a file. */
    'ticket.fetch': { input: { key: string }; output: { problems: string[] } }
    'repo.changes': { input: { key: string; repo: string }; output: { branches: BranchChanges[] } }
    /** `isCut`: the diff was too long to show whole. */
    'repo.diff': { input: { key: string; repo: string; branch: string; path: string }; output: { diff: string; isCut: boolean } }
    /** Checks out a branch of the ticket. Refused with uncommitted files. */
    'repo.switch': { input: { key: string; repo: string; branch: string }; output: { done: true } }
    /** Fetches, then moves the checked-out branch forward to origin's. Never merges. */
    'repo.pull': { input: { key: string; repo: string; branch: string }; output: { done: true } }
    /** Pushes a ticket branch, never over commits that GitLab has and the repo does not. */
    'repo.push': { input: { key: string; repo: string; branch: string }; output: { message: string } }
    /** Merges the release branch into the checked-out branch, without pushing. A conflict changes nothing. */
    'repo.getLatest': { input: { key: string; repo: string; branch: string }; output: MergeAnswer }
    /** Merges the branch, as GitLab has it, into a dev branch and pushes that. Never touches the repo's files. */
    'repo.mergeToDev': { input: { key: string; repo: string; branch: string; dev: string }; output: MergeAnswer }
    /** Starts the merge that had conflicts and opens the editor. `dev`: null for getting the latest. */
    'repo.resolve': { input: { key: string; repo: string; branch: string; dev: string | null }; output: { message: string } }
    'repo.openEditor': { input: { repo: string }; output: { done: true } }
    /** `into` and `branch` are those shown, so that no other merge is finished or dropped. */
    'repo.finishMerge': { input: { key: string; repo: string; branch: string; into: string }; output: { message: string } }
    'repo.cancelMerge': { input: { key: string; repo: string; branch: string; into: string }; output: { done: true } }
    'repo.openFile': { input: { repo: string; path: string }; output: { done: true } }
    'repo.openTerminal': { input: { repo: string }; output: { done: true } }
    /** Comments in Jira that tag the person. `isFresh`: asks Jira even when it was asked a moment ago. */
    'tags.get': { input: { isFresh: boolean }; output: TagsAnswer }
    'tags.done': { input: { ids: string[] }; output: { done: true } }
    'ticket.get': { input: { key: string }; output: TicketView }
    'record.save': { input: { key: string; record: TicketRecord }; output: { saved: true } }
  }
}
