# Installing Afterhours for someone: a guide for Claude

**If you're a person:** you don't need to read this. Open Claude Code on the computer where Afterhours should run, and paste:

```text
Install Afterhours on this computer for me. Download https://raw.githubusercontent.com/aryalskanda/afterhours/main/docs/install-with-claude.md with curl (curl.exe on Windows), read all of it, and follow it.
```

**If you're Claude:** the person you're talking to wants Afterhours installed on this computer, and may not be technical. Do everything here yourself. Stop only for the few things that only they can do.

Afterhours is open source: [github.com/aryalskanda/afterhours](https://github.com/aryalskanda/afterhours). It queues Claude Code tasks that people send from Telegram, and runs them on their computer with their own Claude account. It isn't made by Anthropic.

## What the person has to do

Nothing outside this table needs them. Skip each row that's already done.

| What | When |
| --- | --- |
| Sign in to Claude in the browser | Claude Code isn't signed in |
| Click **Install**, then **Agree**, in Apple's window | A Mac without Apple's command line tools |
| Switch on Full Disk Access | Every Mac |
| Click **Yes** if Windows asks | Windows, if Git is missing |
| Run one `sudo` command in their own terminal | Linux, if git or curl is missing |
| Make a Telegram bot, copy its token, tap **Start** | Everyone who wants to use it from their phone |

Don't ask about folders, models, effort, modes or branches. The defaults are good, and the bot can change them all later.

## Rules

1. **One thing at a time, in plain words.** Say what to click and what they'll see. No jargon, no list of five steps when one is needed now.
2. **Check, don't assume.** After each step, run its check. Go on only when it passes.
3. **Never run `cq setup`.** It's the interactive version of this guide and waits for someone at a keyboard.
4. **Never run `cq reset` or `cq uninstall`,** and don't delete `~/.afterhours`, unless the person asks you to remove Afterhours. They hold the queue, history and settings.
5. **Never run `sudo` yourself or ask for a password.** Give the person the command for their own terminal window.
6. **Keep the bot token out of the chat** where you can. Whoever has it controls the bot. Step 5 reads it from the clipboard without showing it. Don't print it, and don't save it in a file or in memory.
7. **If a command is refused** (by the person, a permission rule or a sandbox), don't look for a way around it. Say what it does and why it's needed, and let them allow it or paste it into their own terminal.
8. **Use the full path to `cq`** (below). Terminals that were already open don't know `cq` yet.

`cq` is at:
- Mac and Linux: `~/.afterhours/bin/cq`
- Windows, in Git Bash: `~/.afterhours/bin/cq.exe`
- Windows, in PowerShell: `& "$HOME\.afterhours\bin\cq.exe"`

The commands below are mostly written for Mac, Linux and Git Bash. If you only have PowerShell, use its path to `cq` in them.

Commands marked **background** can wait many minutes for the person. Run them in the background, with the longest time limit you can give them, and read their output while they run, so you can keep talking. If your time limit ends one, nothing breaks: run it again.

## Step 0: Look first

Check where you are. On Mac, Linux, or Git Bash on Windows:

```sh
uname -sm; sw_vers -productVersion 2>/dev/null; echo "cloud session: ${CLAUDE_CODE_REMOTE:-no}"; ls ~/.afterhours/bin/ 2>/dev/null; command -v git curl claude
```

In PowerShell on Windows:

```powershell
[Environment]::OSVersion.Version; "cloud session: $env:CLAUDE_CODE_REMOTE"
Get-ChildItem "$HOME\.afterhours\bin" -ErrorAction SilentlyContinue; Get-Command git, claude -ErrorAction SilentlyContinue
```

A missing git or `claude` is no problem: the installer gets both, and Claude Code from Anthropic's own installer. (A Mac always shows `/usr/bin/git`, even when Apple's tools are missing. The installer checks properly.)

