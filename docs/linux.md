# Afterhours on Linux, servers and WSL2

Afterhours runs the same on Linux as on a Mac: the queue, plans, permissions, usage limits and chats all work. What differs is how it runs in the background (a systemd user service instead of a LaunchAgent), how Claude Code signs in on a machine without a browser, how it stays awake (a systemd lock instead of caffeinate), and that there's no Full Disk Access to grant.

## What you need

- Linux on x64 or arm64: Ubuntu 22.04 or newer, Debian 12 or newer, Fedora, Amazon Linux 2023, and the like. On Windows, Afterhours runs natively: see [windows.md](windows.md). It also still runs inside WSL2 as on any Linux.
- A Claude account with a Pro or Max plan (or an API key), and Telegram.

What Afterhours runs on (tmux, git, curl and Claude Code), the installer adds if it's missing.

## Install

Use Claude Code already? [It can install this for you](install-with-claude.md). Otherwise:

```sh
curl -fsSL https://github.com/aryalskanda/afterhours/releases/latest/download/install.sh | sh
```

The script:
- gets what's missing: tmux from the release, as one file in `~/.afterhours/bin`; git and curl with your package manager (`sudo` may ask for your password); and Claude Code with Anthropic's installer. An account without `sudo` is fine: without git, tasks change your files directly instead of on a branch of their own;
- downloads the build for your machine and checks it against the release's checksums;
- runs `cq install`, which puts `cq` in `~/.afterhours/bin`, links it into `~/.local/bin`, and starts it as a **systemd user service**;
- runs `cq setup`, which stops for two things: signing in to Claude, and your Telegram bot. It opens BotFather with `/newbot` typed and takes the token from your clipboard, or you paste it. Then it opens your new bot and shows a QR code for your phone: tap **Start**, and it's paired.

It also turns on lingering, so the service keeps running after you log out and starts at boot. Where your system doesn't allow that without `sudo`, it shows the command to run.

From source instead, with [Bun](https://bun.sh): `git clone … && cd afterhours && bun install && bun src/cli/cq.ts install`.

After that from source, or if you stopped before the end, run `cq setup`: it goes on with what's left. To connect a bot without it, and to check everything:

```sh
cq telegram <token>   # the token from @BotFather: send it /newbot in Telegram
cq doctor
```

`cq telegram` on its own shows the link and the QR code again, for as long as your bot isn't paired.

Day to day:
- `cq web` opens Afterhours in your browser: send tasks, answer Claude, change settings, see whether everything works, and copy any handy command. On a server without a screen it prints an `ssh -L` line to run on your own computer, and the address to open there.
- `systemctl --user status afterhours` shows the service, and `cq logs -f` follows its log.
- `cq restart` restarts it. The Claude sessions keep running in tmux and are picked up again.
- `cq reset` starts over: it clears the queue, history and settings after saving a copy, and runs `cq setup` again.
- `cq uninstall` stops it and removes the service. `cq uninstall --all` removes everything Afterhours left on the computer, lingering included if Afterhours turned it on. It lists what goes and asks first.

## Signing Claude Code in on a server

- **Over SSH:** run `claude auth login` (`cq setup` does it for you). It shows a link; open it on any device, sign in, and paste the code back into the terminal. To pay for API use instead of a plan, it's `claude auth login --console`.
- **Without a browser on the server, or for many servers:**
  1. On your own computer, run `claude setup-token` (needs a Claude Pro or Max plan). It shows a long-lived token.
  2. Put it on the server, readable only by you:

     ```sh
     install -m 600 /dev/null ~/.afterhours/env
     echo 'CLAUDE_CODE_OAUTH_TOKEN=<the token>' >> ~/.afterhours/env
     cq restart
     ```

     The service reads that file and passes the token to the Claude sessions it starts. The same file takes `HTTPS_PROXY=…` if the machine reaches the internet through a proxy.

## A server in the cloud (EC2 and the like)

- **Network:** Afterhours only connects out (to Anthropic, Telegram and GitHub), so the server needs no inbound ports. Keep SSH for setup, or use your cloud's console session (AWS Systems Manager, say).
- **User:** run it as an ordinary user, not root. Claude Code won't skip permission prompts as root anyway.
- **Setup over SSH:** there's no browser to open there, so `cq setup` shows each link (Claude's sign-in, BotFather, your new bot) to open on the computer or phone you're at.
- **Folders:** `cq setup` takes the folder it finds your projects in, or your home folder when there are none yet. The bot shows it once it's paired, with **Change folder**, and only browses that.
- **Sleep:** a server doesn't sleep. `/sleep` in the bot suspends a Linux laptop, and the next part keeps one awake.

