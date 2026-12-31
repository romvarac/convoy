// Reads tickets from Jira Cloud through the person's own `acli` sign-in. Only searches.
import { run } from './exec'
import type { TicketStatus } from './protocol'

/** Finds the tickets with these keys. */
export type SearchJira = (keys: string[]) => Promise<unknown>

const searchAll = async (jql: string): Promise<unknown> =>
  JSON.parse(await run('acli', ['jira', 'workitem', 'search', '--jql', jql, '--fields', 'key,summary,status', '--json', '--paginate']))

/** Keys hold only letters, digits and a dash, so they are safe in a query. */
export const acliSearch: SearchJira = (keys) => searchAll(`key in (${keys.join(', ')})`)
/** Tickets of the person that are not finished. */
export const acliAssigned = () => searchAll('assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC')

export const isJiraAddress = (url: string | null) => url !== null && /^https:\/\/[a-z0-9-]+\.atlassian\.net\/browse\/$/i.test(url)

// Teams name their own statuses; Jira sorts each into one of these.
const STAGES = new Map<unknown, TicketStatus['stage']>([['new', 'new'], ['indeterminate', 'started'], ['done', 'done']])

export type JiraTicket = { title: string; status: TicketStatus }

type Answer = { key?: unknown; fields?: { summary?: unknown; status?: { name?: unknown; statusCategory?: { key?: unknown } } } } | null

function parseTicket(value: Answer): [string, JiraTicket] {
  const title = value?.fields?.summary
  const name = value?.fields?.status?.name
  const stage = STAGES.get(value?.fields?.status?.statusCategory?.key)
  if (typeof value?.key !== 'string' || typeof title !== 'string' || typeof name !== 'string' || !stage) {
    throw new Error('unexpected answer from Jira')
  }
  return [value.key, { title, status: { name, stage } }]
}

export async function readJiraTickets(search: SearchJira, keys: string[]): Promise<Map<string, JiraTicket>> {
  return keys.length === 0 ? new Map() : parseTickets(await search(keys))
}

export function parseTickets(answer: unknown): Map<string, JiraTicket> {
  if (!Array.isArray(answer)) throw new Error('unexpected answer from Jira')
  return new Map(answer.map(parseTicket))
}

/** The person's own view of Jira, for finding comments that tag them. */
export type JiraTags = {
  /** With a comment that tags the person and a change in the last `days`. */
  findTickets(days: number): Promise<{ key: string; title: string }[]>
  /** The id of the person's account. */
  whoAmI(): Promise<string>
  readComments(key: string): Promise<unknown>
}

const TICKETS_MAX = 50
const KEY = /^[A-Z][A-Z0-9_]*-\d+$/
const search = async (jql: string, fields: string, limit: number): Promise<unknown[]> => {
  const answer = JSON.parse(await run('acli', ['jira', 'workitem', 'search', '--jql', jql, '--fields', fields, '--limit', String(limit), '--json']))
  if (!Array.isArray(answer)) throw new Error('unexpected answer from Jira')
  return answer
}

let myId: string | null = null
/** acli does not say who is signed in, but any ticket of theirs does. */
async function findMyId(): Promise<string> {
  for (const field of ['assignee', 'reporter']) {
    const [ticket] = await search(`${field} = currentUser() ORDER BY updated DESC`, `key,${field}`, 1) as { fields?: Record<string, { accountId?: unknown }> }[]
    const id = ticket?.fields?.[field]?.accountId
    if (typeof id === 'string') return id
  }
  throw new Error('cannot tell which Jira account is yours, as no ticket is assigned to or reported by you')
}

export const acliTags: JiraTags = {
  findTickets: async (days) => {
    const answer = await search(`comment ~ currentUser() AND updated >= -${days}d ORDER BY updated DESC`, 'key,summary', TICKETS_MAX) as { key?: unknown; fields?: { summary?: unknown } }[]
    return answer.map((ticket) => {
      if (typeof ticket?.key !== 'string' || !KEY.test(ticket.key) || typeof ticket.fields?.summary !== 'string') throw new Error('unexpected answer from Jira')
      return { key: ticket.key, title: ticket.fields.summary }
    })
  },
  whoAmI: async () => (myId ??= await findMyId()),
  // `comment list` leaves out who is tagged, and when.
  readComments: async (key) => JSON.parse(await run('acli', ['jira', 'workitem', 'view', key, '--fields', 'comment', '--json']))
}

export type JiraComment = { id: string; at: number; author: string; authorId: string; tagged: string[]; text: string }

const TEXT_MAX = 160
type Node = { type?: unknown; text?: unknown; attrs?: { id?: unknown; text?: unknown }; content?: unknown }

/** Jira's document format, flattened to its nodes. */
const nodesOf = (node: Node): Node[] => [node, ...(Array.isArray(node?.content) ? node.content.flatMap(nodesOf) : [])]

function textOf(nodes: Node[]): string {
  const words = nodes.map(({ type, text, attrs }) => type === 'text' ? text : type === 'mention' ? attrs?.text : ['paragraph', 'hardBreak', 'listItem'].includes(String(type)) ? ' ' : '')
  const text = words.join('').replace(/\s+/g, ' ').trim()
  return text.length > TEXT_MAX ? `${text.slice(0, TEXT_MAX - 1).trimEnd()}…` : text
}

export function parseComments(answer: unknown): JiraComment[] {
  const list = (answer as { fields?: { comment?: { comments?: unknown; total?: unknown } } } | null)?.fields?.comment
  if (!list || !Array.isArray(list.comments)) throw new Error('unexpected answer from Jira')
  if (typeof list.total === 'number' && list.total > list.comments.length) throw new Error('has more comments than Jira gave')
  return list.comments.map((comment) => {
    const { id, created, author, body } = comment ?? {}
    const at = Date.parse(created)
    // A comment by an account that was removed has no author.
    if (typeof id !== 'string' || !/^\d+$/.test(id) || Number.isNaN(at)) throw new Error('unexpected answer from Jira')
    const nodes = nodesOf(body ?? {})
    const tagged = nodes.flatMap(({ type, attrs }) => (type === 'mention' && typeof attrs?.id === 'string' ? [attrs.id] : []))
    return { id, at, author: String(author?.displayName ?? 'Someone'), authorId: String(author?.accountId ?? ''), tagged, text: textOf(nodes) }
  })
}