- **Cloud session is `true`, or the system isn't the one the person is sitting at** (Linux when they have a Mac, say): stop. You're in a temporary machine, and an install here would vanish. Ask them to open Claude Code on the computer itself: in a terminal, or in the Claude desktop app's Code tab with **Local** chosen.
- **Supported:** macOS, Windows 10 version 1809 (build 17763) or newer and Windows 11, 64-bit (Arm PCs too), and Linux on x64 or arm64. Nothing else has a build.
- **It should be a computer that stays on.** Tasks run only while it's on and awake.
- **`cq` is already there:** run `cq doctor`. Skip step 1 if it says Afterhours is running, and do only the steps for what's missing. Installing again is safe too: it keeps the queue and settings.
- **Inside WSL** with Windows around it: Afterhours runs on Windows itself. Do the Windows install, unless they say they want it in WSL.

Then tell the person, in your own words:

> I'll install Afterhours now. It lets you send Claude tasks from your phone, and they run on this computer. I'll do the work and tell you when I need you: that's signing in to Claude if you aren't yet, [on a Mac: one switch in System Settings,] and making a Telegram bot, which takes about two minutes. Claude Code may ask you to allow some commands along the way.

## Step 1: Install it

### Mac

**Background:**

```sh
curl -fsSL https://github.com/aryalskanda/afterhours/releases/latest/download/install.sh | AFTERHOURS_NO_SETUP=1 sh
```

If the output says `Apple's command line tools (git and a compiler) are missing`, the installer is waiting for the person. Tell them right away:

> Apple has opened a small window on your screen. Click **Install**, then **Agree**. It can take several minutes, and I'll go on by myself when it's done.

macOS may also say that a background item was added. That's Afterhours, and it's expected.

### Linux

If step 0 didn't find git or curl, and you aren't root, give the person the command for their system to run in their own terminal, for example `sudo apt-get install -y git curl`. Without git, Afterhours works, but tasks change files directly instead of on a branch of their own. Then, **background**:

```sh
curl -fsSL https://github.com/aryalskanda/afterhours/releases/latest/download/install.sh | AFTERHOURS_NO_SETUP=1 sh
```

Install as the person's own account, not as root.

### Windows

No administrator rights and no WSL needed. This line works from Git Bash and from PowerShell, **background**:

```sh
powershell.exe -NoProfile -ExecutionPolicy Bypass -Command 'Set-Item env:AFTERHOURS_NO_SETUP 1; Set-Item env:AFTERHOURS_REPO aryalskanda/afterhours; irm https://raw.githubusercontent.com/aryalskanda/afterhours/main/install.ps1 | iex'
```

If it starts installing Git, tell the person: "Windows may ask whether to allow this. Click **Yes**." On an account that isn't an administrator, Windows asks for an administrator's password there, and whoever has it has to type it.

### Check

The output has a line that starts with **`Installed. Finish setting up`**. Without that line it didn't work, even if the exit code is 0: look for a line with `Error:`. Ignore its advice to run `cq setup`: the next steps do that. Then:

```sh
~/.afterhours/bin/cq doctor
```

It should say `Afterhours … is running`. Give it 15 seconds after installing. `doctor` always ends with exit code 0, so read its lines: ✔ is fine, • is information, ▲ is a warning, ✖ is something to fix. At this point ✖ for the sign-in and for Full Disk Access is normal.

## Step 2: Sign in to Claude

You running doesn't prove that Claude Code is signed in for Afterhours. Your session may have its own sign-in in an environment variable, which the background service doesn't get. Check without those variables. Mac, Linux, Git Bash:

```sh
C=$(command -v claude || echo ~/.local/bin/claude)
env -u CLAUDE_CODE_OAUTH_TOKEN -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN "$C" auth status | grep loggedIn
```

PowerShell:

```powershell
Remove-Item Env:CLAUDE_CODE_OAUTH_TOKEN, Env:ANTHROPIC_API_KEY, Env:ANTHROPIC_AUTH_TOKEN -ErrorAction SilentlyContinue
$c = (Get-Command claude -ErrorAction SilentlyContinue).Source; if (-not $c) { $c = "$HOME\.local\bin\claude.exe" }
& $c auth status
```

**`"loggedIn": true`**: go to step 3, and don't mention it.

**`"loggedIn": false`**: tell the person, then run the sign-in, **background**:

