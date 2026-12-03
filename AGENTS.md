# kklaw — Matrix ↔ Pi RPC Gateway

A bun project bridging a Matrix room and the Pi coding agent using Pi's RPC mode. No dependencies besides bun itself.

## Architecture

```
Matrix user ──HTTPS──→ homeserver ←─/sync─ kklaw ──JSONL stdin──→ pi --mode rpc
                                    ─send/edit→       ←──JSONL stdout──  pi
```

Source files: `index.ts` (`Gateway` class + startup wiring at the bottom), `matrix.ts` (Matrix client: login, `/sync` loop, send/edit/react/typing, text splitting), `relay.ts` (debounced streaming), `pi-client.ts` (subprocess + JSONL + request/response correlation), `sessions.ts` (session scanning), `inject.ts` (file-based prompt injection), `outbox.ts` (watches the outbox dir, hands settled files to `Gateway.sendOutbox()`).

`Gateway` talks to the `ChatApi` interface from `matrix.ts` (`send`, `edit`, `typing`, `react`, `download`, `sendFile`), so tests use a recording fake. Ids are strings: room ids and event ids; `""` means "none".

## Pipeline

1. `startSync()` long-polls `/sync`. The first batch only yields pending invites (old messages are dropped on purpose, like a restart should). Later batches call `onMessage`. The wiring accepts a message only if `Gateway.accepts(sender, room)`: sender is `MATRIX_ALLOWED_USER` and room is the home room. Edits (`m.replace`) are ignored; image/file/audio/video go to `Gateway.handleUpload()`: download via `MatrixClient.download()` (authenticated media endpoint, 50 MB cap) into `UPLOAD_DIR` as `<timestamp>-<sanitized name>`, then `routePrompt()` with `file from user: <path>` (+ caption). Newer clients put the caption in `body` and the name in `filename`; older ones only have `body` = name.
2. Home room: an invite from the allowed user is joined and becomes the home room (latest wins). At startup with no invite, an existing 2-member room with that user is reused, else a DM is created and the user invited. Invites from anyone else are ignored.
3. `Gateway.handleMessage()`: `/command` → `dispatchCommand()` if known (unknown ones fall through to pi as a prompt). `!command` / `!!command` → `bash` RPC (not a Pi LLM prompt). Otherwise, if pi idle → `startPiSession()` sends `{"type":"prompt"}` via `requestPi()` and awaits its preflight response. `disposition: "handled"` (an extension command such as `/undo` consumed it) or a failed response means no run started and no `agent_settled` will follow, so `piStreaming` is cleared right there (failures are shown as `❌ <error>`). Exception: when `startPiSession()` is called while a run is already going (the `steerPi()` fallback), it leaves that run's state alone — the run's own `agent_settled` clears it. While working, `startTyping()` turns typing on until the run ends (see the "Typing" note below).
4. Pi's `message_start` (assistant role) → creates a per-message `Relay` (no chat message yet). `text_delta` → relay accumulates → `createEditor().edit()`: the first non-whitespace delta of a message is held for `EDIT_INITIAL_MS` (0.5s) before it creates the chat message, so a one-word opener ("Yes." before a tool call) is not its own message and push notification; a reply that ends before that timer fires is finalized by `message_end` at no extra cost, while one still streaming appears after 0.5s with whatever accumulated. Later edits are debounced (`EDIT_DEBOUNCE_MS`, 1.5s) `m.replace` edits. Leading whitespace-only deltas don't start the timer (models open tool-call messages with `"\n\n"`). `thinking_delta` is dropped.
5. `message_end` → finalizes the relay, unless the accumulated text is still whitespace only (models often open a message with `"\n\n"` before a tool call: no chat message and no edit is created, and it counts as "no content" for the error fallback below). The final edit is skipped when the text is unchanged since the last edit, so a reply without later deltas gets no redundant "edited" badge. If an error arrived with no content, it is sent as a new `❌ Error:` message.
6. `agent_end` → safety-net finalization, error fallback (guarded by `piErrorSent`), tool summary. It closes only one low-level run — retries/recovery/steering may continue, so `piStreaming` stays true.
7. `agent_settled` (pi will not continue automatically) → `piStreaming = false`, reset run state. This is the true idle signal.
8. If pi busy → message forwarded via the `steer` RPC (`steerPi()`) and a 👀 reaction is added. Unless the steer response says `disposition: "queued"`, the message is resent as a fresh `prompt`. Pi refuses to queue extension commands, so mid-run they go this way.
9. `extension_ui_request` with `method: "notify"` → sent to `currentChatId` (or the home room) as `ℹ️`/`⚠️`/`❌ <message>`. Other methods are ignored.

