// What tasks' chats, branches and commits are called, as it's set from a terminal, an app or the bot;
// and what Claude Code signs its commits with.

import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { attributionIn, signed } from '../src/daemon/attribution'
import { namingCommand } from '../src/daemon/naming'
import { DEFAULT_CONFIG } from '../src/shared/config'
import { namingView } from '../src/telegram/ui'

const none = DEFAULT_CONFIG.naming

test('by default nothing says Afterhours', () => {
  expect(none).toEqual({ label: null, branches: null })
})

describe('label and branches, typed', () => {
  test('on is the usual one, a text is that text, and off is none', () => {
    expect(namingCommand('label', 'on', none).naming).toEqual({ label: 'Afterhours', branches: null })
    expect(namingCommand('label', 'on', { label: 'AH', branches: null }).naming!.label).toBe('AH')
    expect(namingCommand('label', '  Night   shift ', none)).toMatchObject({ ok: true, naming: { label: 'Night shift' }, text: expect.stringContaining('Night shift #14: Add a dark mode toggle') })
    expect(namingCommand('label', 'off', { label: 'AH', branches: 'x/{words}' }).naming).toEqual({ label: null, branches: 'x/{words}' })
    expect(namingCommand('label', 'x'.repeat(31), none)).toEqual({ ok: false, text: expect.stringContaining('too long') })
  })

  test('a form is checked and shown; alone, the word says how it is and changes nothing', () => {
    expect(namingCommand('branches', '{user}/{words}', none)).toMatchObject({ ok: true, naming: { branches: '{user}/{words}' }, text: 'Branches have the form {user}/{words}, for example sam/add-a-dark-mode-toggle.' })
    expect(namingCommand('branches', 'my branch', none)).toEqual({ ok: false, text: 'It needs {words} once: the words of the task go there.' })
    const shown = namingCommand('branches', '', none)
    expect(shown.naming).toBeUndefined()
    expect(shown.text).toStartWith('Branches are named after the task, for example add-a-dark-mode-toggle.')
  })
})

test('Settings → Names in the bot: what it is now, an example, and what can be changed', () => {
  const words = (v: ReturnType<typeof namingView>) => v.keyboard!.map(row => row.map(b => b.text).join(' | '))
  expect(words(namingView(none))).toEqual(['Label: off', 'Branch names…', 'Back'])
  const on = namingView({ label: '<AH>', branches: 'feature/{words}' })
  expect(words(on)).toEqual(['Label: on | Change it', 'Branch names… | As usual', 'Back'])
  expect(on.html).toContain('&lt;AH&gt;')
  expect(on.html).toContain('<code>feature/add-a-dark-mode-toggle</code>')
})

describe('what Claude Code signs with', () => {
  const at = (files: Record<string, unknown>) => {
    const root = mkdtempSync(join(tmpdir(), 'cq-sign-'))
    for (const [path, value] of Object.entries(files)) {
      mkdirSync(join(root, path, '..'), { recursive: true })
      writeFileSync(join(root, path), typeof value === 'string' ? value : JSON.stringify(value))
    }
    return attributionIn(join(root, 'project'), { claudeDir: join(root, 'home'), managed: join(root, 'managed') })
  }
  const usual = { commit: 'Co-Authored-By: Claude <noreply@anthropic.com>', pr: '🤖 Generated with [Claude Code](https://claude.com/claude-code)' }

  test('its own line, unless your settings have another or none', () => {
    expect(at({})).toEqual(usual)
    expect(at({ 'home/settings.json': 'not json' })).toEqual(usual)
    expect(at({ 'home/settings.json': { attribution: { commit: '', pr: '' } } })).toEqual({ commit: '', pr: '' })
    expect(at({ 'home/settings.json': { attribution: false } })).toEqual({ commit: '', pr: '' })
    expect(at({ 'home/settings.json': { attribution: { commit: 'By Sam' } } })).toEqual({ commit: 'By Sam', pr: usual.pr })
    expect(at({ 'home/settings.json': { includeCoAuthoredBy: false } })).toEqual({ commit: '', pr: '' })
  })

  test('the project’s settings go before yours, and the company’s before both', () => {
    const mine = { 'home/settings.json': { attribution: { commit: '', pr: '' } } }
    expect(at({ ...mine, 'project/.claude/settings.json': { attribution: { commit: 'Project' } } })).toEqual({ commit: 'Project', pr: '' })
    expect(at({ ...mine, 'project/.claude/settings.json': { attribution: { commit: 'Project' } }, 'managed/managed-settings.json': { attribution: { commit: 'Company' } } }).commit).toBe('Company')
  })

  test('under the message, with a line between', () => {
    expect([signed('Add dark mode', 'Co-Authored-By: X'), signed('Add dark mode', '')]).toEqual(['Add dark mode\n\nCo-Authored-By: X', 'Add dark mode'])
  })
})