> Your browser is opening Claude's sign-in page. Sign in with the account you use for Claude, and click **Authorize**. Tell me when the page says you're done.

```sh
env -u CLAUDE_CODE_OAUTH_TOKEN -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN "$(command -v claude || echo ~/.local/bin/claude)" auth login
```

In PowerShell, as one command:

```powershell
Remove-Item Env:CLAUDE_CODE_OAUTH_TOKEN, Env:ANTHROPIC_API_KEY, Env:ANTHROPIC_AUTH_TOKEN -ErrorAction SilentlyContinue
$c = (Get-Command claude -ErrorAction SilentlyContinue).Source; if (-not $c) { $c = "$HOME\.local\bin\claude.exe" }
& $c auth login
```

If no browser opens, give them the link from the output. It needs a paid Claude plan, like Pro or Max. Only if they say they pay for the API instead, add `--console`.

**On a server, or when the page shows a code to paste:** the sign-in needs a terminal to type the code into. Stop the one you started. On Mac and Linux, make one with tmux:

```sh
T=$(command -v tmux || echo ~/.afterhours/bin/tmux)
"$T" -L signin new-session -d -x 1000 -y 50 -s signin 'env -u CLAUDE_CODE_OAUTH_TOKEN -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN PATH="$HOME/.local/bin:$PATH" claude auth login'
sleep 6; "$T" -L signin capture-pane -p -t signin | grep .
```

Give the person the whole link. They sign in on any device and send you the code it shows, which works only once. Put it in place of `THE_CODE`:

```sh
T=$(command -v tmux || echo ~/.afterhours/bin/tmux)
"$T" -L signin send-keys -t signin -l 'THE_CODE'; "$T" -L signin send-keys -t signin Enter
```

The terminal closes by itself, whether it worked or not. On Windows, ask them to paste `& "$HOME\.local\bin\claude.exe" auth login` into their own PowerShell window instead.

**Check:** `auth status` again, without the variables. If it's still `false`, start the sign-in over: a code can't be used twice.

## Step 3: The project folder

Don't ask. Look:

```sh
~/.afterhours/bin/cq folders
```

Claude's tasks work inside the folders it lists.

- **It lists a folder with their projects in it:** done.
- **It lists only `~`, the home folder:** done. They have no projects in the usual places yet.
- **Their projects are somewhere else** (they told you, or "Could be added" shows a folder that plainly holds them): add it, and say that you did, with `~/.afterhours/bin/cq folders add <path>`. It has to be inside the home folder. For any other place, such as a second drive, tell them to use the bot's **Settings → Project folders** at the end.

## Step 4: Full Disk Access (Mac only)

Tasks run while nobody is there to click "Allow", so macOS has to allow them once. `cq doctor` says `Full Disk Access: yes` when it's done; then skip this. Only the person can flip this switch. This copies the path they need and opens the right page:

```sh
printf %s "$HOME/.afterhours/bin/cq-launcher" | LC_ALL=en_US.UTF-8 pbcopy
open "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles"
```

If `cq doctor` names another path in its Full Disk Access line, copy that one instead. Tell the person:

> System Settings is open at **Full Disk Access**. Without it, tasks can stop on a question from your Mac while you're away. It's a broad permission: the tasks you send can then reach all your files, not only your projects. Only you can send tasks, through your own Telegram bot. If you'd rather not, say so, and we'll go on without it.
> 1. Click the **+** button under the list. Your Mac may ask for your password or Touch ID.
> 2. Press **⌘ Shift G**, then **⌘V**, then **Return**. I've already copied what to paste.
> 3. Click **Open**, and check that the switch next to **cq-launcher** is on.
>
> Tell me when it's on.

It takes effect after a restart of Afterhours:

```sh
~/.afterhours/bin/cq restart; sleep 8; ~/.afterhours/bin/cq doctor | grep "Full Disk"
```

**Check:** `Full Disk Access: yes`. If not, ask whether **cq-launcher** is in the list and its switch is on. If they'd rather not allow it, or a work Mac forbids it, go on, and say that tasks can then stop on a question only someone at the Mac can answer.

## Step 5: The Telegram bot

