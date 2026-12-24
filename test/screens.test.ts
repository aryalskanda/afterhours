import { describe, expect, test } from 'bun:test'
import { planFromScreen } from '../src/daemon/runner'
import { addDirDialog, choosePlanOption, exitSelected, feedbackOption, matchOption, menuDialog, planDialog, themeDialog, trustDialog } from '../src/daemon/screens'
import { ADD_DIR_SCREEN, ADD_DIR_SCREEN_357, API_KEY_SCREEN, CHROME_SCREEN, CONTINUE_SCREEN, NUMBERED_SCREEN, PERMISSION_SCREEN, PLAN_SCREEN, THEME_SCREEN, TRUST_REPO_SCREEN, TRUST_REPO_SCREEN_YES, TRUST_SCREEN, TRUST_SCREEN_YES } from './fixtures'

describe('trust dialog', () => {
  test('detected with focus on "No, exit"', () => {
    expect(trustDialog(TRUST_SCREEN)).toEqual({ present: true, yesFocused: false })
  })

  test('after Down the yes option is focused', () => {
    expect(trustDialog(TRUST_SCREEN_YES)).toEqual({ present: true, yesFocused: true })
  })

  test('in a new worktree it is the repository it asks about', () => {
    expect(trustDialog(TRUST_REPO_SCREEN)).toEqual({ present: true, yesFocused: false })
    expect(trustDialog(TRUST_REPO_SCREEN_YES)).toEqual({ present: true, yesFocused: true })
    expect(trustDialog(TRUST_REPO_SCREEN_YES.replace('this repository\n enter', 'this folder and its repository\n enter'))).toEqual({ present: true, yesFocused: true })
  })

  test('the one that takes in the home folder too is a menu like any other: never answered for you', () => {
    const wider = TRUST_REPO_SCREEN.replace('Trust this repository?', 'Trust this repository and your home folder?').replace('I trust this repository', 'I trust this repository and my home folder')
    expect(trustDialog(wider)).toEqual({ present: false, yesFocused: false })
    expect(menuDialog(wider)).toMatchObject({ title: 'Trust this repository and your home folder?', fallback: null })
  })

  test('not on other screens', () => {
    expect(trustDialog(PLAN_SCREEN).present).toBe(false)
  })
})

describe('add-folder dialog', () => {
  test('detected with the folder it asks about, focus on "No, exit"', () => {
    expect(addDirDialog(ADD_DIR_SCREEN)).toEqual({ present: true, dir: '/Users/me/.afterhours/uploads', yesFocused: false })
    expect(exitSelected(ADD_DIR_SCREEN)).toBe(true)
  })

  test('after Down "Yes, add it" is focused', () => {
    const yes = ADD_DIR_SCREEN.replace(' ❯ No, exit', '   No, exit').replace('   Yes, add it', ' ❯ Yes, add it')
    expect(addDirDialog(yes)).toMatchObject({ present: true, yesFocused: true })
    expect(exitSelected(yes)).toBe(false)
  })

  test('not the project trust dialog, nor other screens', () => {
    expect(addDirDialog(TRUST_SCREEN).present).toBe(false)
    expect(addDirDialog(PLAN_SCREEN).present).toBe(false)
    expect(trustDialog(ADD_DIR_SCREEN).present).toBe(false)
  })
})

describe('plan dialog', () => {
  const dialog = planDialog(PLAN_SCREEN)

  test('options parsed in order with focus', () => {
    expect(dialog.present).toBe(true)
    expect(dialog.options).toEqual([
      { n: 1, label: 'Yes, and use auto mode', focused: true },
      { n: 2, label: 'Yes, manually approve edits', focused: false },
      { n: 3, label: 'Tell Claude what to change', focused: false },
    ])
  })

  test('auto mode is picked directly', () => {
    expect(choosePlanOption(dialog.options, 'auto')).toEqual({ option: dialog.options[0]! })
  })

  test('a mode the dialog lacks: approve manually, switch afterwards', () => {
    expect(choosePlanOption(dialog.options, 'acceptEdits')).toEqual({ option: dialog.options[1]!, switchAfter: 'acceptEdits' })
    expect(choosePlanOption(dialog.options, 'bypassPermissions')?.switchAfter).toBe('bypassPermissions')
  })

  test('feedback option', () => {
    expect(feedbackOption(dialog.options)?.n).toBe(3)
  })

  test('plan text from the screen', () => {
    expect(planFromScreen(PLAN_SCREEN)).toBe('Create hello.txt in the repo root containing the word "hi".')
  })

  test('not on the trust screen', () => {
    expect(planDialog(TRUST_SCREEN).present).toBe(false)
  })
})

describe('themeDialog', () => {
  test("Claude Code's theme picker, and not other screens", () => {
    expect(themeDialog(THEME_SCREEN)).toBe(true)
    expect(themeDialog(TRUST_SCREEN)).toBe(false)
    expect(themeDialog('Light mode is nice')).toBe(false)
  })
})

