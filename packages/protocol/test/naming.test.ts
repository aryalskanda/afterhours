import { describe, expect, test } from 'bun:test'
import { branchNames, branchProblem, commitSubject, exampleNames, fill, labelled, mergeSubject, PLAIN, patternProblem, ticketIn } from '../src/naming'

const name = (branches: string | null, text: string, o: { label?: string; user?: string } = {}) => branchNames({ label: o.label ?? null, branches }, { id: 14, text, user: o.user })[0]

describe('a branch’s name', () => {
  test('the task’s first words, and nothing else', () => {
    expect(name(null, 'Add a dark mode toggle to the settings page!')).toBe('add-a-dark-mode-toggle')
    expect(name(null, 'Améliorer le café')).toBe('ameliorer-le-cafe')
    expect(name(null, '🚀🚀')).toBe('task')
    // On a Mac's disk git would take it for HEAD.
    expect(name(null, 'HEAD')).toBe('head-2')
  })

  test('the next ones have more words, then a number, each once', () => {
    const names = branchNames(PLAIN, { id: 14, text: 'Add a dark mode toggle to settings' })
    expect(names.slice(0, 5)).toEqual(['add-a-dark-mode-toggle', 'add-a-dark-mode-toggle-to', 'add-a-dark-mode-toggle-to-settings', 'add-a-dark-mode-toggle-2', 'add-a-dark-mode-toggle-3'])
    expect(new Set(names).size).toBe(names.length)
  })

  test('the form a company wants, which goes before the label, and which the next names keep', () => {
    expect(name('feature/{words}', 'Add dark mode', { label: 'Afterhours' })).toBe('feature/add-dark-mode')
    expect(name('{user}/{words}', 'Add dark mode', { user: 'Sam O’Neill' })).toBe('sam-o-neill/add-dark-mode')
    expect(branchNames({ label: null, branches: 'feature/{words}' }, { id: 1, text: 'Add dark mode' })[1]).toBe('feature/add-dark-mode-2')
  })

  test('a ticket from the prompt goes in its place, and leaves no gap when there is none', () => {
    expect(name('{ticket}-{words}', 'Fix SHOP-412: the cart is empty')).toBe('SHOP-412-fix-the-cart-is-empty')
    expect(name('{ticket}-{words}', 'Fix the cart')).toBe('fix-the-cart')
    expect(name('{user}/{ticket}-{words}', 'Fix the cart', { user: 'sam' })).toBe('sam/fix-the-cart')
    expect(fill('feature/{words}-{ticket}', { words: 'fix', user: null, ticket: null })).toBe('feature/fix')
    expect(ticketIn('Read it as UTF-8, for SHOP-7')).toBe('SHOP-7')
    expect(ticketIn('Hash it with SHA-256')).toBeNull()
  })

  test('a label: its own folder, with the task’s number; an emoji can’t be in a branch', () => {
    expect(name(null, 'Add dark mode', { label: 'Afterhours' })).toBe('afterhours/14-add-dark-mode')
    expect(name(null, 'Add dark mode', { label: '🌙' })).toBe('add-dark-mode')
  })
})

test('a form git or a terminal wouldn’t take is refused, with why', () => {
  for (const good of ['feature/{words}', '{user}/{words}', '{ticket}-{words}', 'team_a/{user}/{ticket}/{words}', '{words}']) expect(patternProblem(good)).toBeNull()
  expect(patternProblem('feature/x')).toContain('{words}')
  expect(patternProblem('{words}/{words}')).toContain('once')
  expect(patternProblem('{date}/{words}')).toContain('no {date}')
  expect(patternProblem('{words}/{user')).toContain('no {user')
  for (const bad of ['my branch/{words}', '/{words}', '{words}/', '-{words}', 'a//{words}', 'a..{words}', '.x/{words}', '{words}.lock', '{words};rm', '$(x){words}', 'a~{words}']) expect(patternProblem(bad)).not.toBeNull()
  expect(patternProblem(`${'a'.repeat(80)}{words}`)).toContain('long')
  expect(branchProblem('fix/the-cart')).toBeNull()
})

test('a chat, a commit and a merge: as they’d be without Afterhours, or with the label', () => {
  const on = { label: 'Afterhours', branches: null }
  expect([labelled(null, 'Dark mode'), labelled('Afterhours', 'Dark mode'), labelled('🌙', 'Dark mode'), labelled('[AH]', 'Dark mode')]).toEqual(['Dark mode', 'Afterhours: Dark mode', '🌙 Dark mode', '[AH] Dark mode'])
  expect([commitSubject(PLAIN, 14, 'Dark mode'), commitSubject(on, 14, 'Dark mode')]).toEqual(['Dark mode', 'Afterhours #14: Dark mode'])
  expect([mergeSubject(PLAIN, 'dark-mode', '#14', 'Dark mode'), mergeSubject(on, 'x', '#14', 'Dark mode')]).toEqual(["Merge branch 'dark-mode'", 'Merge Afterhours #14: Dark mode'])
  expect(JSON.stringify(exampleNames(PLAIN))).not.toMatch(/afterhours|14/i)
  expect(exampleNames({ label: null, branches: '{user}/{ticket}-{words}' }).branch).toBe('sam/ABC-123-add-a-dark-mode-toggle')
})