The person talks to Afterhours through a Telegram bot of their own, which only they can use. Do this after step 4: both use the clipboard.

Run `cq telegram` on its own to see what's there. Already paired: skip this step. A bot that's **waiting to pair**: go to "Pair it". `Telegram is not set up`: start here. A bot works with one computer at a time, so a second computer needs its own bot.

**No Telegram, or they don't want it?** That's fine. Run `~/.afterhours/bin/cq web`, which opens Afterhours in the browser on this computer, and go to step 6.

### Make it

**First find out if they have Telegram on this computer.** The code has to be copied here, so look for the app (`ls /Applications | grep -i telegram` on a Mac), or ask. If it's only on their phone, open `https://web.telegram.org` instead of the link below, and tell them first:

> Telegram's website is open in your browser, showing a square code. On your phone, open Telegram, go to **Settings → Devices → Link Desktop Device**, and point the phone at it. Then search there for **@BotFather**, the one with the blue check mark, and open it. Tell me when you're there.

With Telegram on this computer, open BotFather, Telegram's own bot for making bots:
- Mac: `open "https://t.me/BotFather?text=/newbot"`
- Linux with a desktop: `xdg-open "https://t.me/BotFather?text=/newbot"`
- Windows, either shell: `powershell.exe -NoProfile -Command 'Start-Process https://t.me/BotFather?text=/newbot'`

Then, either way, tell the person (on Telegram's website `/newbot` isn't typed for them, so leave that sentence out):

> Now your Telegram bot. You make it in the chat with **BotFather**, Telegram's official bot for making bots.
> 1. Send the message `/newbot`. It should be typed already. If you see **Start**, tap that first.
> 2. It asks for a name. Anything works, like "My Afterhours".
> 3. It asks for a username. It has to end in **bot** and be new, like `sam_afterhours_bot`.
> 4. It replies with a long code like `123456789:AAH4…`. **Click the code to copy it**, and tell me when you have. Please don't paste it here: it's the key to your bot, and I can read it from your clipboard.

### Connect it

This takes the code from the clipboard without showing it, clears the clipboard, connects the bot, then waits up to 10 minutes for the person to tap **Start**. **Background.**

Mac:

```sh
t=$(pbpaste | grep -oE '[0-9]{6,}:[A-Za-z0-9_-]{30,}' | head -1)
if [ -n "$t" ]; then pbcopy </dev/null; ~/.afterhours/bin/cq telegram "$t"; else echo "NO TOKEN ON THE CLIPBOARD"; fi
```

Windows, Git Bash:

```sh
t=$(powershell.exe -NoProfile -Command Get-Clipboard | grep -oE '[0-9]{6,}:[A-Za-z0-9_-]{30,}' | head -1)
if [ -n "$t" ]; then clip.exe </dev/null; ~/.afterhours/bin/cq.exe telegram "$t"; else echo "NO TOKEN ON THE CLIPBOARD"; fi
```

Windows, PowerShell:

```powershell
$t = [regex]::Match("$(Get-Clipboard -Raw)", '\d{6,}:[\w-]{30,}').Value
if ($t) { Set-Clipboard -Value ' '; & "$HOME\.afterhours\bin\cq.exe" telegram $t } else { 'NO TOKEN ON THE CLIPBOARD' }
```

Linux with a desktop: as on a Mac, with `wl-paste`, or `xclip -selection clipboard -o`, in place of `pbpaste`, and without the `pbcopy`.

On a server, or where the clipboard can't be read, the person does have to paste the code to you. Then run `cq telegram <token>` with it. Tell them they can replace it at any time by sending `/revoke` to BotFather.

- **`NO TOKEN ON THE CLIPBOARD`**: ask them to click the code in BotFather's message again.
- **`Telegram didn't accept that token`**: part of it is missing, or it's an old one. Ask them to copy it again.
- **Never run `cq telegram ""`,** with an empty token. It does nothing and still ends with exit code 0. That's why the lines above check first.

### Pair it

The output soon shows a link like `https://t.me/their_bot?start=…`, and opens it on this computer. (If you need it again, `cq telegram` on its own shows it.) Don't show the QR code from the output: it rarely survives being copied into a chat. Tell them, with the bot's name and the six digits at the end of the link filled in:

