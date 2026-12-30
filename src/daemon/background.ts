// What a task's background commands are doing, so the queue can tell a dev server (it never ends)
// from a build (it does). Claude Code writes each command's output to a file its shell keeps open,
// which is how a command is matched to its processes.

import { statSync } from 'node:fs'
import { descendants } from './procs'

/** One background command at one moment. */
export interface CommandState {
  /** Something it runs accepts connections: it's a server. */
  listening: boolean
  /** Bytes it has printed. */
  printed: number
  /** Processor time its processes have used, in seconds. */
  cpu: number
}

/** Looks at the commands that write to these files; null when that can't be told here. */
export type LookAtCommands = (outputs: string[]) => Promise<CommandState[] | null>

/** Less processor time than this since the last sign of work is idling, not working. */
const IDLE_CPU_SEC = 5

/** Whether any of the commands did something between two looks. */
export function worked(before: CommandState[], now: CommandState[]): boolean {
  return before.length !== now.length || now.some((c, i) => c.printed !== before[i]!.printed || Math.abs(c.cpu - before[i]!.cpu) >= IDLE_CPU_SEC)
}

/** `ps` processor time in seconds: "3:07.42" (macOS), "1-02:03:04" (Linux). */
export function cpuSeconds(text: string): number {
  const [clock, days] = text.split('-').reverse() as [string, string?]
  return clock.split(':').reduce((sum, part) => sum * 60 + Number(part), 0) + Number(days ?? 0) * 86_400
}

/** `ps -A -o pid=,ppid=,time=` → each process's parent and processor time. */
export function parseTimes(out: string): { parents: Map<number, number>; cpu: Map<number, number> } {
  const parents = new Map<number, number>()
  const cpu = new Map<number, number>()
  for (const line of out.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+([\d:.-]+)\s*$/.exec(line)
    if (!m) continue
    parents.set(Number(m[1]), Number(m[2]))
    cpu.set(Number(m[1]), cpuSeconds(m[3]!))
  }
  return { parents, cpu }
}

/** What a command prints, within 5 s; null when it can't run. */
async function output(argv: string[]): Promise<string | null> {
  try {
    const p = Bun.spawn(argv, { stdout: 'pipe', stderr: 'ignore' })
    let late = false
    const timer = setTimeout(() => {
      late = true
      p.kill()
    }, 5000)
    const out = await new Response(p.stdout).text()
    clearTimeout(timer)
    await p.exited
    return late ? null : out
  } catch {
    return null // not installed
  }
}

/** `lsof -Fp` → the processes it names. */
const pidsIn = (out: string): number[] => [...out.matchAll(/^p(\d+)$/gm)].map(m => Number(m[1]))

export const lookAtCommands: LookAtCommands = async outputs => {
  if (process.platform === 'win32' || outputs.length === 0) return null
  const [ps, ports, ...holders] = await Promise.all([
    output(['ps', '-A', '-o', 'pid=,ppid=,time=']),
    output(['lsof', '-nP', '-iTCP', '-sTCP:LISTEN', '-Fp']),
    ...outputs.map(f => output(['lsof', '-nP', '-Fp', '--', f])),
  ])
  if (ps == null || ports == null) return null
  const { parents, cpu } = parseTimes(ps)
  const servers = new Set(pidsIn(ports))
  const states: CommandState[] = []
  for (const [i, file] of outputs.entries()) {
    const shells = pidsIn(holders[i] ?? '')
    // Nothing holds it: it has just ended, or this isn't how it works here.
    if (shells.length === 0) return null
    const pids = [...new Set(shells.flatMap(pid => descendants(parents, pid)))]
    let printed: number
    try {
      printed = statSync(file).size
    } catch {
      return null
    }
    states.push({ listening: pids.some(pid => servers.has(pid)), printed, cpu: pids.reduce((sum, pid) => sum + (cpu.get(pid) ?? 0), 0) })
  }
  return states
}
