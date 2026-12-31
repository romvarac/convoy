/// <reference types="node" />
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { parseConfig } from './config'
import { glabGet } from './gitlab'
import { acliAssigned, acliSearch, acliTags } from './jira'
import { register } from './service'

export default function activate(orca: OrcaWorkerApi): void {
  register(orca, {
    loadConfig: async () => parseConfig(await orca.settings.get(), homedir()),
    records: join(homedir(), '.local', 'share', 'convoy'),
    getFrom: glabGet,
    searchJira: acliSearch,
    assignedInJira: acliAssigned,
    jiraTags: acliTags,
    now: Date.now
  })
}