describe('any menu', () => {
  test('the one that held #326: its title, options and which is highlighted', () => {
    const d = menuDialog(CHROME_SCREEN)!
    expect(d.title).toBe('Claude in Chrome extension detected')
    expect(d.body[0]).toStartWith('Claude will use your Chrome browser by default')
    expect(d.options).toEqual([
      { label: 'No, keep browser tools off', focused: true },
      { label: 'Yes, use my browser', focused: false },
    ])
    expect(d.fallback).toBe('No, keep browser tools off')
  })

  test('the same menu whichever option is highlighted', () => {
    const moved = CHROME_SCREEN.replace('❯ No,', '  No,').replace('  Yes, use', '❯ Yes, use')
    expect(menuDialog(moved)!.options.map(o => o.focused)).toEqual([false, true])
    expect(menuDialog(moved)!.key).toBe(menuDialog(CHROME_SCREEN)!.key)
    expect(menuDialog(TRUST_SCREEN_YES)!.key).toBe(menuDialog(TRUST_SCREEN)!.key)
  })

  test('numbered options, with what is written under them', () => {
    const d = menuDialog(NUMBERED_SCREEN)!
    expect(d.title).toBe('New MCP server found in .mcp.json: linear')
    expect(d.body).toEqual(['How should it start?'])
    expect(d.options).toEqual([
      { label: 'Only this session', description: 'Asked again next time', focused: true },
      { label: 'Every session in this project', focused: false },
    ])
  })

  test('Claude Code 2.1.357: refusing a folder or an API key is safe to pick for you', () => {
    expect(menuDialog(ADD_DIR_SCREEN_357)!.fallback).toBe('No, start without it')
    expect(menuDialog(API_KEY_SCREEN)).toMatchObject({
      title: 'Detected a custom API key in your environment',
      options: [{ label: 'Yes', focused: false }, { label: 'No (recommended)', focused: true }],
      fallback: 'No (recommended)',
    })
  })

  test('press Enter to continue is one option', () => {
    expect(menuDialog(CONTINUE_SCREEN)).toMatchObject({ title: 'Claude Code has been updated', options: [{ label: 'Continue', focused: true }], fallback: 'Continue' })
  })

  test('nothing is picked for you when that would trust, allow or exit', () => {
    expect(menuDialog(ADD_DIR_SCREEN)).toMatchObject({ options: [{ label: 'No, exit' }, { label: 'Yes, add it' }], fallback: null })
    expect(menuDialog(TRUST_SCREEN)!.fallback).toBeNull()
    expect(menuDialog(TRUST_SCREEN_YES)!.fallback).toBeNull()
    // "Yes" to running a command is never given for you.
    expect(menuDialog(PERMISSION_SCREEN)).toMatchObject({ title: 'Bash command', options: [{ label: 'Yes', focused: true }, { label: 'No', focused: false }], fallback: null })
    expect(menuDialog(PERMISSION_SCREEN)!.body).toContain('rm -rf build')
    expect(menuDialog(NUMBERED_SCREEN)!.fallback).toBeNull() // starts an MCP server
    // Highlighted, but it gives access: yours to decide. A refusal is fine.
    const access = CHROME_SCREEN.replace('Claude in Chrome extension detected', 'Allow access to your browser?')
    expect(menuDialog(access)!.fallback).toBe('No, keep browser tools off')
    expect(menuDialog(access.replace('❯ No,', '  No,').replace('  Yes, use', '❯ Yes, use'))!.fallback).toBeNull()
  })

  test("not Claude's own output, its message box, a running command, or a list to tick", () => {
    const box = `\n${'─'.repeat(60)}\n❯ \n${'─'.repeat(60)}\n  ? for shortcuts`
    // A task that prints such a screen (this very feature's log, say) isn't waiting at one.
    expect(menuDialog(CHROME_SCREEN + '\n' + box)).toBeNull()
    expect(menuDialog(`⏺ Pick one:\n ❯ 1. This\n   2. That${box}`)).toBeNull()
    expect(menuDialog('⏺ Bash(npm test)\n  ⎿  Running…\n\n✻ Working… (12s · esc to interrupt)')).toBeNull()
    expect(menuDialog(PLAN_SCREEN)).toBeNull()
    expect(menuDialog(' Which?\n ❯ [ ] One\n   [x] Two\n Space to select · Enter to confirm')).toBeNull()
    expect(menuDialog('')).toBeNull()
  })
})

describe('an answer to a menu', () => {
  const options = menuDialog(CHROME_SCREEN)!.options
  test('its words, its number, its letter, or how it starts', () => {
    for (const said of ['Yes, use my browser', 'yes, use my browser.', '2', 'b', '1b', 'yes', '"Claude in Chrome\nsaid "x"" → Yes, use my browser']) expect(matchOption(said, options)).toBe(1)
    expect(matchOption('no', options)).toBe(0)
  })
  test('anything else, or one that fits two, is none', () => {
    for (const said of ['3', 'z', 'maybe', '', 'ye']) expect(matchOption(said, options)).toBeNull()
    expect(matchOption('yes', [{ label: 'Yes, once' }, { label: 'Yes, always' }])).toBeNull()
  })
})
