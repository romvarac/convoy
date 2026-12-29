// Checks what the person typed in Settings. Used by the panel too, so nothing from Node here.
import { ticketKeys, type TicketKeys } from './keys'

/** `devBranches`: by repo name, where the dev branch cannot be told from its name. */
export type Config = { root: string; host: string; releaseBranch: string; keys: TicketKeys; ticketUrl: string | null; devBranches: Map<string, string>; editor: string }

/** Named as in Settings, with a hint on what to enter. */
export type SettingProblem = { title: string; hint: string }

const textOf = (value: unknown) => (typeof value === 'string' ? value.trim() : '')
const devBranchesIn = (value: unknown) =>
  textOf(value).split(',').filter((entry) => entry.trim()).map((entry) => entry.split(':').map((part) => part.trim()))
const BRANCH = /^[\w][\w./-]*$/
const prefixesIn = (value: unknown) => textOf(value).toUpperCase().split(/[\s,]+/).filter(Boolean)

const SETTINGS: Record<string, SettingProblem & { isValid(value: unknown, settings: Record<string, unknown>): boolean }> = {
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
  // These three reach a command line, where a leading dash would be read as an option.
  gitlabHost: {
    title: 'GitLab host',
    hint: 'a host name such as gitlab.com',
    isValid: (value) => /^[a-z0-9][a-z0-9.-]*$/i.test(textOf(value))
  },
  releaseBranch: {
    title: 'Release branch',
    hint: 'a branch name such as main',
    isValid: (value) => BRANCH.test(textOf(value))
  },
  devBranches: {
    title: 'Dev branch per repo',
    hint: 'empty, or repos with their dev branch, such as web-app: develop, api: feature/deploy-test. Not the release branch',
    isValid: (value, { releaseBranch }) => devBranchesIn(value).every(([repo, branch, ...more]) =>
      /^[\w.-]+$/.test(repo) && BRANCH.test(branch ?? '') && more.length === 0 && branch !== textOf(releaseBranch))
  },
  editorCommand: {
    title: 'Editor command',
    hint: 'empty for code, or one program without options, such as cursor',
    isValid: (value) => /^$|^\w[\w.-]*$|^\/[\w./ -]+$/.test(textOf(value))
  },
  ticketUrl: {
    title: 'Ticket page address',
    hint: 'empty, or an address that starts with https:// and ends where the ticket key goes',
    isValid: (value) => textOf(value) === '' || /^https:\/\/[^\s/]+\/\S*$/.test(textOf(value))
  }
}

export function settingProblems(settings: Record<string, unknown>): SettingProblem[] {
  return Object.entries(SETTINGS)
    .filter(([key, { isValid }]) => !isValid(settings[key], settings))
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
    ticketUrl: textOf(settings.ticketUrl) || null,
    devBranches: new Map(devBranchesIn(settings.devBranches).map(([repo, branch]) => [repo, branch])),
    editor: textOf(settings.editorCommand) || 'code'
  }
}
