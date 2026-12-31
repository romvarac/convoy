// Reads merge requests through the person's own `glab` sign-in. Only GET requests.
import { run } from './exec'
import type { TicketKeys } from './keys'
import { RELEASE_CI_BROKEN } from './describe'
import type { Pipeline, ReleaseCi } from './protocol'
import type { Mr } from './rules'

const PAGE_SIZE = 100
const CONFLICT_NOT_CHECKED = new Set(['unchecked', 'checking', 'preparing'])

/** Reads one GitLab API path. */
export type Get = (path: string) => Promise<unknown>

/** glab's words when no answer came at all, such as a connection that timed out. */
const isUnreached = (error: unknown) => error instanceof Error && error.message.startsWith('Get "')

/** Asks once more when GitLab was not reached: a VPN can drop some of many connections. */
export const retryUnreached = (get: Get): Get => async (path) => {
  try {
    return await get(path).catch((error) => {
      if (isUnreached(error)) return get(path)
      throw error
    })
  } catch (error) {
    throw isUnreached(error) ? new Error('could not reach GitLab', { cause: error }) : error
  }
}

export const glabGet = (host: string): Get =>
  retryUnreached(async (path) => JSON.parse(await run('glab', ['api', '--hostname', host, path])))

export type MrOptions = {
  get: Get
  keys: TicketKeys
  host: string
  /** Merges into any other branch do not release anything, so those are left out. */
  releaseBranch: string
}

/** `mergeSha`: the commit that a merge left on the release branch. */
type ListedMr = Omit<Mr, 'ci' | 'conflict' | 'committedAt' | 'review' | 'releaseCi'> & { mergeSha: string }
type Json = Record<string, unknown>

const unexpected = () => new Error('unexpected answer from GitLab')
const reason = (error: unknown) => (error instanceof Error ? error.message : String(error))

function asObject(value: unknown): Json {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw unexpected()
  return value as Json
}

function asText(value: unknown): string {
  if (typeof value !== 'string') throw unexpected()
  return value
}

/** Null for merge requests that are left out: closed, or merged somewhere other than the release branch. */
function parseListed(value: unknown, { host, releaseBranch }: MrOptions): ListedMr | null {
  const mr = asObject(value)
  const state = asText(mr.state)
  if (state === 'closed') return null
  const targetBranch = asText(mr.target_branch)
  if (state === 'merged' && targetBranch !== releaseBranch) return null
  const url = asText(mr.web_url)
  if (typeof mr.iid !== 'number' || !url.startsWith(`https://${host}/`)) throw unexpected()
  return {
    project: asText(asObject(mr.references).full).replace(/!\d+$/, ''),
    iid: mr.iid,
    url,
    title: asText(mr.title),
    state: state === 'merged' ? 'merged' : 'open',
    draft: mr.draft === true,
    sourceBranch: asText(mr.source_branch),
    targetBranch,
    sha: asText(mr.sha),
    createdAt: Date.parse(asText(mr.created_at)),
    mergedAt: typeof mr.merged_at === 'string' ? Date.parse(mr.merged_at) : null,
    // A project may also squash, or move the release branch to the commit itself.
    mergeSha: asText(mr.merge_commit_sha ?? mr.squash_commit_sha ?? mr.sha)
  }
}

async function list(options: MrOptions, path: string): Promise<{ mrs: ListedMr[]; isFull: boolean }> {
  const answer = asList(await options.get(path))
  return { mrs: answer.flatMap((item) => parseListed(item, options) ?? []), isFull: answer.length === PAGE_SIZE }
}

function asList(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw unexpected()
  return value
}

/** Null when it cannot be read: worth a question mark, not hiding the merge request's stage. */
async function readReview(get: Get, path: string, detail: Json): Promise<Mr['review']> {
  try {
    const [approvals, discussions] = await Promise.all([
      get(`${path}/approvals`).then(asObject),
      detail.user_notes_count === 0 ? [] : get(`${path}/discussions?per_page=${PAGE_SIZE}`).then(asList)
    ])
    // The newest comments are on the last page, so a full first page says too little.
    if (discussions.length === PAGE_SIZE) return null
    const isOpen = (thread: unknown) =>
      asList(asObject(thread).notes).map(asObject).some((note) => note.resolvable === true && note.resolved !== true)
    return {
      openComments: discussions.filter(isOpen).length,
      hasReviewer: asList(detail.reviewers).length > 0,
      approved: asList(approvals.approved_by).length > 0 && !(Number(approvals.approvals_left) > 0)
    }
  } catch {
    return null
  }
}

const NOT_PASSED = new Set(['failed', 'canceled', 'skipped', 'none'])

