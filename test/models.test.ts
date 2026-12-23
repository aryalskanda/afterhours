import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { applyOption, type QueueOptions } from '../src/daemon/commands'
import { fallbackModel, modelFamilies, modelLabel, windowLabel } from '../src/daemon/limits'
import { detectModels, labelFromId, modelsForApps, modelsFromInitialize, offeredModels, setDetectedModels } from '../src/daemon/models'
import { DEFAULT_CONFIG } from '../src/shared/config'

const reply = (models: unknown) => JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: 'models', response: { commands: [], models } } })
// Trimmed from Claude Code 2.1.353's own answer.
const CLAUDE = [
  { value: 'default', resolvedModel: 'claude-opus-5-5', displayName: 'Default (recommended)' },
  { value: 'opus', resolvedModel: 'claude-opus-5-5', displayName: 'Opus 5.5' },
  { value: 'claude-opus-5-6', resolvedModel: 'claude-opus-5-6', displayName: 'Opus 5.6' },
  { value: 'sonnet', resolvedModel: 'claude-sonnet-5-5', displayName: 'Sonnet 5.5' },
  { value: 'claude-sonnet-5-6', resolvedModel: 'claude-sonnet-5-6', displayName: 'Sonnet 5.6' },
  { value: 'fable', resolvedModel: 'claude-fable-5-2', displayName: 'Fable 5.2' },
  { value: 'haiku', resolvedModel: 'claude-haiku-5-5', displayName: 'Haiku 5.5' },
  { value: 'claude-fable-5-1', displayName: 'Fable 5.1', overflow: true },
  { value: 'claude-opus-4-8', displayName: 'Opus 4.8', overflow: true },
]
const CURRENT = [
  { value: 'opus', name: 'Opus 5.5' },
  { value: 'claude-opus-5-6', name: 'Opus 5.6' },
  { value: 'sonnet', name: 'Sonnet 5.5' },
  { value: 'claude-sonnet-5-6', name: 'Sonnet 5.6' },
  { value: 'fable', name: 'Fable 5.2' },
  { value: 'haiku', name: 'Haiku 5.5' },
]

const OLDER = [
  { value: 'claude-fable-5-1', name: 'Fable 5.1' },
  { value: 'claude-opus-4-8', name: 'Opus 4.8' },
]
// All of what 2.1.357 answers: 5.5 has moved to the older ones.
const CLAUDE_357 = [
  { value: 'default', displayName: 'Default (recommended)' },
  { value: 'opus', displayName: 'Opus 5.6' },
  { value: 'sonnet', displayName: 'Sonnet 5.6' },
  { value: 'fable', displayName: 'Fable 5.2' },
  { value: 'haiku', displayName: 'Haiku 5.5' },
  ...[
    ['claude-opus-5-5', 'Opus 5.5'],
    ['claude-sonnet-5-5', 'Sonnet 5.5'],
    ['claude-fable-5-1', 'Fable 5.1'],
    ['claude-haiku-4-5-20251001', 'Haiku 4.5'],
    ['claude-sonnet-5', 'Sonnet 5'],
    ['claude-opus-5', 'Opus 5'],
    ['claude-fable-5', 'Fable 5'],
    ['claude-opus-4-8', 'Opus 4.8'],
    ['claude-opus-4-7', 'Opus 4.7'],
    ['claude-opus-4-6', 'Opus 4.6'],
  ].map(([value, displayName]) => ({ value, displayName, overflow: true })),
]

afterEach(() => setDetectedModels(null))

describe('what Claude Code says it offers', () => {
  test('every model by its name, the current ones first, then the older; not "default"', () => {
    expect(modelsFromInitialize(reply(CLAUDE))).toEqual([...CURRENT, ...OLDER])
    // Wherever Claude Code lists them.
    expect(modelsFromInitialize(reply([...CLAUDE].reverse()))!.slice(-2).map(m => m.value)).toEqual(['claude-opus-4-8', 'claude-fable-5-1'])
  })

  test('a model with no name gets one worked out from what it is called', () => {
    expect(modelsFromInitialize(reply([{ value: 'claude-saga-6-1' }, { value: 'saga' }]))).toEqual([
      { value: 'claude-saga-6-1', name: 'Saga 6.1' },
      { value: 'saga', name: 'Saga' },
    ])
  })

  test('anything else is no answer', () => {
    expect(modelsFromInitialize('not json')).toBeNull()
    expect(modelsFromInitialize(JSON.stringify({ type: 'system', subtype: 'init' }))).toBeNull()
    expect(modelsFromInitialize(reply(undefined))).toBeNull()
    expect(modelsFromInitialize(reply([]))).toBeNull()
    expect(modelsFromInitialize(JSON.stringify({ type: 'control_response', response: { subtype: 'error', error: 'no' } }))).toBeNull()
  })
})

