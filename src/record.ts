/// <reference types="node" />
// Notes, decisions and merge order, one JSON file per ticket. Plain files rather than plugin
// storage, because Orca deletes a plugin's storage when it is uninstalled.
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { TicketRecord } from './protocol'

const isText = (value: unknown) => typeof value === 'string'
const isTextList = (value: unknown) => Array.isArray(value) && value.every(isText)
const isDecision = (value: unknown) => {
  const item = value as Record<string, unknown> | null
  return typeof item === 'object' && item !== null && [item.date, item.question, item.answer].every(isText)
}
const FIELDS: Record<keyof TicketRecord, (value: unknown) => boolean> = {
  mergeOrder: isTextList,
  ignoreRepos: isTextList,
  notes: isTextList,
  decisions: (value) => Array.isArray(value) && value.every(isDecision)
}

const emptyRecord = (): TicketRecord => ({ mergeOrder: [], ignoreRepos: [], notes: [], decisions: [] })

function parseRecord(value: unknown): TicketRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('not a JSON object')
  const given = value as Record<string, unknown>
  const record: Record<string, unknown> = emptyRecord()
  for (const [field, isValid] of Object.entries(FIELDS)) {
    if (given[field] === undefined) continue
    if (!isValid(given[field])) throw new Error(`"${field}" has the wrong shape`)
    record[field] = given[field]
  }
  return record as TicketRecord
}

export async function loadRecord(folder: string, key: string): Promise<{ record: TicketRecord; problem: string | null }> {
  const file = join(folder, `${key}.json`)
  try {
    return { record: parseRecord(JSON.parse(await readFile(file, 'utf8'))), problem: null }
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return { record: emptyRecord(), problem: null }
    return { record: emptyRecord(), problem: `${file}: ${(error as Error).message}` }
  }
}

export async function saveRecord(folder: string, key: string, record: TicketRecord): Promise<void> {
  const checked = parseRecord(record)
  const { problem } = await loadRecord(folder, key)
  if (problem) throw new Error(`Not saved, to keep the file as it is. ${problem}`)
  await mkdir(folder, { recursive: true })
  const file = join(folder, `${key}.json`)
  // Written beside it and renamed, so a crash cannot leave half a file.
  await writeFile(`${file}.tmp`, `${JSON.stringify(checked, null, 2)}\n`)
  await rename(`${file}.tmp`, file)
}
