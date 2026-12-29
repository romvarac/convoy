import { assert, test } from 'orca/testing'
import { parseConfig, settingProblems } from './config'

const GOOD = { reposFolder: '~/code', gitlabHost: 'gitlab.example.com', ticketPrefixes: 'app, OPS', releaseBranch: 'main' }

test('reads the settings, with ~ as the home folder', () => {
  const { keys, ...rest } = parseConfig(GOOD, '/Users/me')
  assert.deepEqual(rest, { root: '/Users/me/code', host: 'gitlab.example.com', releaseBranch: 'main' })
  assert.deepEqual(keys.findIn('OPS-1 app-2'), ['OPS-1', 'APP-2'])
})
test('keeps an absolute folder as it is', () => {
  assert.equal(parseConfig({ ...GOOD, reposFolder: '/srv/code' }, '/Users/me').root, '/srv/code')
})
test('says which setting is missing', () => {
  assert.throws(() => parseConfig({ ...GOOD, reposFolder: ' ' }, '/h'), /Repos folder/)
  assert.throws(() => parseConfig({ ...GOOD, ticketPrefixes: '' }, '/h'), /Ticket prefixes/)
})
test('refuses a relative folder', () => {
  assert.throws(() => parseConfig({ ...GOOD, reposFolder: 'code' }, '/h'), /Repos folder/)
})
test('refuses values that glab or git would read as an option', () => {
  assert.throws(() => parseConfig({ ...GOOD, gitlabHost: '--output=x' }, '/h'), /GitLab host/)
  assert.throws(() => parseConfig({ ...GOOD, releaseBranch: '-x' }, '/h'), /Release branch/)
})
test('refuses a prefix that is not letters and digits', () => {
  assert.throws(() => parseConfig({ ...GOOD, ticketPrefixes: 'APP, .*' }, '/h'), /Ticket prefixes/)
})
test('lists every setting that still needs a value', () => {
  const titles = settingProblems({ reposFolder: '', ticketPrefixes: '', gitlabHost: 'gitlab.com', releaseBranch: 'main' }).map((p) => p.title)
  assert.deepEqual(titles, ['Repos folder', 'Ticket prefixes'])
})
test('lists nothing when the settings are complete', () => {
  assert.deepEqual(settingProblems(GOOD), [])
})
