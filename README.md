# Afterhours

**Line up Claude Code tasks from Telegram. They run on your computer, each project's one after another, while you're away, wait out usage limits, and message you only when they need you.**

Afterhours is a free, open-source task queue for [Claude Code](https://claude.com/claude-code) on **macOS, Linux and Windows**, from a laptop to a server in the cloud. You send a prompt to your own Telegram bot and tap buttons to choose the folder, mode, model and effort. Afterhours then runs the real Claude Code CLI on that computer. It:

- approves plans;
- sends permission requests and questions to your phone;
- carries on after a usage limit resets;
- keeps the computer awake while it works, and puts it to sleep when it's done;
- puts each new piece of work on its own git branch for you to review.

> Afterhours runs Claude Code with your own Claude sign-in and plan. It is not made by, affiliated with, or endorsed by Anthropic.

```
you  Add a dark mode toggle to the settings page
bot  New task
     │ Add a dark mode toggle to the settings page
     Folder: shop/web · Chat: new, on its own branch
     How: Plan first · Auto · Plan: Opus · Max · Work: Sonnet · Low
     [Folder] [Chat] [How] [Model] [When] [More]
     [Queue] [Discard]
you  taps Queue
bot  Queued #14 · Starting now.
bot  #14 started … Plan approved (Yes, and use auto mode)
bot  #14 hit the 5-hour limit · resets 3:30 PM · it continues on its own
bot  #14 done in 48m · 6 files changed, 212 insertions(+)
     On branch add-a-dark-mode-toggle
     [Follow up] [New task here] [Merge] [Pull request]
```

## What it adds to Claude Code

| | |
| --- | --- |
| **A queue across projects** | Each task has its own folder, mode, model and effort. Projects run side by side, and each project's tasks one after another. |
| **Unattended plans** | `plan` tasks plan first, then Afterhours approves the plan. `review` tasks send you the plan to approve or change. |
| **Limit-aware** | No new task starts while a 5-hour or weekly limit is active. The running task continues after the reset, even if the computer slept through it, and within minutes when you get the limit back early with a [limit reset](#limit-resets). When only one model is at its own limit (say Fable's weekly limit), the task carries on with another model at once, and other tasks aren't held up. |
| **Never stalls on you** | You get permission requests and questions on your phone. If you don't answer, the request is denied, or Claude uses its best judgment and lists its assumptions. |
| **Your checkout stays clean** | Each new conversation runs on its own branch in a git worktree, and its work is committed there for you to review and merge. |
| **Every chat, from your phone** | **💬 Chats** lists your recent chats from every project, VS Code ones included. Open one and type: your messages go into that same conversation. A chat in VS Code that hits a usage limit continues by itself at the reset, inside VS Code. |
| **Comes up with features itself** | A [chain reaction](#chain-reactions): Claude lists what it would add to a project, you pick, and it builds them one after another on one branch. If you don't answer, it goes ahead by itself: once, or on and on until you stop it. |
| **Your phone, your bot** | Afterhours talks to a Telegram bot you create, straight from your computer. No servers, accounts or open ports. |
| **Your browser, at the computer** | `cq web` opens [a page](#using-it-from-your-browser) that does what your phone does: send tasks, answer Claude, watch what runs, read what it changed, merge. It needs no bot. |

## Isn't this what the Claude app does?

Partly, and the Claude app is very good at what it does. **Remote Control** (`claude remote-control`, which the app shows as `claude rc`) lets you steer a Claude Code session that's running on your computer from your phone. **Cloud sessions** (Claude Code on the web) run on Anthropic's machines against a GitHub repo, so your computer can be off.

Afterhours is for something else: **lining up work on your own computer and walking away.** You pick any project folder from your phone, queue several tasks, and they run one after another, through plans, permission requests and usage limits, without you sitting at the computer or starting anything there first.

The question people ask most: *can I, straight from my phone, start Claude in a project folder where nothing is running?* With Remote Control, no: a `claude` process has to be running on the computer, in that folder, first (its server mode only opens sessions in the folder it was started in). With Afterhours, yes: it runs in the background as a service and starts Claude in whichever folder you pick.

| | Remote Control | Cloud sessions | Afterhours |
| --- | --- | --- | --- |
| **Where Claude runs** | Your computer | Anthropic's cloud VM | Your computer |
| **Start in any local folder from your phone, with nothing running there** | No: start `claude` in that folder first | Only GitHub repos (or an uploaded copy) | Yes |
| **A queue: task 2 starts when task 1 is done** | No | No (sessions run separately) | Yes, across projects, with order, hold, "after #N", schedules |
| **Plan approved without you** | No: a person approves the plan | No | Yes for **Plan first** tasks; **Plan, I approve** sends it to your phone |
| **Plan with one model and effort, work with another** | `opusplan` only (Opus plans, Sonnet works) | `opusplan` only | Any pair, each with its own effort (e.g. Opus · Max, then Sonnet · Low) |
| **After a usage limit** | You resume it at the terminal | Not documented | Waits for the reset (5-hour or weekly) and continues; nothing new starts meanwhile |
| **Your local files, `.env`, databases, local services** | Yes | Not by default (untracked files and local services aren't there) | Yes |
| **Permission requests and questions on your phone** | Yes | Yes | Yes (unanswered ones are denied, or Claude uses its judgment, after a timeout) |
| **Computer must stay on** | Yes | No | Yes (and it keeps the computer awake while there's work) |
| **Setup** | Built in | Built in | Install it, make a Telegram bot, tap Start |
| **Cost** | Your Claude plan | Your Claude plan (counts toward its limits) | Your Claude plan; Afterhours is free |

Use the **Claude app** to talk to one live session, or when the work is in a GitHub repo and your computer is off. Use **Afterhours** to hand off a list of tasks for your own machine: tonight's refactor in one project, then tests in another, then a fix that waits for the limit reset. They work together, too: every task Afterhours runs is an ordinary Claude Code conversation you can open in VS Code, the terminal or, with Remote Control, the Claude app.

This comparison is from Anthropic's docs for Claude Code 2.1 ([Remote Control](https://code.claude.com/docs/en/remote-control), [Claude Code on the web](https://code.claude.com/docs/en/claude-code-on-the-web), [models](https://code.claude.com/docs/en/model-config)). Those features change quickly, so check there for the latest.

## Install

You need three things before you start:

1. **A Claude account** with a Pro or Max plan (or an API key). Afterhours uses Claude Code with it, and installs Claude Code if you don't have it.
2. **Telegram** on your phone. You make a bot in it during setup (it takes a minute, and the setup tells you how).
3. **A computer that stays on**: a Mac, a Windows PC, a Linux machine or a cloud server. The tasks run there.

### Let Claude install it

Already have Claude Code on that computer, in a terminal or in the Claude desktop app (Code tab, **Local**)? Paste this, and Claude does the rest. It stops only for what needs you, and tells you exactly what to click:

```text
Install Afterhours on this computer for me. Download https://raw.githubusercontent.com/aryalskanda/afterhours/main/docs/install-with-claude.md with curl (curl.exe on Windows), read all of it, and follow it.
```

### Or install it yourself

Paste **one** line into a terminal. It installs what's missing, shows you what it's doing, and stops only for what needs you: signing in to Claude, making your bot and tapping **Start** (on a Mac, one switch too).

### macOS

Open **Terminal** (press ⌘Space, type "Terminal", press Enter) and paste:

```sh
curl -fsSL https://github.com/aryalskanda/afterhours/releases/latest/download/install.sh | sh
```

### Windows 10 or 11

Afterhours runs natively on Windows: no WSL, and no administrator rights. Open **PowerShell** or **Windows Terminal** and paste:

```powershell
irm https://github.com/aryalskanda/afterhours/releases/latest/download/install.ps1 | iex
```

It installs Git for Windows and Claude Code if they're missing (Windows may ask you to allow it), puts `cq` on your Path and runs `cq setup`. More in [docs/windows.md](docs/windows.md).

### Linux, and servers in the cloud

```sh
curl -fsSL https://github.com/aryalskanda/afterhours/releases/latest/download/install.sh | sh
```

Works on Ubuntu 22.04+, Debian 12+, Fedora, Arch, Amazon Linux 2023 and the like (x64 or arm64). For a server with no browser, see [docs/linux.md](docs/linux.md).

### What the installer does

1. Gets what's missing, so there's nothing to install first:
   - **tmux**, which runs the tasks, comes with Afterhours as one file in `~/.afterhours/bin`: no Homebrew, no `sudo`. If you have tmux, now or later, yours is used. (On Windows tasks run in Windows' own terminals, without tmux.)
   - **Git**. On a Mac, Apple's installer opens: click **Install**, and the rest goes on by itself when it's done. On Linux, your package manager installs it (`sudo` may ask for your password); where that's not possible, Afterhours works without it, and tasks change your files directly instead of on a branch. On Windows, `winget` installs it, or Git's own installer on a PC without `winget`.
2. Installs Claude Code with Anthropic's own installer if it isn't there, without asking either. What it installed in these two steps it notes down, so that [removing Afterhours](#updating-starting-over-and-uninstalling) can offer to remove that too.
3. Downloads Afterhours, checks it against the release's checksums, and puts `cq` on your PATH.
4. Starts it in the background, so it runs whenever you're signed in (a LaunchAgent on a Mac, a systemd service on Linux, a startup app on Windows).
5. Runs **`cq setup`**, which stops only for what needs you:
   - **signing in to Claude**, if you haven't: your browser opens for it, and setup goes on once you're signed in;
   - **Full Disk Access** (Mac only): it opens the right System Settings pane, with the path to add already copied. The Claude sessions Afterhours starts need it to work in folders like `~/Documents` while nobody is there to click "Allow". The permission goes to a tiny launcher that never changes, so updates keep it;
   - **your Telegram bot**: setup opens **BotFather** (Telegram's official bot for making bots) with `/newbot` already typed. Send it, pick a name and a username ending in "bot", and tap the token it sends back to copy it. Press Enter in the terminal and setup picks the token up from your clipboard (pasting works too). No Telegram app on the computer? Do this at [web.telegram.org](https://web.telegram.org);
   - **pairing**: setup opens your new bot and shows a QR code for your phone. Tap **Start**, and only you can use the bot.

   Don't want a bot, or not now? Type `skip` when it asks for the token, and use [your browser](#using-it-from-your-browser).

The rest it decides for you, and you can change it later:
- **The folder Claude works in** is the best one it finds: where you've used Claude Code, or a folder full of git projects. Your bot shows it as soon as it's paired, with **Change folder**. Later it's in **Settings → Project folders**, or in the Afterhours app.
- **New tasks** start with the recommended settings (Claude plans first, Sonnet, high effort, on its own git branch), which you change on any task from your phone. `cq setup --custom` lets you browse for the folder and choose these in the terminal instead.
- **To reach the computer from your phone at any time**, not only while tasks run, keep it plugged in and switch on **Always reachable** ([more](#stay-awake-and-sleep)).
- **A laptop** stays awake while tasks run. To keep it working with its lid closed too, switch on **Lid closed** in the bot, or run `cq awake lid on` (a Mac needs your password for it once).

Setup shows "Step 2 of 6" as it goes, so you can see the end. After it, you don't need commands: **everything else happens in Telegram** (the folders, the settings, sleeping the computer), or [in your browser](#using-it-from-your-browser) when you're at the computer: **`cq web`** opens it. If you do want the terminal, there's nothing to remember: that page also shows whether everything works, with the command that fixes what doesn't, and every handy command with a **Copy** button. Or type **`cq`** on its own for a short numbered menu (check everything, choose folders, connect Telegram again, update, restart, start over, remove it). Run `cq setup` again whenever you like; it is safe to repeat.

### From source

With [Bun](https://bun.sh):

```sh
git clone https://github.com/aryalskanda/afterhours && cd afterhours
bun install
bun src/cli/cq.ts setup
```

`cq setup` builds `cq` from the code, installs the background service and links `cq` into `~/.local/bin`. To update later, `git pull` and run `bun src/cli/cq.ts install`.

### Updating, starting over and uninstalling

- **Update:** when a new version is out, the bot tells you. Tap **Update now**, there or in its **Settings**. Afterhours downloads the new version, checks it, tries it out and restarts into it; running tasks carry on. Then a message says what's new. At the computer, `cq update` does the same.
- **Update by itself:** turn on **Auto-update** in **Settings**. New versions then go in when nothing runs or waits, and a message says so afterwards.
- **From Homebrew, or built from the code,** it can't replace itself. The bot says what to run on the computer instead: `brew upgrade afterhours`, or the lines above.
- **Start over:** `cq reset`, for a setup that's broken, or just a clean start. It ends the tasks, clears the queue, the history and the settings, and runs `cq setup` again. A copy is saved first, in `~/.afterhours/backups`, and you can keep your Telegram bot.
- **Stop it:** `cq uninstall` stops it and removes it from login items. Your queue and settings stay in `~/.afterhours`, for when you install it again.
- **Remove everything:** `cq uninstall --all`. It lists all that Afterhours left on this computer, and removes it. Then it asks, one by one, whether what the installer added (tmux, Git or Claude Code, say) goes too: something else of yours may need it by now.

`cq reset` and `cq uninstall --all` first show which tasks they end and which branches you haven't merged, and do nothing until you say yes. Your projects stay as they are, with the branches in them, and so do Claude's chats.

## Using it from Telegram

The bot is plain words and buttons that stay where they are. Nothing opens a screen of its own that needs a Back.

**Send a prompt.** The bot answers with a task card, already set to your last choices. Each line of the card has a button under it. Tap **Queue**, or change something first: a button opens its choices on the card, above the buttons, and tapping it again closes them. A ✓ marks what's chosen, and • marks what's open.

```
New task
│ Add a dark mode toggle to the settings page
Folder: web
Chat: new, on its own branch
How: Plan first · Auto
Plan: Opus · Max
Work: Sonnet · Low
Starts: now

[ Folder ] [ Chat ] [ How  ]
[ Model  ] [ When ] [ More ]
[     Queue     ] [ Discard ]
```

| Button | What it does |
| --- | --- |
| **Folder** | Your recent folders by number, or **Browse** your code folders (a number marked `›` opens that folder, one without picks it; **Use this folder** picks the one shown) or **Search** by part of a name (`api`, `shop web`). `(git)` marks git repos. |
| **Chat** | Which conversation: **New chat** (**Name it**, or Claude does), **Last chat** (the last Afterhours chat in that folder; the card says which one that is), or one of the folder's recent chats from anywhere, VS Code and the terminal included. **Own branch: on/off** runs a new chat on its own branch or in your checkout. For a chat that's open in VS Code or a terminal, **Take over: on** closes it there when the task starts; off, the task waits until you close it ([more](#continue-a-vs-code-chat-from-your-phone)). |
| **How** | How it goes about it: **Plan first** (Afterhours approves the plan), **Plan, I approve**, **Just do it** (no plan), **Only answer** (Claude reads and answers, and changes nothing). What it may do without asking: **Auto**, **Accept edits**, **No prompts**. So "plan, then no prompts" is two taps. |
| **Model** | The model and the effort. Tap a kind (**Opus**, **Sonnet**…) and its versions show under it (**5.6**, **5.5**, **5**…): all the ones Claude Code offers this account, so a new one shows up on its own within the hour, with no update. The kind itself is Claude Code's current version and moves on when a new one comes; an older version you pick stays that one. On a computer where nobody has signed in to Claude yet, only the kinds show; the versions come with the sign-in. With a plan, **Plan** and **Work** pick which side you're setting: plan with Opus at Max, then tap **Work** and set Sonnet at Low. Both show on the card ([more](#plan-with-one-model-work-with-another)). |
| **When** | **Now**, **Next** (before everything waiting), **At the reset** of the 5-hour limit, **In an hour**, **Tonight** (23:00), **Morning** (07:00), **Type a time** (`23:00`, `11pm`, `in 2h`, `tomorrow 9am`), **Every day at…** a time, or after one of the tasks ahead (by number) has finished well. |
| **More** | A **time limit** (30m to 4h). |
| **Screenshots and files** | Tap 📎 in Telegram and send them, one or several at once, before or after the prompt (a caption becomes the prompt). They go on the task card you have open, or a new one; the card shows how many are attached and has **📎 Remove**. They're kept on the computer and Claude is told to look at them. Up to 10, 5 MB each. |

When the bot asks you to type something (a time, a folder name, an answer), the text box opens as a reply with a hint in it. After you type, the card comes down to where you are and the old one goes.

The keys under the text box:

```
[ New task ] [ Status ] [ Queue ]
[ Tasks    ] [ Chats  ] [ Mac   ]
[ Settings ] [ Help ]
```

- **New task**: the card opens on Folder; then send the prompt.
- **Status**: what's running and what it last did, anything waiting on you (with **Allow** / **Deny** right there), what's next, your 5-hour and weekly usage as bars, a [limit reset](#limit-resets) you haven't used, and **Pause** / **Resume**. Each running task has **Screen**, **Stop** (or **Continue**) and **Kill**. A task that has answered but stays open for background commands it started (a dev server, a watcher) says so, with what they are and when it ends by itself at the latest (10 minutes; 30 for subagents and for a build that's still at work). When only idle servers are left, it ends after 2 minutes. **Finish now** (or `/finish`) ends it as done, with its answer, instead of killing it.
- **Queue**: the waiting tasks by number. Tap a number and that task's buttons show under the numbers: **Move up**, **Move down**, **Run next**, **Hold** / **Release**, **Change** (anything about it: prompt, how, models, efforts, when it starts, time limit, then **Save**; the task doesn't start while you change it, until you tap **Save** or **Cancel**, or 15 minutes without a tap) and **Remove**. They stay with the task as it moves. **Clear** empties the queue.
- **Tasks**: finished tasks, with **Search**. A number opens one: follow up, new task in its folder, merge, pull request, discard.
- **Chats**: your recent chats from every project, newest first. Open one to see your last prompt and Claude's last reply, then **Write here**: everything you type goes into that chat until you tap **Leave chat** (the first key, while you're in a chat). Photos, screenshots and files go in too, with their caption as the message; an album goes in as one message. **Rename** gives a chat another name, in Claude Code too.
- **Mac** (**PC** or **Computer** elsewhere): stay awake and sleep, [below](#stay-awake-and-sleep).
- **Settings**: how much the bot messages you (all, important, or off), whether it watches your other chats for usage limits and continues them by itself, how [chain reactions](#chain-reactions) go about it, rescanning your folders, and [updating Afterhours](#updating-starting-over-and-uninstalling).

**Messages from the bot come with buttons.** A list (folders, chats, a question's options) is numbered in the message, every line in full, and its buttons are only the numbers, so nothing is cut off:

| Message | Buttons |
| --- | --- |
| Claude wants permission | **Allow**, **Deny**, and Claude Code's own "stop asking" rules as numbers to tap (allow this and never ask again for that command, say). Denied automatically after 15 minutes. |
| Claude's terminal shows a menu | What it says, and a button per option ("use my browser?", "add this folder?", "press Enter to continue"). Your tap is picked in the terminal with the arrows and Enter. After 15 minutes the highlighted option is picked and you're told; one that would trust a folder, give access or end Claude is never picked for you: the task pauses, and the buttons still work. **Screen & keys** opens the terminal itself. |
| Claude asks a question | One question at a time, every option numbered and written out in full. Tap its number; where several apply, tick them and tap **Done**; or **Type an answer**. **Back** goes to the previous question. After 15 minutes Claude decides itself. |
| A plan for review | The whole plan, formatted, then **Approve**, **Ask for changes**, **Approve, then accept edits**, **Approve, then no prompts** |
| A task hit a usage limit | **Screen**, **Continue now** (try before the reset, e.g. after buying extra usage), **Kill**, and the way to your [limit resets](#limit-resets) |
| You have a [limit reset](#limit-resets) you haven't used | **Use it on claude.ai** |
| A task paused or failed | **Screen**, **Continue** (or **Retry**), **Kill** |
| A task's chat is open in VS Code | **Take over**, **Use a copy**, **Kill** |
| Your chat in VS Code hit a usage limit | **Don't continue**, **Continue here instead**, **Follow up…** |
| A [chain reaction](#chain-reactions) has a list of ideas | Every idea by number, to tick the ones you want, then **Start the picked**; or **Start all**, **Other ideas**, **Steer**, **Stop** |
| A task is done | Claude's final answer, formatted and in full (a few messages, or a file when it's very long), then **Follow up** (the next prompt for the same conversation) and **New task here** (a fresh one in its folder). On its own branch: **Merge**, **Pull request** and **Discard branch**. |
| A new version of Afterhours is out | **Update now**. If it doesn't go in, you're told why, with **Try again**; the version you had goes on. |

A task's screen (**Screen**, or `/peek`) has **Type** (type into it) and **Keys**, which opens a keypad on the screen itself (1, 2, 3, Enter, Esc, Tab, arrows) for a screen Afterhours can't answer; the screen shows again after each key.

**Kill**, **Sleep now**, **Clear**, **Remove**, **Discard branch**, **Pull request** and **Keep** ask twice, on the button itself: the first tap turns it into **Yes, kill #12** (or the like), where it was, and the second does it.

Keeping it tidy:

- Each task has one card. It's edited as the task goes on: started, plan approved (**Full plan** shows it all), done. Its buttons go away when the task ends.
- News that needs nothing from you arrives silently: started, plan approved, resumed, queue empty. Your phone only buzzes when something needs you or a task ends.
- A request answered somewhere else (the terminal, another device) or timed out loses its buttons, with a line saying what happened.
- Claude's Markdown shows as formatting (headings, bold, code, lists, tables), not as `##` and `**`.

If Telegram can't be reached, messages wait on the computer and arrive in order once it can.

Commands in the menu: `/new /status /queue /tasks /chats /mac /sleep /settings /account /today /chain /playbooks /kill /finish /peek /pause /resume /leave /cancel /help`. Typing `q myapp plan opus max>low: …` fills in a card too.

## Using it from your browser

At the computer, type `cq web`. A page opens in your browser that does what your phone does, and keeps itself up to date. It needs no Telegram bot and no app, and only this computer can reach it.

- **Tasks**: what needs you comes first (permissions, questions, plans, menus in Claude's terminal), and the tab's title counts it. Under it you send a new task: the prompt, screenshots and files (paste them, drop them, or **Attach files**), the folder, and everything a task card in the bot has: a name for a new conversation, or one to go on with (the last one says so; **Another one…** searches every conversation you have, in any folder), which you can rename there too. Then what runs, with **Stop**, **Continue** and **Kill** (open one to see its screen, type into it, press keys and **Rename** its conversation); what waits, to reorder, hold, change or remove; and your usage limits, with a [limit reset](#limit-resets) you haven't used.
- **Finished**: every task that's over, with search. Open one for Claude's answer, what it changed file by file, **Merge**, **Open a pull request**, **Discard** and a follow-up.
- **Settings**: what new tasks start with, project folders, what chats and branches are called, when an uncontrolled chain reaction ends, staying awake and sleep, your Claude account, and updating Afterhours.
- **Commands**: whether everything works, the command that fixes what doesn't, and every handy command to copy, for setting up and removing it too.

When Afterhours isn't running, `cq web` still opens the last part, so it can help you get it going again.

The link in the terminal works once, in one browser, for 10 minutes; that browser then has the page for a week. For another browser, type `cq web` again. On a server without a screen it prints the `ssh -L` line that opens the page on your own computer. [Who can use the page, and what keeps others out](SECURITY.md#things-to-know).

To start a [chain reaction](#chain-reactions), run a [playbook](#playbooks) or open your other chats, use the bot. A chain reaction that's under way does show on the page: what it asks you, with its buttons, and **Steer**.

## Continue a VS Code chat from your phone

Your phone sees every chat: **Chats** lists them all, and the same conversation carries on wherever it lives.

- **Write into any chat.** Open it in **Chats** and tap **Write here**. Then everything you type goes into that conversation, in the order you sent it:
  - The queue is running it → typed straight in, and Claude reads it when its current step ends.
  - It's not open anywhere → the queue resumes it with your message.
  - It's open in VS Code or a terminal → the queue takes it over: closes it there and continues it, so your message counts as yours and permission requests come to your phone. When it's done, the chat opens in VS Code again (if VS Code is running).
- **A usage limit hit in VS Code continues by itself.** Within about 30 seconds you get **⏸ Your chat in VS Code hit the 5-hour limit · resets 4:55 AM**. At the reset:
  - If it already runs again (Claude Code continued it, or you did), nothing happens.
  - If it's still open and waiting, Afterhours tells it to continue through Claude Code's messaging between sessions. VS Code stays live, and you see it carry on there. Claude sees the message as coming from another session working on your behalf.
  - If it hasn't started 2 minutes later, or the chat was closed, the queue continues it instead.
  - **Don't continue** and **Continue here instead** are on the message. **Auto-continue** in **Settings** turns it off.
- **Taking a chat over is careful.** Afterhours only closes a chat when you asked (or wrote into it), only while it's idle, and only in a window that was already open then. If the window doesn't close, or opens the chat again, the task stops and asks you. It never closes anything twice.
- **Remote Control**, Anthropic's own feature, lets you type into a live chat from the Claude app: run `/remote-control` in it (or `claude remote-control` in a terminal), or in VS Code turn on *Enable Remote Control for all sessions*. Afterhours works alongside it ([how they differ](#isnt-this-what-the-claude-app-does)).

## Playbooks

A playbook is a list of prompts saved under a name, to queue all at once: say *Release* = run the tests in one project, update the changelog in another, then write the release notes. Each step has its own folder, model, effort and plan setting.

- **Order:** every step is queued at once, and each starts only after the one before it has finished well. If a step fails or is cancelled, the steps after it don't start (you're told which). Other tasks can still run in between.
- **Conversations:** a step continues its folder's last conversation, so two steps in one folder share it. Put `new` in a step's options for a fresh one.
- **Folders are checked first:** a folder that's gone, or that the device asking may not use, stops the whole run before anything is queued.
- **Where they live:** on the machine, so Telegram and every paired device see the same playbooks.

**From Telegram**, write a step per line after `/playbook <name>`, the way you'd write a task (folder, then options, then a colon and the prompt):

```
/playbook Release
shop sonnet high auto: Run the tests and fix what fails
web haiku low: Update the changelog
opus max plan: Write the release notes
```

- The folder is an alias, a path, or a folder's name; a line without one uses the step before's folder.
- Options are the same as for a task: a model (`opus`, `sonnet`, `haiku`…), an effort (`low` … `max`), `plan`, `review`, `auto`, `ask`, `new` for a fresh conversation.
- A line the bot can't read is named in its reply, and nothing is saved. Sending `/playbook Release` again with new lines replaces it.
- `/playbooks` lists them with **Run** (tap twice) and **Show**; `/playbook Release` on its own shows that one, with **Run** and **Delete**.

## Chain reactions

A chain reaction comes up with the features itself. Claude looks through a project and comes back with a numbered list of what it would add. You pick the ones you want, and each is built by a task of its own, one after another. If you don't answer, it goes ahead by itself.

| | Controlled | Uncontrolled |
| --- | --- | --- |
| Lists | One | A new one whenever the last is done |
| You pick some | Those are built | Those are built, then it looks for new ideas |
| You don't answer | **All** of them are built | The **first** is built. Meanwhile it asks about the next one; with no answer that one is built too, and so on |
| It ends | When its list is done | When you stop it, when three features in a row fail, or once as much of your weekly limit is left as you want to keep |

**From Telegram**, `/chain` opens a card: the folder, **Controlled** or **Uncontrolled**, and what to look for (anything, UI, new features, bugs and tests, or speed, with your own words added if you like). Screenshots and files you send there go with it. Then **Start**.

- **The list** has every idea with why it's worth it. Tap the numbers you want, then **Start the picked**; or **Start all**, or **Other ideas** for a new list. It says when it goes ahead without you.
- **The next one**, when you didn't pick: **Go ahead**, **Skip it** or **Pick from the list**, while the one before is being built.
- **Steer** tells it something while it runs: type what it should keep in mind ("good so far, now more for phones"), or send a screenshot or a file. While it looks for ideas it hears that at once. Otherwise it counts for the next list, and you can take it back until then; a controlled one makes one more list for it.
- **What to look for** changes the direction as a whole, from the next list on.
- **Stop** asks how: **After this one**, or **Stop now**, which drops what the current feature hasn't finished. The ones before it stay.
- Once it's over: **Merge all**, **Pull request** or **Throw them all away**.

How it works:

- **One branch, one commit per feature.** They're built in one worktree, each on top of the one before, and your checkout stays as you left it. Merge while it runs if you like: what's finished goes in, and it carries on from there. After a pull request, what follows goes on a new branch. In a folder that isn't a git repo, it works in the folder itself.
- **Your own tasks go first.** The next feature is only queued when the one before is done. One chain reaction runs per project at a time.
- **Usage limits don't end it.** It waits for the reset and goes on, so an uncontrolled one keeps using your plan until you stop it. To keep some of the week for yourself, set **Weekly limit** below: at that point it finishes the feature it's building, then ends. The computer stays awake for it, as it does for the queue. While the queue is paused, the time to answer stands still too.
- **A feature that fails doesn't stop the rest.** It's marked, its unfinished changes are dropped (you can still see them in that task), and the next one starts. A task that's paused on something only you can settle is given up after a while in the same way, unless you paused it yourself or it asks whether to trust the folder: those wait for you.

**Settings → Chain reactions** counts for all of them:

| Setting | Choices | At first |
| --- | --- | --- |
| Wait for your answer | Don't wait, 5, 10, 15, 30 or 60 minutes | 10 minutes |
| Features | **Plan first** (the plan is approved by itself) or **Auto** (straight to work) | Plan first |
| Ideas | **Plan**: it only reads the project. **Auto**: it may also run the app and try it, never in your checkout | Plan |
| Ideas in a list | As many as it finds (12 at most), or at most 3, 5 or 10 | As many as it finds |
| Model and effort | Any, set separately for ideas and for features | Your task defaults |
| Weekly limit | An uncontrolled one **goes on**, or ends once 5, 10, 20, 30 or 50% of it is left, or another number you type | Goes on |

From the terminal, `cq chain myapp ui: calmer colours` starts one, `cq chain forever myapp` starts an uncontrolled one, `cq chain steer now more for phones` steers it, and `cq chain` shows where it stands ([all of them](#text-commands)).

## Limit resets

Claude sometimes gives an account a [limit reset](https://support.claude.com/en/articles/17007452-what-is-a-limit-reset): used on claude.ai, it gives you a usage limit back at once, and unused it's gone after a while.

- **You hear of one you haven't used:** a message when it turns up and another in its last day, and it stays in **Status**, in the Today digest, on the page of `cq web` and in the apps until it's used or gone. **Use it on claude.ai** opens the page it's on (**Settings → Usage**). Afterhours never uses it for you.
- **Then everything goes on by itself.** While something waits for a limit, Afterhours asks Claude Code every few minutes how much is left. Once there's room again, the tasks and chats that waited continue, whatever time they were given before, and you're told.
- **You also hear when the weekly limit starts over**, on its day or early.

Claude Code only names a limit reset at some moments, when a task stops at a limit say. So Afterhours can miss one: at a limit it always offers the way to claude.ai, to look there yourself.

## The Today digest

Every evening (9 PM unless you change it) the bot sends one short message:

- how many tasks finished, failed and wait on you, and how many open pull requests there are;
- how much of the 5-hour and weekly limits is left, and any [limit reset](#limit-resets) you haven't used;
- each failed task with **Retry** and **Open**, each one waiting on you with **Open**, and each open pull request a task opened with **Merge** (tap twice) and **Open**;
- what finished, in one line.

`/today` sends it any time. Change the time, or turn it off, in **Settings → Today digest**. If the computer was asleep at that time, it sends the digest when it wakes, the same evening. Open pull requests are found in what tasks said when they ended and checked with GitHub's `gh`, so they're listed when `gh` is installed and signed in.

## Run tasks side by side

Tasks in different projects run at the same time. Tasks in one project run one after another, in the order of the queue, so each builds on the last. There's nothing to set, and no maximum:

- **One project** is one git repository, or one folder with everything inside it.
- **A task that depends on another project's** waits for it if you say so: **Starts → After a task** in the app, the bot or `cq web`. [Playbooks](#playbooks) keep their order across projects too.
- **A task that only answers** changes no files, so it runs beside anything, except a task in its own conversation.

A waiting task says which one it's after ("after #12"), and tasks in other projects pass it. They share your usage limit: when one hits it, nothing new starts until the reset, and each running task continues then. With several running, **stop**, **kill**, **say**, **peek** and the bot's buttons name the task (`stop #14`, or its number in the list).

## Stalled tasks

A task that stops moving says so in Telegram, with **Retry**, **Kill** and **View log**, and the last lines its terminal printed (Claude's errors show there):

- **Didn't start:** Claude Code hasn't taken the prompt 90 seconds after it was started (an MCP server that won't start, or a screen that isn't a menu: those come to you as buttons). The task is paused.
- **No events:** nothing has happened for 10 minutes while it works, and it isn't waiting on you, a usage limit or its background commands. It keeps going (a long install is quiet too), and the mark clears as soon as it moves.

**Retry** continues a paused task, or starts a stalled one again in the same conversation, told to continue. **View log** shows what Afterhours wrote about the task and its terminal's last lines. A stalled task also shows in the Today digest, under waiting on you.

## Kill a stuck task

A task can get stuck: waiting for a chat that's open in VS Code, at a screen nobody can answer, or silent. **Kill** ends it now, from the bot (**Kill**, `/kill`) or the terminal (`cq kill [#]`):

- Claude and everything it started stop: the task's window, then every process under it (a dev server, a long command). Whatever ignores the polite signal gets a firm one after 2 seconds.
- Whatever the task waited on from you is settled, and a chat it took over from VS Code goes back there.
- The task ends as *Killed by* the device that did it. It doesn't come back by itself, even if it was just starting.
- The queue moves on.

**Stop** is gentler: it presses Escape and pauses the task, which **Continue** picks up again.

## The queue

In the bot, **Queue** lists every waiting task by number: tap one, then **Move up** / **Move down** move it, **Run next** puts it first, **Hold** keeps it in its place (it doesn't start until you tap **Release**), **Change** changes it, **Remove** removes it, and **Clear** empties the queue (both ask twice). From the terminal: `top`, `rm`, `hold`, `release`, `clear`.

## Plan with one model, work with another

A task that plans first can plan with one model and carry the plan out with another: Opus to think it through, Sonnet (or Haiku) to do the work. Once the plan is approved, by Afterhours or by you, the planner's session closes and the same conversation resumes on the work model, in the task's mode, told to carry the plan out. The plan is already in the conversation, so nothing is lost. The effort can differ the same way: plan at Max, work at Low. In the bot, pick **Plan first** in **How**, then in **Model** set the plan, tap **Work** and set the work; in text, `q myapp plan opus>sonnet max>low: …`, or `default opus>sonnet`.

## Stay awake, and sleep

Nothing extra to install: Afterhours uses what each system already has.

- **While tasks run, the computer stays awake** (on by default; `cq awake off` to turn it off). A Mac uses `caffeinate`, Linux uses a `systemd-inhibit` lock and the desktop's own, and Windows uses its own power API. When the work is done, the computer sleeps as usual.
- **Always reachable** (off by default): the computer stays awake whenever it's plugged in, tasks or not and lid closed or not, so your phone can reach it at any time. Turn it on with **Always reachable** under **Mac** (**PC**, **Computer**) in the bot, in the app's **This Mac** (**This PC**, **This computer**) or in `cq web`, with `cq awake always on`, or with the text command `awake always`. On battery it sleeps as usual, so a laptop in a bag doesn't run flat. The screen still turns off and locks (on Xfce it may stay on).
  - **Mac:** it works at once with the lid open. For a closed lid, run `cq awake always on` at the Mac: it asks for your password once.
  - **Linux:** a closed lid is covered too, with no password. It works while you're logged in; a locked screen is fine. At the login screen, after a restart say, Linux lets nobody hold off sleep: `cq awake always on` offers to allow it there too, which takes your password once.
  - **Windows:** no password. The power plan's "When I close the lid" is **Do nothing** while it's plugged in, and put back when it isn't.
- **With the lid closed too** (laptops): `cq awake lid on`, or **Lid closed** under **Mac** in the bot.
  - **Mac:** it turns sleep off while tasks run and back on after (and when the battery drops below 20%). That takes your password **once**, to allow exactly two `pmset` commands and nothing else.
  - **Linux:** the same lock also holds off the lid switch, which is all it takes on GNOME (Ubuntu's and Fedora's too). KDE, Xfce, Cinnamon and MATE handle the lid themselves, so their own setting for it changes while tasks run, and is put back after (also below 20% battery). None of that takes a password. On LXQt, set it to do nothing yourself in its power settings; `cq awake` says when that's needed. `cq awake lid on` also offers to make it work at the login screen, where Linux doesn't allow it otherwise: that takes your password **once**, for a rule that lets your account hold off sleep and the lid switch, and put the computer to sleep, and nothing else. `cq uninstall --all` removes it.
  - **Windows:** while tasks run, the power plan's "When I close the lid" is set to **Do nothing**, and put back afterwards (also below 20% battery). No password or administrator rights. If a managed PC doesn't allow it, `cq awake lid on` says so; set **Do nothing** by hand in Control Panel → Power Options → "Choose what closing the lid does".
- **Stay awake for a while, tasks or not** (for a task set for later, or to reach the computer): **Awake 1h**, **Awake 4h** or **Awake 12h** under **Mac** in the bot (tap the ticked one again to stop), or the text commands `awake 2h`, `awake 30m`, `awake stop`. At most a day at a time; then it sleeps as usual. With **Lid closed** on, it stays awake with the lid closed too.
- **Sleep now, or when the queue is done:** **Sleep now** (it asks twice, on the button) and **Sleep when done** under **Mac** in the bot, `/sleep`, or the text commands `sleep`, `sleep done`, `sleep cancel`. Sleeping says so first, then goes a few seconds later so the message reaches you. "When done" waits for nothing to be running, a quiet minute, and nobody at the computer for 5 minutes. Then the switch turns itself off. Sleeping, now or when done, ends staying awake for a while, and staying awake for a while turns sleeping when done off: the last one you asked for wins.
- A running task pauses while the computer sleeps, and continues when it wakes. The phone can't wake it: open the lid or press a key.
- **Sign in to Claude from your phone.** A Claude login ends by itself after some weeks. Three days before, you get a message; and when it has ended, one that says **Claude is signed out**, with **Sign in**. Afterhours starts Claude Code's sign-in on the computer and sends you the link. Sign in there, and the page shows a code: send it back (all of it, with the `#` in the middle). A code Claude doesn't take gets you a new link. Meanwhile tasks wait instead of failing, and they go on by themselves, in the same conversations, once you're signed in, also when you sign in at the computer (`claude auth login`). You can still send tasks while it's signed out: the card, **Queue** and `cq web` say they start once you sign in. A sign-in replaces a `CLAUDE_CODE_OAUTH_TOKEN` the computer had: Afterhours stops using that one.
- **Switch the Claude account** the same way: **Settings → Claude account → Switch account** (or `/account`). One account at a time: the new one replaces the old once you're signed in, and if you give up (or 15 minutes pass), the old one stays. A task that's working finishes first (the queue waits). Your chats stay on the computer either way.
- **Back online by itself** (on by default; `cq network reconnect off`, or **Reconnect Wi-Fi** under **Mac** in the bot). When the Wi-Fi or a phone's hotspot drops for a minute, Afterhours turns the Wi-Fi off and on, so the system rejoins the network it knows best. If that doesn't do it, it tries your saved networks one by one (`cq network prefer "My Phone"` puts one first). It never does this while someone is using the computer, or on a cable. Once it's back, the bot tells you when it dropped and what brought it back. Tasks keep running meanwhile; only messages wait. No password: it uses the networks the system has saved (on Windows it only joins saved networks).

## What happens to a task

1. **Start.** For a new conversation on its own branch, Afterhours makes a git worktree under `<repo>/.claude/worktrees/` on a new branch named after the task ([names](#names)). Outside a git repo, the task runs in the folder itself. Claude Code then starts with the task's model, effort and mode.
2. **Plan.** For `plan` tasks, Afterhours approves the plan when Claude presents it and sends you a copy.
3. **Permissions and questions** reach you as 🔐 and ❓. No answer means "denied, find another way" or "use your best judgment and list your assumptions".
4. **Usage limits.** Claude Code's own auto-continue resumes at the reset. If it doesn't, Afterhours types `continue` a few minutes later. If that doesn't take either, it restarts the session. When the limit is back early, Afterhours sees that within minutes and does the same.
5. **End of turn.** The task is done when Claude finishes with no background work still running. Afterhours waits for subagents, and up to 10 minutes for background commands (30 for one that's still at work, 2 when only idle servers are left: a dev server never finishes). A turn that Claude cut short because the usage limit was reached doesn't count as done: the task goes on after the reset, and the next one waits for it. It then:
   - commits the work on the task's branch;
   - sends ✅ with a `git diff` summary;
   - starts the next task.
6. **Problems.** A crash, an unexpected screen, or 20 minutes of silence pauses the queue and sends you the last lines of the screen.

**Several tasks in one project don't conflict.** A new task on its own branch starts from the branch of the last finished task in that project that you haven't merged, sent as a pull request or thrown away, so each one builds on the one before. Their branches form one line: **Merge** or **Pull request** on the newest task (the button says **Merge #13–#15**) brings in all of them, one commit per task, with no conflicts, whether or not they depend on each other. Merging an earlier one alone works too. A task others build on can't be thrown away until they're settled. While one task works on its own branch in a project, the next one for that project waits for it (other projects go ahead). `cq stack off` starts every task from your checkout instead, and then tasks on branches of their own run side by side in one project too.

Follow-ups continue in the same worktree and branch. Review a branch with `git log -p main..add-a-dark-mode-toggle`. Merge it with `git merge`. When you're done with it, remove it with `git worktree remove .claude/worktrees/add-a-dark-mode-toggle && git branch -D add-a-dark-mode-toggle`.

### Names

Chats, branches, commits, merges and pull requests look as if you had worked with Claude Code yourself: nothing in them says Afterhours. Commits and pull requests end with Claude Code's own attribution line, or without it, as the [`attribution`](https://code.claude.com/docs/en/settings) in your Claude settings says.

Each computer has two settings for it, under **Settings → Names** in the bot, in `cq web`, on the computer's page in the app, and as commands. They go for new tasks; branches and commits that exist keep their names.

- **A label**, off at first, to tell Afterhours' work from your own. `cq label on` puts "Afterhours" in front, `cq label AH` your own word or emoji, and `cq label off` nothing.
- **How branches are named**, for a convention your company has: `cq branches 'feature/{words}'`. `{words}` is the task, `{user}` your git name, and `{ticket}` an ID like `ABC-123` from the prompt (left out when there is none). `cq branches off` goes back to the usual.

| | Usual | With the label "Afterhours" |
| --- | --- | --- |
| Chat | Claude Code's own title | `Afterhours: Add a dark mode toggle` |
| Branch | `add-a-dark-mode-toggle` | `afterhours/14-add-a-dark-mode-toggle` |
| Commit | `Add a dark mode toggle` | `Afterhours #14: Add a dark mode toggle` |
| Merge | `Merge branch 'add-a-dark-mode-toggle'` | `Merge Afterhours #14: Add a dark mode toggle` |

A form for branches goes before the label. When a name is taken, here or on a remote, the branch gets more of the task's words, then a number.

This keeps the name out of what you share. It doesn't hide the program on the computer itself: `~/.afterhours`, its service and its connection to the relay are there to see, and so are the marks in a repo's own `.git` folder by which it knows its branches. Those are never pushed.

### Watching and taking over

- `cq attach` shows the running task live, read-only. Detach with `Ctrl-b d` (on Windows, `Ctrl-C`).
- Finished tasks are ordinary Claude Code conversations, with the name you gave them or the one Claude did, so you can pick one up in VS Code or the terminal.
- **Don't** open a conversation elsewhere while Afterhours is running it: two Claude processes writing one conversation will fork it. If the conversation a task needs is already open elsewhere, Afterhours waits until you close it. You can also tap **Take over** (close it there and continue here) or **Use a copy**.

## The `cq` command

| Command | What it does |
| --- | --- |
| `cq setup` | Guided setup (safe to run again) |
| `cq web` | Open Afterhours [in your browser](#using-it-from-your-browser): tasks, answers and settings, whether everything works, what fixes what doesn't, and every handy command to copy. When Afterhours isn't running, this starts it; if that fails, it says why, and the page has the checks and the commands. On a server without a screen it prints the address and the `ssh -L` line that opens it on your own computer |
| `cq doctor` | Check Claude Code, tmux and Git (Git Bash and the terminal host on Windows), the background service, Full Disk Access (Mac) and Telegram |
| `cq telegram <token>` · `cq telegram off` | Connect a different bot · stop using Telegram |
| `cq` (on its own) | A short numbered menu of what people do after setup |
| `cq folders` · `cq folders add\|remove <path>` | The project folders the bot searches · add or remove one (the bot does it too: **Settings → Project folders**) |
| `cq awake` · `cq awake on\|off` · `cq awake lid on\|off` | Whether the computer stays awake while tasks run · turn that on or off · with the lid closed too |
| `cq awake always on\|off` | Stay awake whenever it's plugged in, tasks or not, so your phone can always reach it |
| `cq restart` · `cq logs [-f]` · `cq attach` | Restart the background service · its log · watch the running task |
| `cq install` · `cq daemon` | Install the background service again · run Afterhours in this terminal instead |
| `cq update` · `cq --version` | Update to the latest release · the version you have. When a newer release is out, Afterhours tells you once on Telegram, with **Update now**, and shows a line in `cq` and `cq doctor`. It checks GitHub every few hours (set `CQ_NO_UPDATE_CHECK=1` for the daemon to stop; it then doesn't update by itself either) |
| `cq report` | Write a support file to your Desktop. It holds no prompts, code or tokens; read it before you send it. |
| `cq reset` | Start over: end the tasks, clear the queue, history and settings after saving a copy, and run `cq setup` again. You can keep the Telegram bot |
| `cq uninstall` | Stop it and remove it from login items (keeps `~/.afterhours`) |
| `cq uninstall --all` | Remove everything Afterhours left on this computer. It lists what goes and asks first, then offers to remove what the installer added |

### Text commands

In a terminal, the queue takes text commands as `cq <command>`; tasks default to the current folder. Typing `q …` to the bot fills in a card the same way.

```
q <prompt>                                   queue with your defaults
q myapp plan opus max: <prompt>              options go before the colon
q myapp review: <prompt>                     plan, send me the plan, wait for my y / n <changes>
q myapp new auto sonnet high: <prompt>       fresh conversation, no plan
q here: <prompt>                             in your checkout instead of on its own branch
q @9a7a2477: <prompt>                        continue that conversation (any Claude session id prefix)
q @9a7a2477 take: continue                   …closing it first where it's open (VS Code, a terminal)
```

The words before the first colon count as options only if every one of them is an option, so `q fix: the login bug` queues "fix: the login bug".

| Option | Meaning |
| --- | --- |
| `plan` / `review` | Plan first; Afterhours approves it / you approve it |
| `auto` / `edits` / `yolo` | No plan. Run in auto mode / accept edits / bypass permissions |
| `plan+edits`, `plan+yolo`, `review+edits`, … | Plan first, then run in that mode |
| `opus` `sonnet` `haiku` `fable` `claude-…` | Model: the latest of a kind (`opus`), or a version (`claude-opus-5-6`, `claude-opus-4-8`) |
| `opus>sonnet` | Plan with the first, work with the second |
| `low` `med` `high` `xhigh` `max` | Effort |
| `new` / `now` | Fresh conversation / put the task at the front of the queue |
| `ask` | A question: Claude reads and answers, changes nothing, no plan |
| `@<id>` / `take` | Continue that conversation / close it first where it's open |
| `branch` / `here` | On its own branch / in your checkout |
| `<alias>` or a path | Project folder |

| Command | What it does |
| --- | --- |
| `ls` · `st` · `peek [lines]` · `plan [#]` | Queue · status · screen · latest plan |
| `chats [project]` | The folder's recent Claude Code chats from anywhere, with the ids `q @<id>:` takes |
| `rename @<id> <name>` | Give a chat another name, here and in Claude Code |
| `pause` / `go` | Stop starting new tasks / resume. `go` also retries a paused task |
| `chain [forever] [ui\|features\|bugs\|speed] <project>: <what to look for>` · `chain` | Start a [chain reaction](#chain-reactions), once or (`forever`) until you stop it · where it stands |
| `chain pick 1 3` · `chain all` · `chain more` · `chain go` · `chain skip` · `chain stop [now]` | Answer it: build those · all of them · other ideas · the next one · not the next one · stop after this feature, or now |
| `chain steer <words>` | What it should keep in mind for its next ideas |
| `sleep` · `sleep done` · `sleep cancel` | Put the computer to sleep now · once the queue is done · never mind |
| `awake 2h` · `awake stop` | Stay awake that long (30m to 24h), tasks or not · sleep as usual again |
| `awake always` · `awake always off` | Stay awake whenever it's plugged in, tasks or not · or not |
| `stop` · `kill [#]` · `rm <#>` · `top <#>` | Interrupt (pauses it) · end a task now, with what it started (`skip` too) · remove one · run one next |
| `hold <#>` · `release <#>` · `clear` | Keep one in its place without starting it · let it start · take every task off the queue |
| `say <text>` · `keys <keys>` | Type into the running session · press keys in it (`keys 1`, `keys esc`, `keys down enter`) |
| `y [code]` · `n [code] [note]` · `a [code] <answer>` | Answer a permission, plan review or folder-trust request · answer a question, or pick an option of a menu in Claude's terminal (`a <code> 2`) |
| `take` · `fork` | For a task that's waiting on a conversation open elsewhere: close it there and continue it · continue in a copy |
| `label <text>\|on\|off` · `branches <form>\|off` | What new tasks' chats, commits and branches are called ([names](#names)) |
| `projects` · `alias <name> <path>` · `unalias <name>` · `trust <name\|path>` | Projects |
| `default <options>` · `notify all\|important\|off` | Defaults · how much the bot messages you |

## Configuration

`~/.afterhours/config.json`. Afterhours updates it when you change settings from Telegram or with commands, and reloads it when you edit it.

| Key | Default | |
| --- | --- | --- |
| `folders.roots` | the best folder `cq setup` finds | The project folders the folder browser and search cover. Change them with `cq folders add\|remove <path>`. The map stays current: a watch updates it within seconds of a folder being made, renamed or removed, and the whole tree is checked every 15 minutes. It goes as deep as your folders do, and two levels inside a project (a git repo, a package…) |
| `defaults` | plan → auto, `sonnet`, `high` | Used for your first task; after that, new cards start with your last choices |
| `isolate` | `true` | New conversations run on their own branch |
| `naming.label` | `null` | A label in front of new tasks' chats, branches and commits ([names](#names)) |
| `naming.branches` | `null` | The form of a branch's name, like `feature/{words}` |
| `models` | none | Extra model buttons. The models Claude Code offers your account, older versions included, are found on their own (asked every hour, after a Claude Code update and after a sign-in, and kept while Claude is signed out) and come first; add a pinned version here (`claude-opus-4-8`) |
| `notify` | `all` | `important` skips started, approved and resumed messages |
| `timeouts.approvalSec` / `questionSec` | 900 | How long 🔐 and ❓ wait for you |
| `timeouts.reviewSec` | 900 | How long a 📝 review waits for you; with no answer the plan is approved, as if review were off |
| `timeouts.launchSec` | 90 | A task whose Claude hasn't taken the prompt by then is stalled (and paused) |
| `timeouts.stallSec` | 600 | Silence before a working task is marked stalled and you're told (it keeps going) |
| `timeouts.stuckSec` | 1200 | Silence before a task counts as stuck and is paused |
| `timeouts.limitGraceSec` | 180 | Wait after a reset before Afterhours types `continue` itself |
| `timeouts.backgroundSec` | 600 | How long to wait for background commands after a turn (three times that for subagents and for commands still at work) |
| `keepAwake` | `true` | Keep the computer from idle-sleeping while tasks are pending (closing the lid still sleeps it unless the next row is on) |
| `keepAwakeLidClosed` | `false` | And with the lid closed too. On a Mac, sleep is turned off while tasks are pending and back on when they're done or the battery is below 20%; set it up with `cq awake lid on` (asks for your password once; until then `cq doctor` says so, and Afterhours tells you on Telegram once a day). On Linux it's a lock on the lid switch, and on KDE, Xfce, Cinnamon and MATE their own setting for the lid too. On Windows it sets the power plan's lid action to "do nothing" while tasks are pending |
| `alwaysReachable` | `false` | Stay awake whenever it's plugged in, tasks or not and lid closed or not (`cq awake always on`) |
| `remoteControl` | `false` | Start sessions with `--remote-control` so they also appear in the Claude app |
| `watchSessions` | `true` | Message you when one of your other chats (VS Code, a terminal) stops on a usage limit |
| `autoContinueChats` | `true` | And continue it by itself at the reset: inside the open chat, else through the queue |
| `reopenInVsCode` | `true` | When a task that took a chat from VS Code ends, open the chat there again |
| `takeOverVsCode` | `true` | A task whose chat is open in VS Code closes it there and carries on, without asking. A chat open in a terminal still asks |
| `digest.at` | `"21:00"` | When the Today digest comes each day (local time); `null` for never |
| `chain.wait` | `10` | Minutes a [chain reaction](#chain-reactions) waits for your answer before it goes ahead by itself; `0` builds without asking |
| `chain.build` / `chain.scout` | `"plan"` | How its features are built, and how it looks for ideas: `"plan"` or `"auto"` |
| `chain.features` / `chain.ideas` | your defaults | The `model` and `effort` for each |
| `chain.count` | `0` | The most ideas a list may have; `0` is as many as it finds, 12 at most |
| `chain.keepWeekly` | `0` | An uncontrolled one ends once this much of the weekly limit is left, in percent, after the feature it's building; `0` goes on |
| `autoUpdate` | `false` | Put a new version in by itself when nothing runs or waits, and say so afterwards (**Auto-update** in the bot's **Settings**) |
| `telegram` | set by `cq telegram` | The bot token and your paired account |
| `aliases`, `trustedDirs` | | Project names for text commands, and folders whose trust prompt Afterhours may accept |
| `port`, `claudePath`, `tmuxPath` | 7787, from `PATH` | |

Next to it: `state.db` (queue and history), the folder map (in `state.db`), `logs/cqd.log`, `jobs/` (per-task session settings), `token` (how `cq` and the hooks talk to the background service), `added` (what the installer put on this computer for Afterhours) and `backups/` (the copies `cq reset` saved).


## How it works

- **The real Claude Code.** Each task runs the unmodified `claude` command in a private tmux session (`tmux -L afterhours`); on Windows, in a pseudo console in Afterhours's own terminal host ([more](docs/windows.md#how-it-runs-on-windows)). It starts with `--model`, `--effort` and `--permission-mode`, and follow-ups use `--resume`. Claude Code signs in as it always does on your computer; Afterhours never sees your credentials.
- **Hooks for everything else.** Afterhours passes per-session settings with `--settings`, so your own `~/.claude/settings.json` is never touched. These settings add hooks that report to Afterhours on `127.0.0.1`: the end of a turn, usage-limit stops, permission requests and Claude's questions. They also add a status line that carries your limit windows.
- **Your usage limits.** Afterhours also asks Claude Code for them, the way its SDK does: every hour, every few minutes while something waits for one, and when you look at **Status**. That starts Claude Code for a few seconds without a prompt, so it uses none of your limit.
- **Menus answered with keystrokes.** Claude Code doesn't let hooks approve a plan or trust a folder, so Afterhours reads those dialogs and presses the option for the task. Any other menu it stops at is read the same way and sent to you; the arrows move one step at a time, and Enter is pressed only once your option is the one highlighted. It accepts the folder-trust dialog only for folders you've approved: the first time a task runs in a new folder, your phone asks you. A [compatibility check](scripts/compat.ts) runs all of this against the newest Claude Code release before each Afterhours release.
- **Your other chats.** To list chats and spot usage-limit stops, Afterhours reads Claude Code's own records: running sessions in `~/.claude/sessions` and transcripts in `~/.claude/projects`. To continue an open chat after a limit, it posts one message into that session's inbox, Claude Code's own messaging between sessions on this computer. Taking a chat over sends that window's Claude process a normal quit signal (SIGTERM), then resumes the conversation with `--resume`.
- **Your phone.** Afterhours polls the Telegram Bot API from your computer. Only the Telegram account you paired can use the bot.

## Privacy and security

- Afterhours runs entirely on your computer and collects nothing.
- Your prompts go to Anthropic through Claude Code, as they always would. They also go to Telegram, because bot chats aren't end-to-end encrypted: prompts, plans and Claude's summaries pass through Telegram's servers. The same goes for the titles and last prompts of your other chats when the card's **Chat** tab or **Chats** lists them, or one hits a usage limit; turn the latter off in **Settings**.
- The background service listens only on `127.0.0.1` and requires a token. The page `cq web` opens is there too, and only the browser it opened in can use it.
- Afterhours writes into your other chats only to continue them after a usage limit (when Auto-continue is on), and closes a chat only when you take it over.
- See [SECURITY.md](SECURITY.md) for the details and how to report a vulnerability.

## Troubleshooting

- `cq web` first: under **Commands** it shows what's wrong and the command that fixes it (`cq doctor` says it in the terminal). Then `cq logs -f`.
- The bot doesn't answer:
  - `cq telegram` shows whether it's paired;
  - only one Afterhours may use a bot token at a time;
  - Telegram must be reachable from the computer.
- A task is paused on a screen Afterhours doesn't know: use **Screen** (its **Keys** and **Type**), or `cq keys …` and `cq say …`, then **Continue**.
- Still stuck? Open an issue with the file from `cq report` attached.

- `cq: command not found` right after installing: open a **new** terminal (the installer added `~/.local/bin` to your PATH), or run `~/.afterhours/bin/cq doctor`.
- Windows: `cq: not recognized` right after installing means the window predates the new Path: open a new one. More in [docs/windows.md](docs/windows.md#troubleshooting).
- Linux over SSH: if the background service stops when you log out, run `loginctl enable-linger $USER`.

## Development

```sh
bun install
bun test                    # unit tests, including the Telegram bot against a fake Telegram
bun run typecheck
bun run compat              # end-to-end check against the real Claude Code (a few cents of Haiku)
bun src/cli/cq.ts daemon    # run in the foreground (Ctrl-C to stop; tasks keep running in tmux)
```

For an isolated instance, set `CQ_HOME=/tmp/ah-dev CQ_TMUX_SOCKET=ah-dev` and set a different `port` in that home's `config.json`.

Releases: run `bun run compat`, then `bun run release` (`patch`, `minor`, `major` or an exact version; `--dry-run` shows the steps without doing them). It opens a pull request that bumps `version`, waits for its required checks, merges it and watches the workflow below, then checks that the release has all its files and that `releases/latest` (what the install commands download) is the new one. By hand: bump `version` in `package.json` and merge it. Every push to `main` runs the release workflow, which releases `main` when its `version` has no tag yet, and does nothing when it has one. So `releases/latest` is always the newest version on `main`, and one release builds every system, so macOS, Linux and Windows get the same version. Pushing a tag that matches `package.json` (`git tag v0.6.0 && git push origin v0.6.0`) releases too. The release workflow:

1. on `main`, stops unless `version` is new; for a pushed tag, checks it matches `version`;
2. runs the type check and the tests;
3. builds the macOS (Apple Silicon, Intel), Linux (arm64, x64) and Windows (x64) binaries, and a `tmux` that needs nothing else for each Mac and Linux one, with checksums and build attestations;
4. publishes them, tagged, with `install.sh`, `install.ps1`, a filled-in Homebrew formula (macOS and Linux) and `NOTICE`, which has the licenses of what's in that `tmux`;
5. updates the tap when a `HOMEBREW_TAP_TOKEN` secret is set (write access to `<owner>/homebrew-tap`).

The release doesn't run the compatibility check, because the check needs a Claude sign-in. It also runs every night in CI when the repository has an `ANTHROPIC_API_KEY` secret. Without one, that run is skipped.

Where things are:

- `src/daemon/runner.ts`: the task lifecycle.
- `src/daemon/launch.ts`: the `claude` command line and per-session settings.
- `src/daemon/screens.ts`: the screens answered with keystrokes.
- `src/daemon/chains.ts`: the chain reactions; `chain-ideas.ts` is what Claude is told, and how its list is read (`bun run e2e:chains` checks them with the real Claude Code).
- `src/daemon/commands.ts`: the text commands.
- `src/telegram/`: the bot.
- `src/platform/`: what differs by system: the background service, staying awake and sleeping, Full Disk Access, and Windows' own APIs (`win32.ts`: pseudo consoles, the process list).
- `src/daemon/winterm.ts`: on Windows, the terminal host the tasks run in (what tmux is elsewhere).
- `src/cli/`: `cq` and `cq setup`. `web.ts` serves the page of `cq web` and passes what it asks for to the apps' router (`src/daemon/remote/router.ts`); `web-page.ts` puts the page together from the plain files in `web/`. `web-commands.ts` has its commands; what it says is wrong comes from `doctor.ts`.
- `bin/cq-launcher.c`: the launcher that holds Full Disk Access.
- `scripts/build-tmux.sh`: builds the `tmux` in a release, for computers without one (`.github/workflows/tmux.yml` runs it on each system).

## License

[Apache-2.0](LICENSE). See [NOTICE](NOTICE) for attributions.
