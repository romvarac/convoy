// Checks what the person typed in Settings. Used by the panel too, so nothing from Node here.
import { ticketKeys, type TicketKeys } from './keys'

export type Config = { root: string; host: string; releaseBranch: string; keys: TicketKeys }

const invalid = (setting: string, hint: string) =>
  new Error(`Set "${setting}" for Convoy in Settings → Plugins: ${hint}`)

const textOf = (value: unknown) => (typeof value === 'string' ? value.trim() : '')

export function parsePrefixes(value: unknown): string[] {
  const prefixes = textOf(value).toUpperCase().split(/[\s,]+/).filter(Boolean)
  if (prefixes.length === 0 || !prefixes.every((prefix) => /^[A-Z][A-Z0-9]*$/.test(prefix))) {
    throw invalid('Ticket prefixes', 'the letters before the number in your ticket keys, such as APP, OPS')
  }
  return prefixes
}

export function parseConfig(settings: Record<string, unknown>, home: string): Config {
  const root = textOf(settings.reposFolder).replace(/^~(?=\/|$)/, home)
  if (!root.startsWith('/')) throw invalid('Repos folder', 'the folder that holds your repos, such as ~/code')
  const host = textOf(settings.gitlabHost)
  // Both reach a command line, where a leading dash would be read as an option.
  if (!/^[a-z0-9][a-z0-9.-]*$/i.test(host)) throw invalid('GitLab host', 'a host name such as gitlab.com')
  const releaseBranch = textOf(settings.releaseBranch)
  if (!/^[\w][\w./-]*$/.test(releaseBranch)) throw invalid('Release branch', 'a branch name such as main')
  return { root, host, releaseBranch, keys: ticketKeys(parsePrefixes(settings.ticketPrefixes)) }
}
