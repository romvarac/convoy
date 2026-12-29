// What branch names say: ticket keys, such as APP-179, which are in merge request titles too, and dev branches.

/** How dev branches end, the likelier first: `shop-dev`, `shopdev` or `deploy-test`, but not `latest`. */
export const DEV_ENDINGS = ['dev', '-test']
export const devEnding = (name: string) => DEV_ENDINGS.findIndex((ending) => name.endsWith(ending))
export const isDevName = (name: string) => devEnding(name) !== -1

export type TicketKeys = {
  findIn(text: string): string[]
  /** Exact: APP-10 is not in a text that only has APP-102. */
  isIn(text: string, key: string): boolean
  /** The key when `text` is one key and nothing else, so it is safe in a file name or a query. */
  parse(text: string): string | null
  /** The words after the key in a branch name; empty when there are none. */
  nameIn(text: string): string
}

/** `prefixes` limits what counts as a key: any capitals and a number would also match UTF-8. */
export function ticketKeys(prefixes: string[]): TicketKeys {
  const pattern = new RegExp(`(?<![A-Z0-9])(?:${prefixes.join('|')})-\\d+`, 'gi')
  const findIn = (text: string) => {
    if (prefixes.length === 0) return []
    return [...new Set((text.match(pattern) ?? []).map((key) => key.toUpperCase()))]
  }
  return {
    findIn,
    nameIn: (text) => text.split(pattern).at(-1)?.replace(/[-_/]+/g, ' ').trim() ?? '',
    isIn: (text, key) => findIn(text).includes(key),
    parse: (text) => {
      const trimmed = text.trim().toUpperCase()
      return findIn(trimmed)[0] === trimmed ? trimmed : null
    }
  }
}