describe('what is offered', () => {
  const config = { models: ['opus', 'sonnet', 'haiku', 'claude-opus-4-8'], defaults: { ...DEFAULT_CONFIG.defaults, model: 'sonnet' } }

  test("Claude Code's models first, then the ones added in config.json", () => {
    expect(offeredModels(config, ['opus', 'sonnet', 'fable', 'haiku'])).toEqual(['opus', 'sonnet', 'fable', 'haiku', 'claude-opus-4-8'])
  })

  test('without an answer, the list in config.json', () => {
    expect(offeredModels(config, null)).toEqual(['opus', 'sonnet', 'haiku', 'claude-opus-4-8'])
  })

  test('the defaults are always there', () => {
    expect(offeredModels({ models: [], defaults: { ...DEFAULT_CONFIG.defaults, model: 'best', workModel: 'claude-sonnet-5' } }, ['opus'])).toEqual(['opus', 'best', 'claude-sonnet-5'])
  })

  test('a model newer than the typed shortcut knows is still an option word', () => {
    const out: QueueOptions = {}
    expect(applyOption('saga', DEFAULT_CONFIG, out)).toBe(false)
    setDetectedModels(['opus', 'saga'])
    expect(applyOption('saga', DEFAULT_CONFIG, out)).toBe(true)
    expect(out.model).toBe('saga')
    expect(applyOption('opus>saga', DEFAULT_CONFIG, out)).toBe(true)
    expect(out.workModel).toBe('saga')
  })

  test('a version is an option word, alone and in a pair', () => {
    setDetectedModels(CURRENT)
    const out: QueueOptions = {}
    expect(applyOption('claude-opus-5-6', DEFAULT_CONFIG, out)).toBe(true)
    expect(out.model).toBe('claude-opus-5-6')
    expect(applyOption('opus>claude-sonnet-5-6', DEFAULT_CONFIG, out)).toBe(true)
    expect(out).toMatchObject({ model: 'opus', workModel: 'claude-sonnet-5-6', plan: true })
  })
})

describe('models by family', () => {
  const offered = (list: unknown) => {
    setDetectedModels(modelsFromInitialize(reply(list)))
    return offeredModels({ models: [], defaults: { ...DEFAULT_CONFIG.defaults, model: 'opus' } })
  }
  const shown = (models: string[], chosen?: string) => Object.fromEntries(modelFamilies(models, chosen).map(f => [f.label, f.versions.map(v => v.label).join(' ')]))

  test('every version under its family, newest first; the family picks the current one', () => {
    const models = offered(CLAUDE_357)
    expect(models).toHaveLength(14)
    expect(shown(models)).toEqual({ Opus: '5.6 5.5 5 4.8 4.7 4.6', Sonnet: '5.6 5.5 5', Fable: '5.2 5.1 5', Haiku: '5.5 4.5' })
    expect(modelFamilies(models).map(f => f.model)).toEqual(['opus', 'sonnet', 'fable', 'haiku'])
    expect(modelFamilies(models)[0]!.versions[1]).toEqual({ model: 'claude-opus-5-5', label: '5.5' })
  })

  test('Opus 5.7 and a new family show up with nothing to change here', () => {
    const next = CLAUDE_357.map(m => (m.value === 'opus' ? { ...m, displayName: 'Opus 5.7' } : m))
    const models = offered([...next, { value: 'claude-opus-5-6', displayName: 'Opus 5.6', overflow: true }, { value: 'saga', displayName: 'Saga 6' }])
    expect(shown(models)).toMatchObject({ Opus: '5.7 5.6 5.5 5 4.8 4.7 4.6', Saga: '6' })
    // Out beside the current one first, before "opus" moves to it.
    expect(shown(offered([...CLAUDE_357, { value: 'claude-opus-5-10', displayName: 'Opus 5.10' }])).Opus).toStartWith('5.10 5.6 5.5')
  })

  test('the same version twice shows once: the chosen one, else Claude Code\'s own', () => {
    const models = [...offered(CLAUDE_357), 'claude-opus-5-6', 'claude-opus-4-8[1m]']
    expect(shown(models).Opus).toBe('5.6 5.5 5 4.8 4.8 (1M) 4.7 4.6')
    expect(modelFamilies(models)[0]!.versions[0]!.model).toBe('opus')
    expect(modelFamilies(models, 'claude-opus-5-6')[0]!.versions[0]!.model).toBe('claude-opus-5-6')
  })

  test('before Claude Code has answered, and names that are no version', () => {
    expect(shown(['opus', 'sonnet', 'claude-opus-4-8', 'best'])).toEqual({ Opus: 'Latest 4.8', Sonnet: 'Latest', Best: 'Latest' })
    expect(modelFamilies(['claude-opus-4-6', 'claude-opus-4-8'])[0]!.model).toBe('claude-opus-4-8')
  })

  test('a model at its limit still hands over to a current one, never an older', () => {
    const models = offered(CLAUDE_357)
    const at = Date.now() + 60_000
    expect(fallbackModel({ current: 'fable', preferred: 'fable', offered: models, limits: { models: { fable: at } } as never, now: Date.now() })).toBe('opus')
    expect(fallbackModel({ current: 'fable', preferred: 'fable', offered: models, limits: { models: { fable: at, opus: at } } as never, now: Date.now() })).toBe('sonnet')
  })
})

