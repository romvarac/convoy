// Reads merge requests through the person's own `glab` sign-in. Only GET requests.
import { run } from './exec'
import type { TicketKeys } from './keys'
import type { Mr } from './rules'

const PAGE_SIZE = 100
const CONFLICT_NOT_CHECKED = new Set(['unchecked', 'checking', 'preparing'])

/** Reads one GitLab API path. */
export type Get = (path: string) => Promise<unknown>

export const glabGet = (host: string): Get => async (path) => JSON.parse(await run('glab', ['api', '--hostname', host, path]))

export type MrOptions = {
  get: Get
  keys: TicketKeys
  host: string
  /** Merges into any other branch do not release anything, so they do not count. */
  releaseBranch: string
}

type ListedMr = Omit<Mr, 'ci' | 'conflict' | 'committedAt'>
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

/** Null for merge requests that do not count: closed, or merged somewhere other than the release branch. */
function parseListed(value: unknown, { host, releaseBranch }: MrOptions): ListedMr | null {
  const mr = asObject(value)
  const state = asText(mr.state)
  if (state === 'closed') return null
  if (state === 'merged' && asText(mr.target_branch) !== releaseBranch) return null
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
    sha: asText(mr.sha)
  }
}

async function list(options: MrOptions, path: string): Promise<{ mrs: ListedMr[]; isFull: boolean }> {
  const answer = await options.get(path)
  if (!Array.isArray(answer)) throw unexpected()
  return { mrs: answer.flatMap((item) => parseListed(item, options) ?? []), isFull: answer.length === PAGE_SIZE }
}

async function readDetails(get: Get, mr: ListedMr, isLocal: boolean): Promise<Mr> {
  if (mr.state === 'merged') return { ...mr, ci: 'none', conflict: 'no', committedAt: null }
  const project = `projects/${encodeURIComponent(mr.project)}`
  const [answer, commit] = await Promise.all([
    get(`${project}/merge_requests/${mr.iid}`),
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
    committedAt: commit === null ? null : Date.parse(asText(asObject(commit).committed_date))
  }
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

  const mrs = await Promise.all(
    [...found.values()].map((mr) => {
      const isLocal = localBranches.some(({ project, branch }) => project === mr.project && branch === mr.sourceBranch)
      return readDetails(options.get, mr, isLocal).catch((error): Mr => {
        projectFailures[mr.project] = reason(error)
        return { ...mr, ci: 'unknown', conflict: 'unknown', committedAt: null }
      })
    })
  )
  return { mrs, searchFailure, projectFailures }
}
