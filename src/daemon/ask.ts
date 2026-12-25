// Asks Claude Code about itself the way its SDK does: started with no prompt, sent one request, and
// stopped once it answers. Nothing is sent to a model, so it uses none of the limit.

import { homedir } from 'node:os'
import { cleanEnv } from '../shared/config'

/** How long Claude Code gets to answer. */
const TIMEOUT_MS = 15_000

/** Without your hooks and MCP servers: a question needs none of them, and it's asked every now and then. */
const LIGHT = ['--settings', JSON.stringify({ disableAllHooks: true }), '--strict-mcp-config']

/**
 * Sends one control request (`{ subtype: 'initialize' }`, say) and gives back what `read` makes of
 * the answer's line. Null when Claude Code can't say (too old, not signed in, too slow).
 */
export async function askClaudeCode<T>(claudePath: string, request: { subtype: string } & Record<string, unknown>, read: (line: string) => T | null, timeoutMs = TIMEOUT_MS): Promise<T | null> {
  let proc: ReturnType<typeof Bun.spawn> | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    proc = Bun.spawn([claudePath, '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', ...LIGHT], {
      cwd: homedir(),
      env: cleanEnv(),
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'ignore',
    })
    const child = proc
    // Stdin stays open: closed, Claude Code would take it as the end of the conversation and exit.
    const stdin = child.stdin as { write(data: string): unknown; flush(): unknown }
    stdin.write(`${JSON.stringify({ type: 'control_request', request_id: request.subtype, request })}\n`)
    stdin.flush()
    const answer = async (): Promise<T | null> => {
      const decoder = new TextDecoder()
      let buffered = ''
      for await (const chunk of child.stdout as ReadableStream<Uint8Array>) {
        buffered += decoder.decode(chunk, { stream: true })
        let newline: number
        while ((newline = buffered.indexOf('\n')) >= 0) {
          const line = buffered.slice(0, newline)
          buffered = buffered.slice(newline + 1)
          if (line.includes('"control_response"')) return read(line)
        }
      }
      return null
    }
    // Not only a kill at the time limit: something it started can hold its output open.
    const tooSlow = new Promise<null>(done => {
      timer = setTimeout(() => done(null), timeoutMs)
    })
    return await Promise.race([answer(), tooSlow])
  } catch {
    return null
  } finally {
    if (timer) clearTimeout(timer)
    try {
      proc?.kill()
    } catch {
      // Already gone.
    }
  }
}

/** What a control request was answered with; null when the line isn't an answer, or says it can't. */
export function answerIn(line: string): Record<string, unknown> | null {
  try {
    const m = JSON.parse(line) as { type?: unknown; response?: { subtype?: unknown; response?: unknown } } | null
    const body = m?.type === 'control_response' && m.response?.subtype === 'success' ? m.response.response : null
    return body && typeof body === 'object' ? (body as Record<string, unknown>) : null
  } catch {
    return null
  }
}