/** A newer pipeline of the release branch has the merge too, so one that passed or runs makes up for a failed one. */
async function readReleaseCi({ get, host, releaseBranch }: MrOptions, { project, mergeSha }: ListedMr): Promise<ReleaseCi> {
  const read = async (ref: string) => {
    const { last_pipeline: pipeline } = asObject(await get(`projects/${encodeURIComponent(project)}/repository/commits/${encodeURIComponent(ref)}`))
    if (pipeline === null) return { branch: releaseBranch, status: 'none', url: null }
    const { status, web_url: url } = asObject(pipeline)
    return { branch: releaseBranch, status: asText(status), url: typeof url === 'string' && url.startsWith(`https://${host}/`) ? url : null }
  }
  try {
    const own = await read(mergeSha)
    if (!(own.status in RELEASE_CI_BROKEN)) return own
    const newest = await read(releaseBranch).catch(() => own)
    return NOT_PASSED.has(newest.status) ? own : newest
  } catch {
    // Worth a question mark, not hiding that it is merged.
    return { branch: releaseBranch, status: 'unknown', url: null }
  }
}

async function readDetails(options: MrOptions, listed: ListedMr, { isLocal, isNewestMerge }: { isLocal: boolean; isNewestMerge: boolean }): Promise<Mr> {
  const { get } = options
  const { mergeSha, ...mr } = listed
  if (mr.state === 'merged') {
    return { ...mr, ci: 'none', conflict: 'no', committedAt: null, review: null, releaseCi: isNewestMerge ? await readReleaseCi(options, listed) : null }
  }
  const project = `projects/${encodeURIComponent(mr.project)}`
  const path = `${project}/merge_requests/${mr.iid}`
  const [answer, commit] = await Promise.all([
    get(path),
    isLocal ? null : get(`${project}/repository/commits/${mr.sha}`)
  ])
  const detail = asObject(answer)
  const mergeStatus = asText(detail.detailed_merge_status)
  const hasConflict = mergeStatus === 'conflict' || detail.has_conflicts === true
  return {
    ...mr,
    sha: asText(detail.sha),
    ci: detail.head_pipeline === null ? 'none' : asText(asObject(detail.head_pipeline).status),
    conflict: hasConflict ? 'yes' : CONFLICT_NOT_CHECKED.has(mergeStatus) ? 'unknown' : 'no',
    committedAt: commit === null ? null : Date.parse(asText(asObject(commit).committed_date)),
    review: await readReview(get, path, detail),
    releaseCi: null
  }
}

/** The pipeline of the newest commit on `branch`, so never of an older one while a new pipeline is being made. */
export async function readDev(get: Get, host: string, project: string, branch: string): Promise<Pipeline> {
  const path = `projects/${encodeURIComponent(project)}`
  const name = encodeURIComponent(branch)
  const [status, mrUrl] = await Promise.all([
    get(`${path}/repository/commits/${name}`).then((answer) => {
      const { last_pipeline: pipeline } = asObject(answer)
      return pipeline === null ? 'none' : asText(asObject(pipeline).status)
    }).catch(() => 'unknown'),
    get(`${path}/merge_requests?state=opened&source_branch=${name}&per_page=1`).then((answer) => {
      const [mr] = asList(answer)
      const url = mr === undefined ? null : asText(asObject(mr).web_url)
      return url?.startsWith(`https://${host}/`) ? url : null
    }).catch(() => null)
  ])
  return { status, mrUrl }
}

export type MrResult = { mrs: Mr[]; searchFailure: string | null; projectFailures: Record<string, string> }

export async function readMrs(
  key: string,
  localBranches: { project: string; branch: string }[],
  options: MrOptions
): Promise<MrResult> {
  let searchFailure: string | null = null
  const projectFailures: Record<string, string> = {}
  const found = new Map<string, ListedMr>()
  const add = (mrs: ListedMr[]) => mrs.forEach((mr) => found.set(`${mr.project}!${mr.iid}`, mr))

  await Promise.all([
    list(options, `merge_requests?scope=all&search=${key}&in=title&per_page=${PAGE_SIZE}`).then(
      ({ mrs, isFull }) => {
        // GitLab matches part of a word, so APP-10 also returns APP-102.
        add(mrs.filter((mr) => options.keys.isIn(mr.title, key)))
        if (isFull) searchFailure = `more than ${PAGE_SIZE} MRs match; some are missing`
      },
      (error) => { searchFailure = reason(error) }
    ),
    ...localBranches.map(({ project, branch }) =>
      list(options, `projects/${encodeURIComponent(project)}/merge_requests?source_branch=${encodeURIComponent(branch)}&per_page=${PAGE_SIZE}`)
        .then(({ mrs }) => add(mrs), (error) => { projectFailures[project] = reason(error) })
    )
  ])

  const isNewestMerge = (mr: ListedMr) =>
    ![...found.values()].some((other) => other.project === mr.project && (other.mergedAt ?? 0) > (mr.mergedAt ?? 0))
  const mrs = await Promise.all(
    [...found.values()].map((listed) => {
      const { mergeSha, ...mr } = listed
      const isLocal = localBranches.some(({ project, branch }) => project === mr.project && branch === mr.sourceBranch)
      return readDetails(options, listed, { isLocal, isNewestMerge: isNewestMerge(listed) }).catch((error): Mr => {
        projectFailures[mr.project] = reason(error)
        return { ...mr, ci: 'unknown', conflict: 'unknown', committedAt: null, review: null, releaseCi: null }
      })
    })
  )
  return { mrs, searchFailure, projectFailures }
}