External tool writes a file to the inject dir → `InjectWatcher.scan()` detects, reads, deletes it → `Gateway.injectPrompt()` → same pipeline as step 3. Responses go to `currentChatId` (or the home room).

## Slash commands

There is no command menu in Matrix; `dispatchCommand()` recognizes the text. Each command is a `Gateway.cmd*()` method that awaits its pi response and replies to the room; they are fired with `void` so a slow one (e.g. `/compact`) never delays `/abort`. Element Web intercepts unknown `/commands`: `//new` sends a literal `/new` (unverified).

| Command | RPC command | Response |
|---------|-------------|----------|
| `/new` | `new_session` → `get_state` | cancels relay + resets state; shows new session status |
| `/abort` | `clear_queue` + `abort` | cancels relay; replies "🛑 Aborted." (+ cleared count; plain after 1500ms if `clear_queue` is slow) |
| `/abort_bash` | `abort_bash` | replies "🛑 Bash aborted." |
| `/session` | `get_state` + `get_session_stats` | status + stats, preformatted |
| `/last` | `get_last_assistant_text` | last assistant text as Markdown |
| `/status` | (none) | uptime, Pi pid, streaming state |
| `/re [n]` | (filesystem scan) → `switch_session` → `get_state` → `get_last_assistant_text` | no arg: numbered list of recent `.jsonl` sessions; `n`: switch to that entry of the last list (scans first if there is none, e.g. after a restart), then shows the last assistant message like `/last` |
| `/name <name>` | `set_session_name` | "✏️ Named." |
| `/model [x]` | `get_available_models` (+ `set_model`) | no arg: list; filter: matches; exact `provider/id`: switch |
| `/think [level]` | `get_available_thinking_levels` / `set_thinking_level` | no arg: list; level: set |
| `/compact [focus]` | `compact` | tokens before / estimated after |
| `/del` | `new_session` → `get_state` | unlinks the stored session file, starts a new one |
| `/quit` | (none) | replies, then `process.exit(0)` |
| `!command` / `!!command` | `bash` | output in a preformatted message; `!!` sets `excludeFromContext` |

Every `get_state` response stores `sessionId` in `Gateway.currentSessionId`, so `/del` needs no roundtrip.

## Key design decisions

