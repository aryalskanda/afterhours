// Asking Afterhours itself, on 127.0.0.1. With http_proxy set (common on Linux, at companies and
// universities) Bun sends even that to the proxy, which can't reach it: then the daemon looks like it
// isn't running. Bun reads the setting as it starts, so nothing later turns that off, not even NO_PROXY.
// With a proxy set, this speaks HTTP itself instead.

import { connect } from 'node:net'

export interface LocalInit {
  method?: string
  headers?: Record<string, string>
  body?: string
  signal?: AbortSignal
}

const proxied = (env = process.env) => Boolean(env.http_proxy || env.HTTP_PROXY)

/** `fetch` for http://127.0.0.1 addresses, never through a proxy. */
export function localFetch(url: string, init: LocalInit = {}, direct = proxied()): Promise<Response> {
  return direct ? ask(new URL(url), init) : fetch(url, init)
}

function ask(url: URL, { method = 'GET', headers = {}, body = '', signal }: LocalInit): Promise<Response> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason)
    const bytes = Buffer.from(body)
    const parts: Buffer[] = []
    const socket = connect(Number(url.port || 80), url.hostname)
    const fail = (err: unknown) => {
      socket.destroy()
      reject(err)
    }
    const aborted = () => fail(signal!.reason)
    signal?.addEventListener('abort', aborted, { once: true })
    socket.on('connect', () => {
      const head = { ...headers, host: url.host, connection: 'close', 'content-length': String(bytes.length) }
      const lines = Object.entries(head).map(([name, value]) => `${name}: ${value}\r\n`)
      socket.write(Buffer.concat([Buffer.from(`${method} ${url.pathname}${url.search} HTTP/1.1\r\n${lines.join('')}\r\n`), bytes]))
    })
    socket.on('data', data => void parts.push(Buffer.from(data)))
    socket.on('error', fail)
    socket.on('close', () => {
      signal?.removeEventListener('abort', aborted)
      try {
        resolve(parseResponse(Buffer.concat(parts)))
      } catch (err) {
        reject(err)
      }
    })
  })
}

/** A whole HTTP/1.1 answer, as the connection closed after it. */
export function parseResponse(raw: Buffer): Response {
  const end = raw.indexOf('\r\n\r\n')
  const [first = '', ...lines] = raw.toString('latin1', 0, Math.max(end, 0)).split('\r\n')
  const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(first)?.[1])
  if (end < 0 || !status) throw new Error('no answer')
  const headers = new Headers(lines.map((line): [string, string] => [line.slice(0, line.indexOf(':')), line.slice(line.indexOf(':') + 1).trim()]))
  let body: Buffer = raw.subarray(end + 4)
  const length = headers.get('content-length')
  if (/chunked/i.test(headers.get('transfer-encoding') ?? '')) {
    body = unchunk(body)
    headers.delete('transfer-encoding')
  } else if (length !== null && body.length < Number(length)) throw new Error('the answer was cut short')
  return new Response(status === 204 || status === 304 ? null : new Uint8Array(body), { status, headers })
}

function unchunk(b: Buffer): Buffer {
  const out: Buffer[] = []
  for (let at = 0; ; ) {
    const eol = b.indexOf('\r\n', at)
    const size = eol < 0 ? NaN : parseInt(b.toString('latin1', at, eol), 16)
    if (Number.isNaN(size) || eol + 2 + size > b.length) throw new Error('the answer was cut short')
    if (size === 0) return Buffer.concat(out)
    out.push(b.subarray(eol + 2, eol + 2 + size))
    at = eol + 2 + size + 2
  }
}
