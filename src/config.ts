// Checks what the person typed in Settings. Used by the panel too, so nothing from Node here.
import { ticketKeys, type TicketKeys } from './keys'

export type Config = { root: string; host: string; releaseBranch: string; keys: TicketKeys; ticketUrl: string | null }

/** Named as in Settings, with a hint on what to enter. */
export type SettingProblem = { title: string; hint: string }

const textOf = (value: unknown) => (typeof value === 'string' ? value.trim() : '')
const prefixesIn = (value: unknown) => textOf(value).toUpperCase().split(/[\s,]+/).filter(Boolean)

const SETTINGS: Record<string, SettingProblem & { isValid(value: unknown): boolean }> = {
  reposFolder: {
    title: 'Repos folder',
    hint: 'the folder that holds your repos, such as ~/code',
    isValid: (value) => /^(\/|~(\/|$))/.test(textOf(value))
  },
  ticketPrefixes: {
    title: 'Ticket prefixes',
    hint: 'the letters before the number in your ticket keys, such as APP, OPS',
    isValid: (value) => prefixesIn(value).length > 0 && prefixesIn(value).every((prefix) => /^[A-Z][A-Z0-9]*$/.test(prefix))
  },
  // These two reach a command line, where a leading dash would be read as an option.
  gitlabHost: {
    title: 'GitLab host',
    hint: 'a host name such as gitlab.com',
    isValid: (value) => /^[a-z0-9][a-z0-9.-]*$/i.test(textOf(value))
  },
  releaseBranch: {
    title: 'Release branch',
    hint: 'a branch name such as main',
    isValid: (value) => /^[\w][\w./-]*$/.test(textOf(value))
  },
  ticketUrl: {
    title: 'Ticket page address',
    hint: 'empty, or an address that starts with https:// and ends where the ticket key goes',
    isValid: (value) => textOf(value) === '' || /^https:\/\/[^\s/]+\/\S*$/.test(textOf(value))
  }
}

export function settingProblems(settings: Record<string, unknown>): SettingProblem[] {
  return Object.entries(SETTINGS)
    .filter(([key, { isValid }]) => !isValid(settings[key]))
    .map(([, { title, hint }]) => ({ title, hint }))
}

export function parseConfig(settings: Record<string, unknown>, home: string): Config {
  const [problem] = settingProblems(settings)
  if (problem) throw new Error(`Set "${problem.title}" for Convoy in Settings → Plugins: ${problem.hint}`)
  return {
    root: textOf(settings.reposFolder).replace(/^~(?=\/|$)/, home),
    host: textOf(settings.gitlabHost),
    releaseBranch: textOf(settings.releaseBranch),
    keys: ticketKeys(prefixesIn(settings.ticketPrefixes)),
    ticketUrl: textOf(settings.ticketUrl) || null
  }
}
