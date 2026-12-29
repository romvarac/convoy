/// <reference types="node" />
import { execFile } from 'node:child_process'

const TIMEOUT_MS = 20_000
const MAX_OUTPUT_BYTES = 32 * 1024 * 1024
// Orca started from the Dock does not have Homebrew on its PATH.
const TOOL_FOLDERS = '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin'
const REASON_MAX_LENGTH = 200

/** What a tool that failed had printed: some answer through their exit code. */
export class ToolError extends Error {
  constructor(reason: string, readonly code: unknown, readonly stdout: string, cause: Error) {
    super(reason, { cause })
  }
}

/** Runs a tool without a shell. Rejects with a one-line reason fit for the panel. */
export function run(tool: 'git' | 'glab', args: string[], cwd?: string, timeoutMs = TIMEOUT_MS): Promise<string> {
  const env = {
    ...process.env,
    PATH: `${process.env.PATH ?? ''}:${TOOL_FOLDERS}`,
    // Keeps `git status` from writing the index, so reading a repo changes nothing in it.
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
    // Otherwise a partial clone may fetch, through whatever command its settings name.
    GIT_NO_LAZY_FETCH: '1',
    // An `ext::` address is a command.
    GIT_ALLOW_PROTOCOL: 'https:http:ssh:git:file',
    NO_COLOR: '1'
  }
  // A repo's own settings can name programs for git to run; reading a repo must not start them.
  const safeArgs = tool === 'git' ? ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', ...args] : args
  return new Promise((resolve, reject) => {
    execFile(tool, safeArgs, { cwd, env, timeout: timeoutMs, maxBuffer: MAX_OUTPUT_BYTES }, (error, stdout, stderr) => {
      if (!error) return resolve(stdout)
      reject(new ToolError(reasonOf(tool, error, stderr, timeoutMs), error.code, stdout, error))
    })
  })
}

function reasonOf(tool: string, error: Error & { code?: unknown; killed?: boolean }, stderr: string, timeoutMs: number): string {
  if (error.code === 'ENOENT') return `${tool} was not found`
  if (error.killed) return `${tool} took longer than ${timeoutMs / 1000} s`
  // A refused push starts with the address, and GitLab puts its reason between empty lines and rulers.
  const lines = stderr.split('\n').map((line) => line.replace(/^remote:/, '').trim())
    .filter((line) => line && line !== 'ERROR' && !/^(=+$|To )/.test(line))
  return (lines[0] ?? error.message).slice(0, REASON_MAX_LENGTH)
}