This cloud-init (Ubuntu 24.04) installs everything at first boot; you then run `cq setup` over SSH, to sign in and connect Telegram:

```yaml
#cloud-config
package_update: true
packages: [tmux, git, curl]
runcmd:
  # A user service manager for "ubuntu" that runs without a login, and Afterhours and Claude Code as that user.
  - loginctl enable-linger ubuntu
  - sudo -iu ubuntu env XDG_RUNTIME_DIR=/run/user/1000 bash -lc 'curl -fsSL https://github.com/aryalskanda/afterhours/releases/latest/download/install.sh | sh'
```

To skip the SSH sign-in, put the `claude setup-token` token in `/home/ubuntu/.afterhours/env` (mode 600, owned by ubuntu) from a secret store (AWS Secrets Manager, say). Don't put it in the user data, which other processes on the machine can read.

## A laptop: awake with the lid closed

```sh
cq awake lid on      # while tasks run
cq awake always on   # whenever it's plugged in, so your phone can always reach it
cq awake             # what's on now, and whether anything is in the way
```

- **What it does:** it holds a systemd lock on sleep and on the lid switch. KDE, Xfce, Cinnamon and MATE handle the lid themselves, whatever lock is held, so there it also changes their own setting for it, only for as long as it's needed, and puts yours back after. Below 20% battery it may sleep.
- **LXQt** has a setting that can't be changed reliably from outside: set the lid to do nothing in its power settings. `cq awake` and the app say so when it's needed.
- **At the login screen** (after a restart, or when you've logged out) Linux doesn't let your account hold off sleep. Both commands offer to allow it. That takes your password once, and puts one file in place: `/etc/polkit-1/rules.d/49-afterhours.rules`, or on Ubuntu 22.04 `/etc/polkit-1/localauthority/50-local.d/afterhours.pkla`. It allows your account to hold off sleep and the lid switch, and to put the computer to sleep, and nothing else. `cq awake rule` puts it there again, and `cq uninstall --all` removes it.
- **To check it,** with a task running: `systemd-inhibit --list` shows Afterhours with `handle-lid-switch`.

## Behind a proxy

Afterhours never asks your proxy for its own pages and commands, which stay on this computer. Your browser might: if the page `cq web` opens doesn't load, add `127.0.0.1` and `localhost` to the addresses it opens without the proxy.

## Windows

Afterhours runs natively on Windows, with its own installer: see [windows.md](windows.md). Inside WSL2 it is the Linux version: install it there as above, with systemd turned on (`[boot]` and `systemd=true` in `/etc/wsl.conf`, then `wsl --shutdown`).

## Docker

The engine image has Claude Code, tmux and git, and runs as a non-root user:

```sh
docker build -f packaging/docker/Dockerfile -t afterhours .
docker run -d --name afterhours --hostname build-box --restart unless-stopped -v afterhours:/home/afterhours afterhours
docker exec -it afterhours claude auth login    # sign in once
docker exec -it afterhours cq telegram <token>  # connect your Telegram bot
```

- **Name:** `--hostname` is the name the bot uses for the machine.
- **State:** the volume keeps the sign-in, settings, queue and your projects.
- **Signing in without `docker exec`:** pass `-e CLAUDE_CODE_OAUTH_TOKEN=<token>` instead. When someone signs in from a phone later, that sign-in counts and this token no longer does; a different token counts again.
- **Projects:** clone them into `/home/afterhours/projects`, or mount a folder there: `-v ~/code:/home/afterhours/projects`.
- **Updates:** the bot tells you when a new version is out, but can't put it in here: rebuild or pull the image, then recreate the container. The volume carries everything over.
- **Removing it:** `docker rm -f afterhours && docker volume rm afterhours`. The volume has all of it, your projects in there too.

## Checking it

- `cq doctor` checks Claude Code, tmux, git, the service (and whether it lingers) and Telegram.
