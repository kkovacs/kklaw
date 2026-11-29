# There are many personal agents, but this one is _mine_. 🫡

**Lightweight gateway to connect a [Pi / π](https://pi.dev) CLI to Matrix**

A tiny self-hosted Matrix bot to talk to your Pi AI agent harness. Supports switching Pi sessions directly from your phone to keep context on leash. Supports tasking Pi from shell (normal `cron` or `at`) inside the main context so you can follow up.

## Philosophy

💅`kklaw` is _intentionally_ minimal, like Pi itself. I'm actively removing any feature that can be done easier by `bash` or by the LLM.

It is strictly **"One user. One chat. One Pi."** — there will never be multi-user support or group chats. Just a direct, private connection between you and your Pi agent, any way you configured that up. Full π. No checks or balances. Zero friction. Zero separation. _Absolute power!_ 💪

You also get to run bash commands from Matrix like `!rm -rf /` 😅

## Inject / automation

There is no embedded cron, no scheduler — use Unix `cron`, `at`, or what you already have. `kklaw` watches an **inject directory** (`INJECT_DIR`). Any script can drop a text file into that directory, and `kklaw` will pick it up, delete it, and fire the contents as a prompt into the current Pi session. The response streams back to Matrix just like any other message.

This is the hook for automation. Some use cases for the brave and brilliant:

- **Simulate HEARTBEAT** — and in the _main session_ so you *can* ask the LLM about it _(I'm looking at you, Hermes)_
- **Scheduled wake-ups** — Skill your LLM with `at` and `kklaw` inject, and tell it to "do this in 45 minutes"
- **Long-running tasks** — put `touch` at the end of a script, tell LLM to start script in the background
- **Email triage** — fetch mails from cron but wake the LLM _only_ if there were any, to save money
- **Monitoring alerts** — forward alerts or health check failures so your agent can investigate
- **Log monitor** — with a `tail -f` a `grep` and a redirect, you can wake your agent when something happens
- **Webhooks** — make a tiny script that writes the webhook payload to the inject directory
- **Your own Moltbook** — Run two or more `kklaw`s that write into each other's inject directory 😈

No extra features. Just you and the filesystem.

```bash
# Example: send a daily briefing at 8 AM via cron
0 8 * * * echo "Summarize my calendar and unread emails" > ~/.pi/agent/injects/morning.txt

# OpenClaw-style HEARTBEAT
*/15 * * * * echo "Please execute HEARTBEAT.md" > ~/.pi/agent/injects/heartbeat.txt

# Example: Wake the LLM only if incoming email, only daytime
*/5 8-20 * * * fetchmail && echo "We've got email!" > ~/.pi/agent/injects/emails.txt
```

If you have Unix `at` (`apt install at` - how could they ever remove `at` from the default install? 😭 I'm sure it's `systemd`'s fault somehow.):

```bash
at now + 10 minutes <<EOF
echo "Initiate self-destruct sequence!" > /home/user/.pi/agent/injects/hi.txt
EOF

at 08:30 tomorrow << END
cat > /home/user/.pi/agent/injects/morning-brief.md << 'MSG'
Reminder for tomorrow morning:

- Review PR #42
- Prep for 10am client call
- Push timesheet
- Start doomsday machine
MSG
END
```

## Session switching

Unlike Pi extensions (which run inside Pi and are locked to one session), `kklaw` lets you route between multiple Pi sessions from the same Matrix chat. This allows you to maintain focused contexts or keep different tasks (e.g., personal assistant vs. project work) cleanly separated.

For example, juggling multiple sessions:

```
── Session "evil plan" ──
 Agent: Sir, should I execute our evil plan?
  User: /new                       ← start a fresh session, shelving this one
── Session "new" (unnamed) ──
  User: By the way, what's 300 feet to km?
 Agent: 300 feet = 0.09144 km (or about 91.4 meters).
  User: And in NM?
 Agent: 300 feet = 0.0494 NM (nautical miles).
  User: /del                       ← nuke this session, it was just a calculator
  User: /re 2                      ← pick "evil plan" from the numbered list
── Session "evil plan" (resumed) ──
  User: Yes, proceed with the evil plan.
 Agent: Aye aye, sir! 🫡
  User: /re 3                      ← pick "groceries" from the numbered list
── Session "groceries" (resumed) ──
  User: Also, add 2 kgs of garlic to the list.
 Agent: As you wish, my love. 💕
```

## Sending files

Attach a photo, file, voice message or video in your Matrix client. `kklaw` downloads it into `UPLOAD_DIR` (name sanitized, timestamp prefix) and tells Pi `file from user: <path>`, plus your caption if you wrote one. Pi reads the file with its own tools; photos are not passed to the model directly (XXX). Limit: 50 MB. If `UPLOAD_DIR` is unset, attachments are refused with a message.

**Pi → you:** Pi sends a file by *copying* it into `OUTBOX_DIR` (`cp report.pdf ~/.pi/agent/outbox/`). `kklaw` uploads it to the home room (images, audio and video show as such, the rest as files; a `.md` of at most 12000 bytes is posted as a message headed by its file name and a divider, not as an attachment) and then deletes it from the outbox, whether or not the send worked; a failure shows up as `❌ couldn't send <name>: <reason>` in the room (Pi doesn't see it). Limit: 50 MB. No captions; Pi says what it sent in its reply. The agent instruction is in `AGENTS.md`, which Pi reads because it runs in this directory.

Use `!` to run a shell command — e.g. `!ls -l uploads/`. Your LLM sees the output on the next turn. Use `!!` with the same syntax to run a command without later injecting its output into the LLM context.

There is no _kklaw-embedded_ way for Pi to send files back to you (yet). But options abound: use `git` sync (see below), tell the LLM to build a tiny "send-me-file" skill, send files to you via email, or run `timeout 30 -- python -m http.server` with Tailscale...

## Matrix setup

`kklaw` is a plain Matrix client: it logs in as a **bot account** and talks to exactly one user in one direct room. No encryption (use an unencrypted private room/server; E2EE is not implemented).

1. **Create the bot account** on your homeserver; `kklaw` never registers accounts. On Synapse, with shell access to the server:
   ```bash
   docker compose exec -it synapse register_new_matrix_user -c /data/homeserver.yaml --no-admin -u kklaw http://localhost:8008
   ```
   (needs a temporary `registration_shared_secret` in `homeserver.yaml`; remove it afterwards) — or use your homeserver's admin tooling.
2. Put `MATRIX_HOMESERVER`, `MATRIX_USER`, `MATRIX_PASSWORD` and `MATRIX_ALLOWED_USER` (your own full user id, e.g. `@me:example.org`) in `.env`.
3. Start `kklaw`. It creates a DM with you (or reuses the existing one) and sends an invite: accept it in your client. Inviting the bot yourself works too; the latest invite from you becomes the room. Everything from other users or other rooms is ignored.

Notes:

- **Login is cached.** Synapse rate-limits password logins per IP, so `kklaw` keeps its access token in `.matrix-token.json` (gitignored, mode 600) and only logs in again when the server rejects it. A crash/restart loop is therefore safe. Delete the file to force a fresh login.
- **Streaming = edits.** Each streamed update is a message edit, which counts against the server's message rate limit. On Synapse a private bot server may want `rc_message: {per_second: 5, burst_count: 50}`.
- **Commands.** There is no command menu in Matrix; `kklaw` just recognizes `/commands` in text. Element Web may ask "unknown command, send as message?" — typing `//new` sends a literal `/new` without the dialog. (Not verified against current Element versions.)
- **Tables** are sent as aligned monospace blocks: mobile clients (Element X) don't render HTML tables.
- **Long text** is split into several messages at about 12 KB (Matrix events are capped at 64 KiB; an edit carries the text three times, and CJK/emoji take 3-4 bytes per character).
- **Raw HTML** in replies is shown literally (escaped), so `<b>` in prose stays visible.

## INSTALL

```bash
# 1. Install Pi (see https://pi.dev)
curl -fsSL https://pi.dev/install.sh | sh

# 2. Install bun (see https://bun.com)
curl -fsSL https://bun.com/install | bash

# 3. Clone kklaw
git clone https://github.com/kkovacs/kklaw
cd kklaw

# 4. Install deps and configure
cp .env.example .env   # Set the MATRIX_* variables (see "Matrix setup" above) and an LLM key
bun install

# 5/a. Either run kklaw with bun:
bun run index.ts

# 5/b. Or build a standalone binary:
bun build ./index.ts --compile --minify --bytecode --outfile kklaw
./kklaw
```

Every argument except `kklaw`'s own `-v`/`-vv`/`-vvv` is passed through to the Pi process that gets started (a `--` before them is optional). For example, to start `kklaw` in extra-verbose mode, and always continue the previous session:

```bash
bun run index.ts -vvv --continue
```

Pi extensions load the same way, with `-e` (repeat it for more):

```bash
bun run index.ts --continue -e ~/pi-ext/my-extension.ts
```

## Start on boot

You can use `cron` and `tmux` (or anything else).

This example runs in a loop with a 5 sec backoff, so to restart `kklaw` just send it `/quit`. If you want a fresh session on every restart, remove `--continue`. If you just hate sessions, add `--no-session`. If you want extensions, keep adding `-e`s. These are all just `pi`'s options.

```
@reboot tmux new-session -d -s kklaw 'cd ~/workspace/; while true; do ( set -a ; . .env ; set +a ; bun run ~/kklaw/index.ts -v --continue ; sleep 5 ); done'
```

## Configuration (`.env`)

Bun auto-loads `.env` from the project root (where `package.json` is), not from CWD.

| Variable | Purpose | Default |
|----------|---------|---------|
| `MATRIX_HOMESERVER` | homeserver base URL, e.g. `https://matrix.example.org` | **required** |
| `MATRIX_USER` | bot account (localpart or full id); must already exist | **required** |
| `MATRIX_PASSWORD` | bot account password | **required** |
| `MATRIX_ALLOWED_USER` | the one user to talk to, full id (`@me:example.org`) | **required** |
| `MATRIX_DEVICE_ID` | fixed device id, so restarts reuse one device | `kklaw` |
| `UPLOAD_DIR` | where attachments you send are saved | — (uploads refused if unset) |
| `OUTBOX_DIR` | files Pi copies here are sent to you, then deleted | `~/.pi/agent/outbox/` |
| `..._API_KEY` | any [provider key](https://pi.dev/docs/latest/providers) works | — |
| `PI_PATH` | path to pi binary (`~` expanded) | `pi` (in PATH) |
| `INJECT_DIR` | directory watched for prompt files | `~/.pi/agent/injects/` |
| `PI_SESSION_DIR` | root dir for session `.jsonl` scan | `~/.pi/agent/sessions/` |

## Slash commands

| Command | What it does |
|---------|--------------|
| `/new` | Start a fresh session |
| `/re [n]` | List recent sessions as a numbered list; `/re 3` switches to number 3 and shows its last assistant message |
| `/last` | Show last assistant message (`/re` already shows it) |
| `/name <name>` | Name the current session |
| `/del` | Delete the current session and start fresh |
| `/model [filter]` | List all available LLMs, or filter; `/model provider/id` switches |
| `/think [level]` | List thinking levels, or set one |
| `/status` | Show `kklaw` uptime, Pi pid, streaming state, queue |
| `/session` | Show Pi session status and stats |
| `/abort` | Abort the current agent turn (including tools) |
| `/abort_bash` | Abort a running `!` / `!!` bash command |
| `/compact [focus]` | Compact conversation context (optional focus instructions) |
| `/quit` | Stop the gateway |
| `!command` | Run a shell command via Pi; output goes into LLM context |
| `!!command` | Run a shell command via Pi; output stays out of LLM context |

All other slash commands are passed down to Pi. (To use skills, extension commands, etc.) All errors are passed up to you on Matrix, and so are extension notifications.

## Software that pairs nicely with 💅`kklaw`

I use [🌳VMTREE](https://github.com/kkovacs/vmtree) for a self-hosted, minimalist, isolated running environment.

I run Pi in a "workspace" directory that is a `git` repo it can push/pull, and I have [working copy](https://workingcopyapp.com/) on my devices to see the same files. (I tried [Obsidian](https://obsidian.md/) too, but `git` sync was convoluted and error-prone.)

Tips for the VM:

```bash
# From Ubuntu
sudo apt install -y curl wget git socat rsync jq gron unzip ripgrep fdm swaks pandoc at imagemagick ffmpeg docker.io docker-compose-v2

# Linux-brew - https://brew.sh/
brew install duckdb go uv node gogcli
brew install oven-sh/bun/bun

# Chrome for a SKILL to browse with https://bun.com/docs/runtime/webview
curl -LO https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb && sudo dpkg -i google-chrome-stable_current_amd64.deb ; sudo apt install -f -y

# Use your own SYSTEM prompt with Pi
cat > .pi/SYSTEM.md <<EOF
You are Alfred, a helpful personal assistant to Batman.
You have uv and bun. You can use Chrome via <https://bun.com/docs/runtime/webview>
You git pull/push the workspace when making changes.
EOF
```

## Other amazing projects similar to this one _(that I tried)_

Pi extensions (**can't** switch sessions):

- https://github.com/badlogic/pi-telegram - Mario's (author of Pi) original extension
- https://github.com/llblab/pi-telegram - Well-maintained version of the above

Gateway-style (**can** switch sessions):

- https://github.com/benedict2310/TelePi - Benedict's gateway, similar to mine _(he came first)_, better name, more features: Voice, screenshots, handoff! Try it!

Daddy:

- https://pi.dev/ - Great thanks to Mario Zechner and the Vienna gang for Pi, OpenClaw, etc: none of this would be possible without them, and I would actually be sleeping at night instead of working on this.
