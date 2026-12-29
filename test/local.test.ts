// Asking the daemon with a proxy set, which Bun would send even that to.

import { afterAll, describe, expect, test } from 'bun:test'
import { localFetch, parseResponse } from '../src/shared/local'

const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(req) {
    const url = new URL(req.url)
    if (url.pathname === '/slow') await Bun.sleep(5000)
    if (url.pathname === '/none') return new Response(null, { status: 204 })
    if (url.pathname === '/parts')
      return new Response(
        new ReadableStream({
          async start(c) {
            for (const part of ['één ', 'twee ', 'x'.repeat(70_000)]) {
              c.enqueue(new TextEncoder().encode(part))
              await Bun.sleep(5)
            }
            c.close()
          },
        }),
      )
    return Response.json({ method: req.method, at: url.pathname + url.search, token: req.headers.get('x-cq-token'), body: await req.text() }, { status: url.pathname === '/no' ? 403 : 200 })
  },
})
afterAll(() => server.stop(true))
const at = (path: string) => `http://127.0.0.1:${server.port}${path}`

describe('straight to this computer', () => {
  test('says and hears the same as fetch', async () => {
    const init = { method: 'POST', headers: { 'x-cq-token': 't', 'content-type': 'application/json' }, body: JSON.stringify({ text: 'één 🚀' }) }
    for (const path of ['/api/command?a=1&b=%20', '/no', '/none', '/parts']) {
      const [direct, plain] = [await localFetch(at(path), init, true), await localFetch(at(path), init, false)]
      expect([direct.status, direct.ok, await direct.text()]).toEqual([plain.status, plain.ok, await plain.text()])
    }
    expect(await (await localFetch(at('/'), {}, true)).json()).toMatchObject({ method: 'GET', at: '/', body: '' })
  })

  test('gives up when told to, and when nothing is there', async () => {
    const start = Date.now()
    await expect(localFetch(at('/slow'), { signal: AbortSignal.timeout(100) }, true)).rejects.toThrow()
    expect(Date.now() - start).toBeLessThan(3000)
    const gone = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() })
    const { port } = gone
    await gone.stop(true)
    await expect(localFetch(`http://127.0.0.1:${port}/`, {}, true)).rejects.toThrow()
  })

  test('an answer that stops half way isn’t one', () => {
    for (const cut of ['', 'HTTP/1.1 200 OK\r\n', 'HTTP/1.1 200 OK\r\ncontent-length: 5\r\n\r\nhey', 'HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n5\r\nhel', 'SSH-2.0\r\n\r\n']) {
      expect(() => parseResponse(Buffer.from(cut))).toThrow()
    }
  })

  test('with http_proxy set, the real thing gets there', async () => {
    // Bun reads the proxy as it starts, so this takes a process of its own.
    const run = async (code: string) => {
      const proc = Bun.spawn([process.execPath, '-e', code], { cwd: import.meta.dir, env: { ...process.env, http_proxy: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9', NO_PROXY: '', no_proxy: '' }, stdout: 'pipe', stderr: 'ignore' })
      return (await new Response(proc.stdout).text()).trim()
    }
    expect(await run(`const { localFetch } = await import('../src/shared/local'); console.log((await localFetch('${at('/')}')).status)`)).toBe('200')
  })
})
