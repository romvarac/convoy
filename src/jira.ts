// Reads tickets from Jira Cloud through the person's own `acli` sign-in. Only searches.
import { run } from './exec'
import type { TicketStatus } from './protocol'

/** Finds the tickets with these keys. */
export type SearchJira = (keys: string[]) => Promise<unknown>

/** Keys hold only letters, digits and a dash, so they are safe in a query. */
export const acliSearch: SearchJira = async (keys) =>
  JSON.parse(await run('acli', ['jira', 'workitem', 'search', '--jql', `key in (${keys.join(', ')})`, '--fields', 'key,summary,status', '--json', '--paginate']))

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
  if (keys.length === 0) return new Map()
  const answer = await search(keys)
  if (!Array.isArray(answer)) throw new Error('unexpected answer from Jira')
  return new Map(answer.map(parseTicket))
}
