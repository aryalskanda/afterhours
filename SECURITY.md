# Security

Afterhours runs Claude Code on your Mac while you're away, so it holds real power over your files. This page says what it can reach, what it never does, and how to report a problem.

## What it touches

| What | Why |
| --- | --- |
| `~/.afterhours` (mode 700) | Its settings, queue database, logs and the local token, and `cq` itself with, on a computer that had none, a tmux from the same release (both checked against its checksums). Your Telegram bot token is in `config.json` (mode 600), and in the copies `cq reset` saves in `backups`, until you delete those. |
| `127.0.0.1:7787` | The background service. It listens only on this Mac, and answers only to its own names (`127.0.0.1`, `localhost`), so a website can't reach it through your browser. Every call needs the token from `~/.afterhours/token`, except for whether it's running, and the page of `cq web`, which has keys of its own (below). |
| A private tmux server (`tmux -L afterhours`) | Where the tasks run. |
| Windows: the terminal host (`cq.exe term-host`) on `127.0.0.1`, a random port | Where the tasks run instead of tmux. It listens only on this PC, and every call needs the same token. |
| `~/.claude/sessions`, `~/.claude/projects` (read) | To list your chats and see usage-limit stops. |
| The inbox socket of a running Claude Code session | Only to post "continue" into a chat of yours after a usage limit, when Auto-continue is on. |
| Claude Code itself | Started for a few seconds, every hour and more often while something waits for a limit, to ask how much of your usage limits is left. No prompt is sent, so it uses none of them. It's Claude Code that asks Anthropic, with its own sign-in. |
| Your Claude Code processes | SIGTERM to a chat's process only when you take that chat over. Never SIGKILL. (Windows has no SIGTERM: there the process is ended.) |
| Git, in the folders you queue tasks for | To make a branch and worktree per task (when asked) and commit the task's work there. |
| `api.telegram.org` | Your bot. |
| `api.github.com`, `github.com` | To see every few hours whether a new version of Afterhours is out, and to get it when you update. Nothing about you or your tasks is sent. `CQ_NO_UPDATE_CHECK=1` for the background service stops the looking. |

Telegram and GitHub are the only outside services Afterhours talks to, besides Claude Code talking to Anthropic.

## What it never does

- Read, store or pass on your Claude credentials. Claude Code signs in as it always does.
- Use a limit reset of yours. It says that you have one, and opens claude.ai when you tap.
- Change the Claude Code binary, or your own `~/.claude/settings.json` (each task gets its own settings file).
- Open a port to the network, or accept commands from anyone but you: the Telegram account you paired and, at this computer, your terminal and the browser that `cq web` opened.
- Approve a permission request by itself. A request you don't answer is denied after 15 minutes.

## Things to know

- **Telegram bot chats aren't end-to-end encrypted.** Your prompts, plans, Claude's answers and your chats' titles pass through Telegram's servers.
- **On Windows**, `%USERPROFILE%\.afterhours` has no mode bits: it's protected as your user folder is (only you, administrators and the system can read it). Afterhours starts as a startup app of your account and needs no administrator rights.
- **`cq web`** opens a page that does what the bot does: it sends tasks, answers Claude's permission requests, types into its terminal, merges, pushes a pull request and changes settings. Treat a browser that has it open like your unlocked computer.
  - It's on `127.0.0.1` only. On a server you reach it through your own `ssh -L`: no port is opened.
  - `cq web` opens it with a key that works once, within ten minutes. For a week, that browser then has a cookie, which shows the page, and a second key, which is needed to have anything done. Browsers send a cookie to every port of `127.0.0.1`, so another program you open there can see it. The second key stays with this page.
  - It takes requests from the page itself only, so a website can't send one through your browser. What Claude or a file says is shown as text, and no script runs but the page's own. The token isn't in the page.
  - While the background service isn't running, `cq web` serves the page itself, on a random port of `127.0.0.1`. Then it only has the checks of `cq doctor` and commands to copy, and can't change anything.
  - If other people have accounts on your computer: while your browser opens the page, a program of theirs could read the link in the list of what's running, and use it before you. Your browser then says the link has been used. To shut out every browser at once, delete `~/.afterhours/token` while no task runs, and type `cq restart`.
- **Updating from your phone.** **Update now** in the bot or on the page of `cq web` replaces Afterhours with the newest release of this project, and with nothing else: nobody can name another address, or go back to an older version. The download is checked against the release's checksums and has to run once before it takes the old one's place. With **Auto-update** on (it's off at first) that happens without asking, so you rely on every release as it comes out.
- **Full Disk Access** goes to the small launcher (`~/.afterhours/bin/cq-launcher`), so tasks can work in folders like `~/Documents` while nobody is there to click "Allow".
- **The `yolo` mode** runs Claude Code with no permission checks. Use it only in folders where that is safe.

## Reporting a vulnerability

Please don't open a public issue. Email the maintainer with the steps to reproduce, the version (`cq --version`) and what you expected. You'll get a reply within a week. Fixes for security problems are released before anything else.