describe('what a model is called', () => {
  test("Claude Code's own names, once it has said them", () => {
    setDetectedModels(CURRENT)
    expect(modelLabel('opus')).toBe('Opus 5.5')
    expect(modelLabel('claude-opus-5-6')).toBe('Opus 5.6')
    expect(modelsForApps({ models: ['claude-opus-4-8'], defaults: { ...DEFAULT_CONFIG.defaults, model: 'sonnet' } })).toEqual({
      models: ['opus', 'claude-opus-5-6', 'sonnet', 'claude-sonnet-5-6', 'fable', 'haiku', 'claude-opus-4-8'],
      modelNames: { opus: 'Opus 5.5', 'claude-opus-5-6': 'Opus 5.6', sonnet: 'Sonnet 5.5', 'claude-sonnet-5-6': 'Sonnet 5.6', fable: 'Fable 5.2', haiku: 'Haiku 5.5', 'claude-opus-4-8': 'Opus 4.8' },
    })
  })

  test('otherwise worked out from the id', () => {
    expect(modelLabel('opus')).toBe('Opus')
    expect(labelFromId('claude-opus-5-6')).toBe('Opus 5.6')
    expect(labelFromId('claude-opus-5')).toBe('Opus 5')
    expect(labelFromId('claude-opus-4-8[1m]')).toBe('Opus 4.8 (1M)')
    expect(labelFromId('claude-haiku-4-5-20251001')).toBe('Haiku 4.5')
    expect(labelFromId('opusplan')).toBe('Opusplan')
    expect(labelFromId('something-else')).toBe('something-else')
  })

  test("a model's own limit is the family's, so it has no version", () => {
    setDetectedModels(CURRENT)
    expect(windowLabel('model:fable')).toBe('Fable limit')
  })
})

describe.skipIf(process.platform === 'win32')('asking Claude Code', () => {
  const script = (body: string) => {
    const path = join(mkdtempSync(join(tmpdir(), 'cq-models-')), 'claude')
    writeFileSync(path, `#!/bin/sh\n${body}\n`)
    chmodSync(path, 0o755)
    return path
  }

  test('it answers the initialize request, and is stopped', async () => {
    const claude = script(`read line\ncase "$line" in *initialize*) echo '{"type":"system","subtype":"hook"}'; echo '${reply(CLAUDE)}';; esac\nsleep 30`)
    const started = Date.now()
    expect(await detectModels(claude)).toEqual([...CURRENT, ...OLDER])
    expect(Date.now() - started).toBeLessThan(5000)
  })

  test('one that says nothing, exits, or is missing gives no list', async () => {
    expect(await detectModels(script('sleep 30'), 300)).toBeNull()
    expect(await detectModels(script('exit 1'))).toBeNull()
    expect(await detectModels('/nonexistent/claude')).toBeNull()
  })
})
