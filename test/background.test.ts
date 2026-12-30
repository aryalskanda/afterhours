import { describe, expect, test } from 'bun:test'
import { closeSync, mkdtempSync, openSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cpuSeconds, lookAtCommands, parseTimes, worked } from '../src/daemon/background'

describe('background commands', () => {
  test('processor times as macOS and Linux write them', () => {
    expect(cpuSeconds('3:07.42')).toBeCloseTo(187.42)
    expect(cpuSeconds('00:01:05')).toBe(65)
    expect(cpuSeconds('1-02:03:04')).toBe(93_784)
    const t = parseTimes('    1     0   0:10.00\n  20     1 00:00:02\nnonsense\n')
    expect(t.parents.get(20)).toBe(1)
    expect(t.cpu.get(1)).toBe(10)
  })

  test('printing or using the processor is work; idling is not', () => {
    const c = { listening: true, printed: 10, cpu: 3 }
    expect(worked([c], [{ ...c, cpu: 4 }])).toBe(false)
    expect(worked([c], [{ ...c, printed: 11 }])).toBe(true)
    expect(worked([c], [{ ...c, cpu: 9 }])).toBe(true)
  })

  test.skipIf(process.platform === 'win32' || !Bun.which('lsof'))('tells a real server from a real command that just runs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cq-background-'))
    const start = (name: string, script: string) => {
      const file = join(dir, `${name}.output`)
      const fd = openSync(file, 'w')
      // As Claude Code runs them: a shell that holds the file, and the command below it.
      const p = Bun.spawn(['/bin/sh', '-c', `"${process.execPath}" -e '${script}' > /dev/null; true`], { stdout: fd, stderr: fd })
      closeSync(fd)
      return { file, p }
    }
    const server = start('server', 'Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("hi") }); setTimeout(() => process.exit(), 20000)')
    const other = start('other', 'setTimeout(() => {}, 20000)')
    try {
      let seen = await lookAtCommands([server.file, other.file])
      for (let i = 0; i < 40 && !seen?.[0]?.listening; i++) {
        await Bun.sleep(200)
        seen = await lookAtCommands([server.file, other.file])
      }
      expect(seen?.map(c => c.listening)).toEqual([true, false])
      expect(await lookAtCommands([join(dir, 'gone.output')])).toBeNull()
    } finally {
      for (const { p } of [server, other]) {
        Bun.spawnSync(['pkill', '-P', String(p.pid)])
        p.kill()
      }
      rmSync(dir, { recursive: true, force: true })
    }
  }, 30_000)
})