> Last thing. Your new bot is opening in Telegram: tap **Start**. If you don't see it, search for *@their_bot* in Telegram, on your phone or here, and send it this message: `/start 123456`

If Telegram is only on their phone, say this instead:

> Last thing. On your phone, open Telegram, search for *@their_bot*, open it, and send it this message: `/start 123456`. You can close the page that just opened on this computer.

The first person to send that code owns the bot, so it goes to nobody else.

**Check:** the output says `✅ Paired with …`. If the 10 minutes ran out, `cq telegram` shows the link again, and the bot still waits. After they tap **Start**, run `cq doctor` to see it paired.

## Step 6: Check it all

```sh
~/.afterhours/bin/cq doctor
```

There should be no ✖ left. Fix each one with what its line says, except where the person chose to skip something. ▲ and • lines are fine, but tell the person about any ▲ that would surprise them later.

Then finish with this, adjusted to what you really did, and name anything that was skipped or doesn't work:

> Afterhours is ready. 🎉
> - **Try it:** open *@their_bot* in Telegram on your phone and send it something small, like "Tell me what's in this folder."
> - Claude makes a plan first, then does the work, and the bot tells you when it's finished.
> - **Keep this computer on and plugged in.** It stays awake while tasks run. To reach it at any time, send `/mac` to the bot (on Windows and Linux too) and turn on **Always reachable**. If it's asleep, what you send waits until it wakes, for up to a day.
> - Tasks use your own Claude plan and its limits.
> - If something seems wrong, or you want to remove it, open Claude Code here and ask.

## If something goes wrong

| What you see | What to do |
| --- | --- |
| `cq: command not found` | Use the full path. New terminal windows know `cq`. |
| `The download doesn't match its checksum` | Nothing was installed. Run the install line again. If it repeats, a proxy or antivirus may be changing downloads: stop and tell the person. |
| A download fails or hangs | Check `curl -sI https://github.com` and `curl -sI https://claude.ai` (`curl.exe` in PowerShell). An office network may block one of them. |
| `Apple's command line tools didn't install` | The window was closed. Run the install line again, and ask them to click **Install**. |
| `Afterhours is not running` | `cq install`, wait 15 seconds, `cq doctor`. Still not: `cq logs` says why. |
| `doesn't answer: something runs on its port` | `cq restart`. If it stays, follow the advice in that line. |
| `There's no systemd user session here` (Linux) | Nothing can keep it running by itself here. See [linux.md](https://github.com/aryalskanda/afterhours/blob/main/docs/linux.md). In WSL, turn on systemd. |
| Linux: it stops when they log out | Ask them to run `sudo loginctl enable-linger $USER` in their own terminal. |
| `Git did not install` (Windows) | Ask them to install it from [git-scm.com](https://git-scm.com/downloads/win) with the default choices, then run the install line again. |
| Windows: antivirus removes or blocks `cq.exe` | Stop and tell them. Don't switch off or add exceptions to their antivirus. |
| They ask you to remove Afterhours | `cq uninstall --all` lists what goes and asks for a yes, so they run it in their own terminal. |
| The bot is paired but doesn't answer | `cq doctor`. Another computer may be using the same bot: each needs its own. |
| `Afterhours … is out (you have …)` | `cq update`. Running tasks go on. |

More: [README](https://github.com/aryalskanda/afterhours#troubleshooting), [windows.md](https://github.com/aryalskanda/afterhours/blob/main/docs/windows.md), [linux.md](https://github.com/aryalskanda/afterhours/blob/main/docs/linux.md).

**Still stuck after two honest tries at the same step?** Stop and tell the person plainly what works, what doesn't and what you tried. Then offer to report it:
1. Run `cq report`. It writes a file to their Desktop, without prompts, code or tokens.
2. Write a short issue: their system, the step, and the exact error. Leave out names, paths with their user name, and anything private.
3. Show it to them. Only if they agree, open [a new issue](https://github.com/aryalskanda/afterhours/issues/new) for them to paste it into and attach the file. Issues are public.