- **No Matrix SDK**: `matrix.ts` is ~250 lines of `fetch`. The SDKs pull in far more than a one-room bot needs. Unencrypted rooms only (XXX: no E2EE).
- **Login: one per start, token in memory.** Synapse rate-limits password logins per IP, so restarts should be rare and there is no token cache; a fixed `device_id` keeps one device. Accounts are created by the server admin; kklaw never registers. `MatrixClient.ensureLogin()` retries with backoff (2 s doubling to 60 s) on transport errors — a 401 from `/sync` logs in again in place — because quitting is not neutral: `startSync()` drops the first batch on purpose, so a restart loses every message that arrived while it was down. A bug (anything that is not the server answering or the connection failing) still fails fast.
- **The sync loop never ends.** Other errors (network, 5xx, 403) log and retry after `SYNC_RETRY_MS` (5 s); `M_UNKNOWN_POS` (a `since` the server forgot during a long outage) resets `since` and continues. The `FATAL` exit in the wiring is now only a bug guard.
- **One user, one room**: `accepts()` is the whole access control. No reply to strangers (silent), invites from others ignored.
- **Bot messages need `formatted_body`**: Element does not render Markdown in incoming messages. Pi's Markdown goes through `Bun.markdown.html`; command output uses `<pre>` (`fmt: "md" | "pre"`).
- **Uploads are "save and tell pi the path"**: one code path for photos, files, voice, video. Pi opens the file itself, so no base64 `ImageContent` (XXX if a model can't view images from a path). Filenames are user-controlled: `basename` + `[\w.-]` whitelist (no spaces, the path goes into a prompt) keep them inside `UPLOAD_DIR`. Only unencrypted rooms (`content.url`).
- **Outbound files are an outbox directory**, not a command or a marker in prose: `OutboxWatcher` polls `OUTBOX_DIR` (3 s), skips dotfiles/symlinks/subdirs and files whose ctime is under 1.5 s old (still being written; ctime, because `cp -p` keeps an old mtime), calls `Gateway.sendOutbox()` → `MatrixClient.sendFile()` (media upload + `m.image`/`m.audio`/`m.video`/`m.file`), except a `.md` of at most `MAX_BYTES` (12000), which is posted inline as a markdown message (`**name.md**`, `---`, content) instead of an attachment, then **deletes the file whatever happened** (no retries, no state; errors go to the room as `❌ couldn't send …`). Files queued while the daemon was down are sent at startup. XXX: no 429 retry on the upload.
- **For the agent (pi):** to send the user a file, `cp` (never `mv`: the outbox copy is deleted after sending) it into `~/.pi/agent/outbox/`. Max 50 MB, no captions; a small `.md` (up to 12000 bytes) shows as a message, not a file; say what you sent in your reply. The user sees failures, you don't.
- **Raw HTML in pi's prose is escaped** (`noHtmlBlocks`/`noHtmlSpans`): "use the `<b>` tag" must show literally, not render or vanish.
- **Tables**: Markdown tables are rewritten to aligned code blocks by `tablesToCode()` before rendering, because mobile clients ignore HTML `<table>`. Desktop loses real tables; mobile is the main client.
- **Text limit** is in bytes: events are capped at 64 KiB and an edit carries the text three times (`formatted_body`, `new_content.body`, `new_content.formatted_body`), so `MAX_BYTES` is 12000 UTF-8 bytes (CJK is 3 bytes/char, emoji 4). `send()` splits longer text; while streaming, the editor shows the cut text and sends the rest as follow-up messages on the final edit (XXX: a split can cut a code fence in half; text full of `<>&` grows when HTML-escaped).
- **Edits are real events**: they count against the homeserver's message rate limit and clutter history, hence the 1.5s debounce. `matrix.ts` retries 429 honoring `retry_after_ms`.
- **JSONL framer** is custom: Node's `readline` splits on `U+2028`/`U+2029` which are valid in JSON strings. Custom `\n`-only splitter with `\r` strip.
- **Request/response correlation**: `PiClient.request(cmd)` adds a fresh `id` (`r1`, `r2`, …); pi echoes it on the response. A `type: "response"` line with a pending id resolves that request and is not passed to `onEvent` (other events may carry the same id, e.g. `bash_execution_update`, and still go to `onEvent`). Resolution runs on the same queue as event handling, so a caller resumes only after earlier events were handled — which also means `handlePiEvent` must never await `requestPi()` (deadlock). Requests never reject: pi exit/spawn error resolves every pending request with `success: false`. No default timeout; `/abort` races `clear_queue` against 1500ms itself.
- **Idle detection**: `piStreaming` is cleared only on `agent_settled`, not `agent_end` — post-agent_end events (retries, compaction, steered turns) still route to the active room.
- **Mid-run forwarding via steer**: `steerPi()` awaits the steer response and resends the message as a fresh `prompt` when the steer is rejected (agent_end→agent_settled race, or an extension command pi won't queue) or consumed with `disposition: "handled"`. XXX: a message steered while a prompt is still in preflight stays queued in pi if that prompt then turns out `handled`.
  Queued steers/follow-ups live in the pi process; `/abort` drains them with `clear_queue` sent *before* `abort` (abort alone continues the run with queued messages still in the session).
- **No placeholder message**: an early "Thinking…" message that is later deleted leaves a "Message deleted" tombstone per tool call in Element. The only working signal is the typing indicator (a 🤔 reaction was tried and dropped as redundant); the reply message is created by its first visible text, 0.5 s after that text starts (`EDIT_INITIAL_MS`) — a whitespace-only text block (providers open tool-call messages with `"\n\n"`) is not a message. `createEditor` serializes its calls so the final edit can't race the first send, and an unchanged final text is not re-sent as an edit (a redundant `m.replace` shows as an "edited" badge on an otherwise empty message).
- **Typing: on at run start, off at the end, re-announced after each message**: `Gateway.startTyping()` sends typing on (120 s timeout, Synapse's maximum) when a run starts; `stopTyping()` sends `typing: false` at `agent_settled`, `/new`, or a prompt that started no run (otherwise it would stay up until it expires). In between, `MatrixClient` handles it: Element hides "typing…" whenever the bot posts a message (each `🔧` tool message, the reply), and Synapse announces only *changes*, so a repeated "on" never reaches the client. After every `send()`/`sendFile()`/`edit()` into the room where typing is on it therefore sends off at once (invisible: the message already hid it) and on again 1 s later (`retypeMs`; an immediate on was ignored by the client). An explicit `typing()` call cancels a pending re-announce, so "typing…" can't reappear after the run ended.  Edits count too (they hide it just like a new message: the `✅` tool edit, streamed text); while text streams, each edit pushes the re-on back, so typing stays hidden until the edits stop, and the end-of-run off cancels it. XXX: a run with no message for 120 s loses the indicator; a crash leaves it up for up to 120 s. No heartbeat/`setInterval` (tried: needs a timer per run and blinks every tick).
- **Pi restart on crash**: `exit`/`error` handler spawns a new pi process after a little delay.
- **Error bubbling**: Pi errors with no stream content surface as a new `❌ Error:` message. `piErrorSent` prevents double-surfacing across `message_end` + `agent_end`.
- **Verbosity**: `-v` = key events/states + error context, `-vv` = + `requestPi` raw + message summaries, `-vvv` = + full event JSON + raw stdout lines. Pi errors always go to stderr.
- **Tool arg preview**: per-tool status message shows a short arg preview — `path` for `read`/`write`/`edit`, first line of `command` for `bash`, first non-comment line of `code` for `codemode`. Nested tool calls each send their own message — XXX: flood risk if a script batches many calls.
- **All tool noise is `m.notice`**: the per-tool `🔧` message, its `✅` edit and the `🔧 N tools used` summary are sent with `notice=true` (`send`/`edit`, `msgtype: m.notice`), which the default push rule `.m.rule.suppress_notices` doesn't notify for, so a run pings only for the reply (`m.text`). The summary comes after the reply (`agent_end` follows `message_end`), so notifying for it was a second push per run with no answer in it. The edit must be a notice too, or the message would change type. Element dims notices. Relies on the user's default push rules.

## Known gaps (marked `XXX` in code)

- Photos are not passed to the model as `ImageContent`; no files from Pi back to the user
- No E2EE
- Extension UI dialogs (`select`, `confirm`, `input`, `editor`) and `setStatus`/`setWidget`/`setTitle`/`set_editor_text` not forwarded (only `notify` is)
- Unauthorized senders are silently ignored (no rejection reply)
- `/re` shows the 12 most recent sessions; no pagination
- Code fences can be cut by the text split

## Pi/provider gotcha

Pi stores assistant `thinking` blocks with `thinkingSignature: "reasoning"` in session history. Providers using `openai-completions` API may reject those `reasoning` fields as extra inputs, producing `400 Error from provider`. The gateway surfaces this error to the user instead of leaving a frozen placeholder. A `/new` session clears the history as a workaround.

Some providers return transient `400` errors for image prompts even when their model listing says `images: yes`. The error consumes 0 tokens; retrying the same payload succeeds.

## Pi RPC types used

Every command carries an `id` (added by `PiClient.request()`); the response repeats it.

```
prompt:      { type: "prompt", message: string, images?: ImageContent[] } → data `{ disposition: "started" | "queued" | "handled" }`
steer:       { type: "steer", message: string, images?: ImageContent[] } → data `{ disposition: "queued" | "handled" }`
bash:        { type: "bash", command: string, excludeFromContext?: bool } → data `{ output, exitCode, cancelled, truncated }`
abort:       { type: "abort" }
abort_bash:  { type: "abort_bash" }
clear_queue: { type: "clear_queue" } → data `{ steering: string[], followUp: string[] }`
response:    { type: "response", id?: string, command?: string, success: bool, error?: string, data?: unknown }
extension_ui_request (notify): { type: "extension_ui_request", id: string, method: "notify", message: string, notifyType?: "info" | "warning" | "error" }
ImageContent: `{ type: "image", data: string (base64), mimeType: string }`
ModelInfo (subset used): `{ id, name, provider, contextWindow, input[], cost: { input, output } }`
```

## Configuration (`.env`)

Bun auto-loads `.env` from the project root (the directory containing `package.json`), not from CWD.

| Variable | Purpose | Default |
|----------|---------|---------|
| `MATRIX_HOMESERVER` | homeserver base URL | **required** |
| `MATRIX_USER` | bot account, must already exist | **required** |
| `MATRIX_PASSWORD` | bot account password | **required** |
| `MATRIX_ALLOWED_USER` | the one user to talk to, full id (`@me:example.org`) | **required** |
| `MATRIX_DEVICE_ID` | fixed device id | `kklaw` |
| `OPENROUTER_API_KEY` etc. | provider keys, inherited by the pi subprocess | — |
| `PI_PATH` | path to pi binary (`~` expanded) | `pi` (in PATH) |
| `PI_SESSION_DIR` | root dir for session `.jsonl` scan | `~/.pi/agent/sessions/` |
| `INJECT_DIR` | directory watched for prompt files | `~/.pi/agent/injects/` |
| `UPLOAD_DIR` | where attachments from the user are saved | — (uploads refused if unset) |
| `OUTBOX_DIR` | files pi copies here are sent to the user, then deleted | `~/.pi/agent/outbox/` |

All args except kklaw's own `-v`/`-vv`/`-vvv` are passed to pi (`spawnPi()`); a `--` is optional and dropped (bun strips a `--` right after the script name anyway):

```bash
bun run index.ts -v --provider opencode-go --model minimax-m2.5 --no-session -e ~/.kkrc/pi-ext/undo.ts
```

## Commands

```bash
bun install        # install dev dependencies (types only; nothing at runtime)
bun run index.ts   # start the gateway
bun build --compile --outfile kklaw index.ts   # single self-contained binary (~100 MB);
                   # loads .env from the CWD
bun test           # run tests (no network: Matrix is a stubbed fetch, pi is fake). A sync
                   # test ends by parking the never-returning loop on a fetch that never resolves.
```

## Guidelines for working with the User:

- User prefers clean, minimalist solutions and small, precise code changes (C/bash background).
- Simple is beautiful; added complexity must justify itself.
- Keep related code close together (same file, directory, naming patterns).
- Separated code should include comments noting its callers to preserve flow.
- Avoid premature abstraction, but prefer consolidation over duplication.
- Plan together first. Execute only after User says "go hot" on the agreed plan.
- Progress in small steps; suggest, don't execute unrequested actions.
- Don't update tests until User confirms functionality works.
- Mark WIP technical debt, hacks, and unhandled errors with `XXX` comments.
- Don't perform git operations without explicit User request.



