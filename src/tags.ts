/// <reference types="node" />
// Comments in Jira that tag the person. Read by polling, as Jira cannot call a program on this computer.
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import type { Config } from './config'
import { ToolError } from './exec'
import { isJiraAddress, parseComments, type JiraComment, type JiraTags } from './jira'
import type { TagsAnswer, TagView } from './protocol'

export type TagDeps = { loadConfig: () => Promise<Config>; records: string; jiraTags: JiraTags; now: () => number }

const CHECK_EVERY_MS = 5 * 60_000
const DAY_MS = 24 * 60 * 60 * 1000
export const TAG_DAYS = 14
const READS_AT_ONCE = 4
/** More new ones than this are told in one notification. */
const TOLD_ONE_BY_ONE = 3

/** Ids of comments only: what they say stays in Jira. */
type State = { checkedAt: number; told: string[]; done: string[] }
type Tag = JiraComment & { key: string; title: string }
type Found = { tags: Tag[]; problems: string[] }

const isIds = (value: unknown): value is string[] => Array.isArray(value) && value.every((id) => typeof id === 'string')

/** Null before the first check. */
async function loadState(file: string): Promise<State | null> {
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return null
    throw error
  }
  const { checkedAt, told, done } = JSON.parse(text)
  if (typeof checkedAt !== 'number' || !isIds(told) || !isIds(done)) throw new Error(`${file} has the wrong shape`)
  return { checkedAt, told, done }
}

async function saveState(folder: string, file: string, state: State): Promise<void> {
  await mkdir(folder, { recursive: true })
  await writeFile(`${file}.tmp`, `${JSON.stringify(state)}\n`)
  await rename(`${file}.tmp`, file)
}

/** Tags by others that the person has not answered in the same ticket since. */
function unanswered(comments: JiraComment[], me: string, since: number): JiraComment[] {
  const answeredAt = Math.max(0, ...comments.filter(({ authorId }) => authorId === me).map(({ at }) => at))
  return comments.filter(({ authorId, tagged, at }) => authorId !== me && tagged.includes(me) && at > answeredAt && at >= since)
}

async function readTags(jira: JiraTags, now: number): Promise<Found> {
  const tickets = await jira.findTickets(TAG_DAYS)
  if (tickets.length === 0) return { tags: [], problems: [] }
  const me = await jira.whoAmI()
  const waiting = [...tickets]
  const found: Found = { tags: [], problems: [] }
  const work = async () => {
    for (let ticket = waiting.shift(); ticket; ticket = waiting.shift()) {
      const { key, title } = ticket
      try {
        const comments = parseComments(await jira.readComments(key))
        found.tags.push(...unanswered(comments, me, now - TAG_DAYS * DAY_MS).map((comment) => ({ ...comment, key, title })))
      } catch (error) {
        found.problems.push(`${key}: ${(error as Error).message}`)
      }
    }
  }
  await Promise.all(Array.from({ length: READS_AT_ONCE }, work))
  return { tags: found.tags.sort((a, b) => b.at - a.at), problems: found.problems.sort() }
}

/** One entry per ticket, with its newest tag. */
function groupTags(tags: Tag[], ticketUrl: string): TagView[] {
  const byKey = new Map<string, Tag[]>()
  for (const tag of tags) byKey.set(tag.key, [...(byKey.get(tag.key) ?? []), tag])
  return [...byKey.values()].map((all) => {
    const [{ key, title, author, at, text, id }] = all
    return { key, title, author, at, text, url: `${ticketUrl}${key}?focusedCommentId=${id}`, ids: all.map((tag) => tag.id) }
  })
}

const NONE: TagsAnswer = { tags: [], problems: [] }

export function watchTags(orca: OrcaWorkerApi, { loadConfig, records, jiraTags, now }: TagDeps) {
  // No ticket's file has this name, as a key ends in a number.
  const file = join(records, 'jira-tags.json')
  let last: { at: number; found: Found } | null = null
  let triedAt = 0
  let running: Promise<Found> | null = null
  let saving: Promise<unknown> = Promise.resolve()

  /** One after the other, so that none is written over by an older one. */
  const update = (change: (state: State | null) => State): Promise<State | null> => {
    const mine = saving.then(async () => {
      const before = await loadState(file)
      await saveState(records, file, change(before))
      return before
    })
    saving = mine.catch(() => {})
    return mine
  }

  const notify = async (title: string, body?: string) => {
    try {
      await orca.host.call('notifications.show', { title, body })
    } catch (error) {
      orca.log(`no notification: ${(error as Error).message}`)
    }
  }

  async function tell(tags: Tag[]): Promise<void> {
    if (tags.length > TOLD_ONE_BY_ONE) return notify(`${tags.length} new tags for you in Jira`, [...new Set(tags.map(({ key }) => key))].join(', '))
    for (const { author, key, text } of tags) await notify(`${author} tagged you in ${key}`, text)
  }

  async function check(): Promise<Found> {
    triedAt = now()
    const found = await readTags(jiraTags, now())
    const ids = found.tags.map(({ id }) => id)
    // Ids of comments that are no longer read are dropped, unless some ticket could not be read.
    const keep = (old: string[]) => (found.problems.length > 0 ? old : old.filter((id) => ids.includes(id)))
    const before = await update((state) => ({
      checkedAt: now(), told: [...new Set([...keep(state?.told ?? []), ...ids])], done: keep(state?.done ?? [])
    }))
    last = { at: now(), found }
    // What was there before the first check is not news, nor is an old one in a ticket that could not be read before.
    if (before) await tell(found.tags.filter(({ id, at }) => !before.told.includes(id) && !before.done.includes(id) && now() - at < DAY_MS))
    return found
  }

  const checkOnce = () => (running ??= check().finally(() => { running = null }))

  return {
    /** `isFresh`: asks Jira even when it was asked a moment ago. */
    async get(isFresh: boolean): Promise<TagsAnswer> {
      const { ticketUrl } = await loadConfig()
      if (ticketUrl === null || !isJiraAddress(ticketUrl)) return NONE
      try {
        const found = !isFresh && last && now() - last.at < CHECK_EVERY_MS ? last.found : await checkOnce()
        const done = (await loadState(file))?.done ?? []
        return { tags: groupTags(found.tags.filter(({ id }) => !done.includes(id)), ticketUrl), problems: found.problems }
      } catch (error) {
        // Without acli there is nothing to read them with, and that is fine.
        if (error instanceof ToolError && error.code === 'ENOENT') return NONE
        return { tags: [], problems: [(error as Error).message] }
      }
    },
    async markDone(ids: string[]): Promise<void> {
      if (!isIds(ids)) throw new Error('no comment ids')
      await update((state) => ({ checkedAt: state?.checkedAt ?? 0, told: state?.told ?? [], done: [...new Set([...(state?.done ?? []), ...ids])] }))
    },
    /** Orca stops the worker when it is idle and starts it for an event, so this also works while no panel asks. */
    async onEvent(): Promise<void> {
      if (now() - triedAt < CHECK_EVERY_MS) return
      triedAt = now()
      try {
        const { ticketUrl } = await loadConfig()
        if (!isJiraAddress(ticketUrl)) return
        if (now() - ((await loadState(file))?.checkedAt ?? 0) < CHECK_EVERY_MS) return
        await checkOnce()
      } catch (error) {
        orca.log(`tags not read: ${(error as Error).message}`)
      }
    }
  }
}
