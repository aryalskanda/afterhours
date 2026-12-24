// Screens captured from Claude Code 2.1.296 running in tmux during development.

export const TRUST_SCREEN = `────────────────────────────────────────────
 Accessing workspace:
 /private/tmp/spike/repo
 Quick safety check: Is this a project you created or one you trust? (Like your own code, a well-known open source project, or work from your team). If not, take a moment to review what's in this
 folder first.
 Claude Code'll be able to read, edit, and execute files here.
 Security guide
 ❯ No, exit
   Yes, I trust this folder
 Enter to confirm · Esc to cancel`

export const TRUST_SCREEN_YES = TRUST_SCREEN.replace(' ❯ No, exit', '   No, exit').replace('   Yes, I trust', ' ❯ Yes, I trust')

// Claude Code 2.1.358, started in a new worktree of a repository it doesn't know (Dec 2026).
export const TRUST_REPO_SCREEN = `────────────────────────────────────────────
 Trust this repository?
 /private/tmp/spike/repo
 Files here can run code without asking. Learn more
 ❯ No, exit
   Yes, I trust this repository
 enter to confirm · esc to cancel`

export const TRUST_REPO_SCREEN_YES = TRUST_REPO_SCREEN.replace(' ❯ No, exit', '   No, exit').replace('   Yes, I trust', ' ❯ Yes, I trust')

// Claude Code 2.1.328, started with --add-dir (Nov 2026).
export const ADD_DIR_SCREEN = `────────────────────────────────────────────
 Adding a new directory:
 /Users/me/.afterhours/uploads
 This session hasn't worked here before. Is this a directory you created or one you trust?
 Claude Code'll be able to read, edit, and execute files here. Its skills, commands, and agents load and can run commands, and so can the git settings of its repository. Your answer holds for this
 session. Starting Claude Code in this directory and trusting it there lasts, and covers its whole repository or everything below it.
 Security guide
 ❯ No, exit
   Yes, add it
 Enter to confirm · Esc to cancel`

export const PLAN_SCREEN = `❯ Create a file hello.txt containing the word hi. Keep the plan to one line.
⏺ Updated plan
  ⎿  /plan to preview
────────────────────────────────────────────
 Ready to code?
 Here is Claude's plan:
╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌
 Create hello.txt in the repo root containing the word "hi".
╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌
────────────────────────────────────────────
 Claude has written up a plan and is ready to execute. Would you like to proceed?
 ❯ 1. Yes, and use auto mode
   2. Yes, manually approve edits
   3. Tell Claude what to change
      shift+tab to approve with this feedback
 ctrl+g to edit in VS Code · ~/.claude/plans/create-a-file-hello-txt-dreamy-bunny.md`

/** Claude Code's theme picker before a session starts (task #303, Nov 2026). */
export const THEME_SCREEN = ` To change this later, run /theme
     Auto (match terminal)
 ❯ ✔ Dark mode
     Light mode
     Dark mode (colorblind-friendly)
     Light mode (colorblind-friendly)
     Dark mode (ANSI colors only)
     Light mode (ANSI colors only)
 ╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌
  1  function greet() {
  2 -  console.log("Hello, World!");
  2 +  console.log("Hello, Claude!");
  3  }
 ╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌
  Syntax theme: Monokai Extended (ctrl+t to disable)
`

/** What held task #326 for four hours (Claude Code 2.1.34x, Dec 2026). */
export const CHROME_SCREEN = `${'─'.repeat(120)}
  Claude in Chrome extension detected
  Claude will use your Chrome browser by default — navigating sites, filling forms, and capturing screenshots in your existing session.
  This session is in Auto mode, which checks routine browser actions — you are only prompted when it is unsure. Turn browser tools off for future sessions with /chrome.
  ❯ No, keep browser tools off
    Yes, use my browser
  enter to confirm · n to keep browser tools off`

/** Numbered, with something written under each option. */
export const NUMBERED_SCREEN = `⏺ I'll set that up.
${'─'.repeat(60)}
 New MCP server found in .mcp.json: linear

 How should it start?

 ❯ 1. Only this session
      Asked again next time
   2. Every session in this project

 Enter to select · ↑/↓ to navigate · Esc to cancel`

export const CONTINUE_SCREEN = `${'─'.repeat(60)}
 Claude Code has been updated
 Notes for this version are at /release-notes
 Press Enter to continue…`

/** Claude Code 2.1.357: refusing the folder no longer ends it. */
export const ADD_DIR_SCREEN_357 = ADD_DIR_SCREEN.replace('No, exit', 'No, start without it')

/** As Claude Code 2.1.357 asks it (wording as seen; spacing approximate): the highlight isn't on the first option. */
export const API_KEY_SCREEN = `${'─'.repeat(60)}
  Detected a custom API key in your environment

  ANTHROPIC_API_KEY: sk-ant-...00000000000000000000

  Do you want to use this API key?

    1. Yes
  ❯ 2. No (recommended)

  Enter to confirm · Esc to cancel`

/** Claude's own permission prompt, "Yes" highlighted (seen when its hook didn't answer). */
export const PERMISSION_SCREEN = `${'─'.repeat(60)}
 Bash command

   rm -rf build
   Remove the build folder

 Do you want to proceed?
 ❯ 1. Yes
   2. No

 Esc to cancel · Tab to amend`
