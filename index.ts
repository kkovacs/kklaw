import { homedir } from "node:os";
import { basename, join } from "node:path";
import { mkdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { createRelay, type Relay } from "./relay";
import { createPiClient, type PiClient, type PiResponse } from "./pi-client";
import { scanSessions, formatSessionDate, type SessionInfo } from "./sessions";
import { MatrixClient, MAX_BYTES, splitText, type ChatApi } from "./matrix";
import { InjectWatcher } from "./inject";
import { OutboxWatcher } from "./outbox";

// ============================================================
// Config (loaded from .env by Bun auto)
// ============================================================

const PI_PATH = (process.env.PI_PATH ?? "pi").replace(/^~/, homedir());
const SESSION_DIR = (process.env.PI_SESSION_DIR ?? join(homedir(), ".pi", "agent", "sessions")).replace(/^~/, homedir());
const INJECT_DIR = (process.env.INJECT_DIR ?? join(homedir(), ".pi", "agent", "injects")).replace(/^~/, homedir());
// Files pi copies here are sent to the user, then deleted.
const OUTBOX_DIR = (process.env.OUTBOX_DIR ?? join(homedir(), ".pi", "agent", "outbox")).replace(/^~/, homedir());

// Where attachments from the user are saved (unset = uploads are refused).
// A function, not a constant, so tests can point it at a temp dir.
function uploadDir(): string | null {
  return (process.env.UPLOAD_DIR ?? "").replace(/^~/, homedir()) || null;
}
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024; // Synapse's default upload limit

// Verbosity: -v = key events, -vv = + requestPi raw + message summaries, -vvv = + full JSON + raw pi lines
const verbosity = process.argv.includes("-vvv") ? 3 : process.argv.includes("-vv") ? 2 : process.argv.includes("-v") ? 1 : 0;
const STREAMING_EVENTS = new Set(["message_update", "message_start", "message_end", "turn_start", "turn_end"]);
let streamingDots = 0;

function flushDots(): void {
  if (streamingDots > 0) { process.stderr.write("\n"); streamingDots = 0; }
}

function dbg(level: 1 | 2 | 3, msg: string): void {
  if (verbosity >= level) {
    flushDots();
    console.error(msg);
  }
}

function streamingTick(): void {
  streamingDots++;
  process.stderr.write(".");
}

// Matrix edits are real events (each one counts against the server's rate limit
// and shows in clients' history), so stream slower than Telegram did.
const EDIT_DEBOUNCE_MS = 1500;
// Short delay before the first edit so no one-word opening in push
// notification. Only a still-streaming text block waits this long (message_end finalizes).
const EDIT_INITIAL_MS = 500;

// ============================================================
// Pi protocol types
// ============================================================

interface PiEvent {
  type: string;
  assistantMessageEvent?: {
    type: string;
    delta?: string;
    reason?: string;
  };
  message?: {
    role?: string;
    stopReason?: string;
    errorMessage?: string;
  };
  messages?: Array<{
    stopReason?: string;
    errorMessage?: string;
  }>;
  toolName?: string;
  toolCallId?: string;
  args?: Record<string, unknown>;
}

interface ModelInfo {
  id?: string;
  name?: string;
  provider?: string;
  contextWindow?: number;
  input?: string[];
  reasoning?: boolean;
  cost?: { input: number; output: number };
}

function toolArgPreview(toolName: string, args: Record<string, unknown> | undefined): string | null {
  if (!args) return null;
  if (toolName === "write" || toolName === "read" || toolName === "edit") {
    const path = args.path;
    if (typeof path === "string") {
      return path.length <= 50 ? path : "…" + path.slice(path.length - 49);
    }
  }
  if (toolName === "bash") {
    const cmd = args.command;
    if (typeof cmd === "string") {
      const line = cmd.split("\n")[0]!.trim();
      return line.length <= 60 ? line : line.slice(0, 60) + "…";
    }
  }
  if (toolName === "codemode") {
    const code = args.code;
    if (typeof code === "string") {
      // First non-comment, non-blank line — the options line (`//!...`) is skipped.
      const line = code.split("\n").map((l) => l.trim())
        .find((l) => l && !l.startsWith("//")) ?? "";
      return line.length <= 60 ? line : line.slice(0, 60) + "…";
    }
  }
  return null;
}

// Streaming editor for one assistant message: created by the first edit() (a turn with
// no text, e.g. only tool calls, never creates one), edited in place afterwards. Calls
// are serialized so the final edit can't race the first send and create a second
// message. Text longer than one event allows is shown cut during streaming, and split
// into follow-up messages on the final edit. XXX: a split can cut a Markdown code fence
// in half.
export function createEditor(api: ChatApi, roomId: string) {
  let id = "";
  let lastSent = "";
  let last: Promise<unknown> = Promise.resolve();
  const step = async (full: string, isFinal?: boolean) => {
    const [head, ...rest] = splitText(full);
    const text = rest.length && !isFinal ? head + " …" : head!;
    if (!id && !text.trim()) return; // whitespace-only (e.g. "\n\n" before a tool call): no bubble
    if (isFinal && text === lastSent) return; // already current: no redundant "edited"
    if (id) await api.edit(roomId, id, text, "md");
    else id = await api.send(roomId, text, "md");
    lastSent = text;
    if (isFinal) for (const chunk of rest) await api.send(roomId, chunk, "md");
  };
  return {
    edit(full: string, isFinal?: boolean): Promise<void> {
      const run = last.then(() => step(full, isFinal));
      last = run.catch(() => {});
      return run;
    },
  };
}

// ============================================================
// Gateway: all mutable state + business logic
// ============================================================

export class Gateway {
  piClient: PiClient | null = null;
  piStreaming = false;
  currentRelay: Relay | null = null;
  currentChatId = "";           // room id of the running prompt, "" when idle
  toolMessages: Map<string, { msgId: string; startText: string }> = new Map();
  lastPiError?: string;
  piErrorSent = false;
  turnToolCounts: Map<string, number> = new Map();
  typingOn = false;
  currentSessionId: string | null = null;
  sessionPicker: Map<string, SessionInfo> = new Map();
  allowedUser: string;
  homeRoom = ""; // the one room we talk in; set by the wiring at the bottom
  api: ChatApi;
  deleteFile: (path: string) => Promise<void> = unlink;
  startedAt = new Date();

  constructor(options: { allowedUser: string; api: ChatApi }) {
    this.allowedUser = options.allowedUser;
    this.api = options.api;
  }

  // Called by pi-client for every event, in order. Must never await
  // requestPi(): responses resolve on the same queue, so that would deadlock.
  handlePiEvent = async (event: PiEvent | PiResponse): Promise<void> => {
    const type = event.type;
    if (STREAMING_EVENTS.has(type)) {
      if (verbosity >= 3) dbg(3, `pi event type=${type}`);
      else streamingTick();
    } else {
      dbg(1, `pi event type=${type}`);
    }
    if (verbosity >= 3) {
      flushDots();
      console.error(`[pi] event JSON: ${JSON.stringify(event)}`);
    }

    // Responses to requestPi() are consumed by pi-client; anything left here
    // has an unknown id (e.g. arrived after pi restarted).
    if (type === "response") {
      dbg(1, `unmatched pi response: ${(event as PiResponse).command}`);
      return;
    }

    if (type === "message_update") {
      const delta = (event as PiEvent).assistantMessageEvent;
      if (delta?.type === "text_delta" && delta.delta) {
        this.currentRelay?.onDelta(delta.delta);
      } else if (delta?.type === "error") {
        const reason = delta.reason ?? "unknown";
        console.error(`[pi] stream error: ${reason}`);
        if (verbosity >= 3) {
          flushDots();
          console.error(`[pi] stream error JSON: ${JSON.stringify(event)}`);
        }
      }
      return;
    }

    if (type === "message_start") {
      const msg = (event as PiEvent).message;
      if (msg?.role === "assistant" && this.currentChatId) {
        if (this.currentRelay) {
          await this.currentRelay.onDone();
          this.currentRelay = null;
        }
        const editor = createEditor(this.api, this.currentChatId);
        this.currentRelay = createRelay({
          edit: (buf, isFinal) =>
            editor.edit(buf, isFinal).catch((err: Error) =>
              console.error(`[matrix] edit failed: ${err.message}`),
            ),
          debounceMs: EDIT_DEBOUNCE_MS,
          initialMs: EDIT_INITIAL_MS,
          log: (msg) => dbg(1, msg),
        });
      }
      return;
    }

    if (type === "message_end") {
      const msg = (event as PiEvent).message;
      if (msg?.stopReason === "error" && msg.errorMessage) {
        console.error(`[pi] message error: ${msg.errorMessage}`);
        if (verbosity >= 1) {
          console.error(`[pi] error context: stopReason=${msg.stopReason}`);
        }
        this.lastPiError = msg.errorMessage;
      }
      if (this.currentRelay) {
        const hadContent = await this.currentRelay.onDone();
        if (!hadContent && this.lastPiError && this.currentChatId && !this.piErrorSent) {
          await this.surfaceError(this.currentChatId, this.lastPiError);
        }
        this.currentRelay = null;
      }
      return;
    }

    // agent_end closes only one low-level agent run; retries/recovery may
    // continue after it. Use agent_settled (below) as the true idle signal.
    if (type === "agent_end") {
      dbg(1, `agent_end`);

      const messages = (event as PiEvent).messages;
      const errorMsg = messages?.find(m => m.stopReason === 'error')?.errorMessage;
      if (errorMsg && !this.lastPiError) {
        console.error(`[pi] agent error: ${errorMsg}`);
        if (verbosity >= 1) {
          console.error(`[pi] error context: messages=${messages?.length ?? 0}`);
        }
        this.lastPiError = errorMsg;
      }

      const hadContent = await this.currentRelay?.onDone();
      if (hadContent && this.lastPiError) {
        dbg(1, `agent ended with error but content was produced: ${this.lastPiError}`);
      }
      if (!hadContent && this.lastPiError && this.currentChatId && !this.piErrorSent) {
        await this.surfaceError(this.currentChatId, this.lastPiError);
      }

      if (this.turnToolCounts.size > 0 && this.currentChatId) {
        const entries = [...this.turnToolCounts.entries()];
        entries.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
        const total = entries.reduce((s, [, c]) => s + c, 0);
        const parts = entries.map(([n, c]) => c > 1 ? `${n} ×${c}` : n);
        const text = `🔧 ${total} tools used: ${parts.join(', ')}`;
        this.turnToolCounts.clear();
        this.api.send(this.currentChatId, text)
          .catch((err) => {
            console.error(`[matrix] tool summary send failed: ${err instanceof Error ? err.message : String(err)}`);
          });
      }

      this.currentRelay = null;
      this.lastPiError = undefined;
      this.piErrorSent = false;
      return;
    }

    if (type === "agent_settled") {
      dbg(1, `agent_settled`);
      this.piStreaming = false;
      this.stopTyping(this.currentChatId);
      this.currentChatId = "";
      return;
    }

    if (type === "tool_execution_start") {
      const e = event as PiEvent;
      const { toolName, toolCallId, args } = e;
      if (toolName && typeof toolName === 'string') {
        this.turnToolCounts.set(toolName, (this.turnToolCounts.get(toolName) ?? 0) + 1);
        if (this.currentChatId) {
          const preview = toolArgPreview(toolName, args as Record<string, unknown> | undefined);
          const text = preview ? `🔧 ${toolName} ${preview}` : `🔧 ${toolName}...`;
          try {
            const id = await this.api.send(this.currentChatId, text, undefined, true);
            if (toolCallId) this.toolMessages.set(toolCallId, { msgId: id, startText: text });
          } catch (err) {
            dbg(1, `[matrix] send tool start failed: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }
      return;
    }

    if (type === "tool_execution_end") {
      const e = event as PiEvent;
      const { toolName, toolCallId } = e;
      if (toolName && typeof toolName === 'string' && this.currentChatId) {
        const entry = toolCallId ? this.toolMessages.get(toolCallId) : undefined;
        if (entry) {
          this.api.edit(this.currentChatId, entry.msgId, entry.startText.replace("🔧", "✅"), undefined, true)
            .catch((err: Error) => {
              dbg(1, `[matrix] edit tool end failed: ${err.message}`);
            });
        }
      }
      return;
    }

    // Extension UI: only fire-and-forget notify is forwarded.
    // XXX: dialogs (select/confirm/input/editor) and other methods not handled
    if (type === "extension_ui_request") {
      const e = event as { method?: string; message?: unknown; notifyType?: string };
      if (e.method === "notify" && typeof e.message === "string") {
        const icon = e.notifyType === "error" ? "❌" : e.notifyType === "warning" ? "⚠️" : "ℹ️";
        await this.reply(this.currentChatId || this.homeRoom, `${icon} ${e.message}`);
      } else {
        dbg(1, `unhandled extension_ui_request method: ${e.method}`);
      }
      return;
    }

    // Known no-op events we deliberately ignore (avoid log noise):
    if (type === "agent_start" || type === "turn_start" || type === "turn_end") return;
    dbg(1, `unhandled pi event type: ${type}`);
  };

  // Shows an error as a new message. Called by handlePiEvent on message_end and agent_end; piErrorSent keeps it to once.
  async surfaceError(roomId: string, error: string): Promise<void> {
    try {
      await this.api.send(roomId, `❌ Error: ${error}`);
      this.piErrorSent = true;
    } catch (err) {
      console.error(`[matrix] error message failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // "typing…" for the length of a run: on at the start, off at the end. In between, the
  // client re-announces it after each message it posts (see MatrixClient.reannounceTyping).
  startTyping(roomId: string): void {
    this.typingOn = true;
    this.api.typing(roomId).catch((err: Error) => console.error(`[matrix] typing failed: ${err.message}`));
  }

  // Sends a command to pi and resolves with its response (never rejects).
  // Failures are logged here; callers decide what to show the user.
  async requestPi(cmd: Record<string, unknown>): Promise<PiResponse> {
    dbg(2, `requestPi: ${JSON.stringify(cmd)}`);
    const command = String(cmd.type);
    if (!this.piClient) {
      console.error(`[pi] cannot send ${command} (pi not connected)`);
      return { type: "response", command, success: false, error: "pi not connected" };
    }
    const resp = await this.piClient.request(cmd);
    if (!resp.success) console.error(`[pi] error (${command}): ${resp.error}`);
    else dbg(1, `pi response ok: ${command}`);
    return resp;
  }

  async reply(roomId: string, text: string, fmt?: "md" | "pre"): Promise<void> {
    await this.api.send(roomId, text, fmt).catch((err: Error) =>
      console.error(`[matrix] reply failed: ${err.message}`),
    );
  }

  // The run is over: turn the indicator off (left alone, it would stay up until it expires).
  stopTyping(roomId: string): void {
    if (!this.typingOn) return;
    this.typingOn = false;
    this.api.typing(roomId, false).catch((err: Error) => console.error(`[matrix] typing off failed: ${err.message}`));
  }

  // Resolves after pi's prompt response (preflight), not after the run.
  // Also called by steerPi() while a run may still be going (rejected steer,
  // e.g. an extension command like /undo, which pi refuses to queue): then the
  // run's state is left alone.
  async startPiSession(roomId: string, text: string): Promise<void> {
    dbg(1, `startPiSession room=${roomId} text="${text.slice(0, 80)}${text.length > 80 ? "..." : ""}"`);
    const busy = this.piStreaming;
    this.piStreaming = true;
    this.currentChatId = roomId;
    if (!busy) {
      this.lastPiError = undefined;
      this.piErrorSent = false;
      this.toolMessages.clear();
      this.startTyping(roomId);
    }

    const resp = await this.requestPi({ type: "prompt", message: text });
    const disposition = (resp.data as { disposition?: string } | undefined)?.disposition;
    if (resp.success && disposition !== "handled") return;

    // No run started (an extension command consumed the prompt, or pi rejected
    // it): no agent_settled will follow, so go idle here — unless a run was
    // already going, whose agent_settled still will.
    // XXX: messages steered while this prompt was in preflight stay queued in pi
    dbg(1, `prompt started no run (success=${resp.success} disposition=${disposition} busy=${busy})`);
    if (!busy) {
      this.piStreaming = false;
      this.currentChatId = "";
      this.stopTyping(roomId);
    }
    if (!resp.success) await this.reply(roomId, `❌ ${resp.error ?? "Prompt failed"}`);
  }

  // Steer a message into pi's current run. Falls back to a fresh prompt run if
  // pi rejects the steer (e.g. sent right at agent_end — piStreaming is only
  // cleared on agent_settled, so that race can happen) or an input handler
  // consumed it without starting work (disposition "handled").
  async steerPi(roomId: string, text: string): Promise<void> {
    const resp = await this.requestPi({ type: "steer", message: text });
    const disposition = (resp.data as { disposition?: string } | undefined)?.disposition;
    if (resp.success && disposition === "queued") return;
    dbg(1, `steer not queued (success=${resp.success} disposition=${disposition}), resending as prompt`);
    await this.startPiSession(roomId, text);
  }

  // Abort pi and drain its steering/follow-up queues. Called by /abort.
  // clear_queue is sent first so pi returns the queued texts instead of
  // running them after abort (abort alone continues the run with queued
  // messages remaining — pi RPC docs). Replies plain "🛑 Aborted." if the
  // clear_queue response takes longer than 1500ms.
  async abortPi(roomId: string): Promise<void> {
    this.currentRelay?.cancel();
    this.currentRelay = null;
    this.piStreaming = false;
    this.turnToolCounts.clear();
    const cleared = this.requestPi({ type: "clear_queue" });
    void this.requestPi({ type: "abort" });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), 1500); });
    const resp = await Promise.race([cleared, timeout]);
    clearTimeout(timer);
    const d = resp?.success ? resp.data as { steering?: string[]; followUp?: string[] } | undefined : undefined;
    const queued = (d?.steering?.length ?? 0) + (d?.followUp?.length ?? 0);
    await this.reply(roomId, queued ? `🛑 Aborted. Cleared ${queued} queued messages.` : "🛑 Aborted.");
  }

  resetSession(caller: string): void {
    dbg(1, `resetSession (${caller})`);
    this.currentRelay?.cancel();
    this.currentRelay = null;
    this.piStreaming = false;
    this.turnToolCounts.clear();
    this.toolMessages.clear();
    this.stopTyping(this.currentChatId);
    this.currentChatId = "";
    this.lastPiError = undefined;
    this.piErrorSent = false;
    this.currentSessionId = null;
  }

  scanRecentSessions(limit: number = 12, sessionDir?: string): SessionInfo[] {
    const dir = sessionDir ?? SESSION_DIR;
    dbg(1, `scanRecentSessions dir=${dir}`);

    const sessions = scanSessions(dir, limit);
    dbg(1, `scanRecentSessions: found ${sessions.length} sessions`);

    this.sessionPicker.clear();
    for (const s of sessions) {
      this.sessionPicker.set(s.id, s);
    }

    return sessions;
  }

  async switchToSession(roomId: string, sessionId: string): Promise<void> {
    const info = this.sessionPicker.get(sessionId);
    if (!info) {
      console.error(`[gateway] switchToSession: session ${sessionId} not in picker`);
      return;
    }

    dbg(1, `switchToSession: ${info.id} -> ${info.path}`);
    this.resetSession("switchToSession");
    const resp = await this.requestPi({ type: "switch_session", sessionPath: info.path });
    if (!resp.success) {
      await this.reply(roomId, `❌ Switch failed: ${resp.error ?? "unknown error"}`);
      return;
    }
    await this.cmdState(roomId);
    await this.cmdLast(roomId); // show where we left off (reuses /last)
  }

  // ------------------------------------------------------------
  // Slash command handlers — called from dispatchCommand() below. Each awaits
  // its pi response and replies to roomId. dispatchCommand fires them with
  // `void` and never awaits: awaiting a slow command (e.g. /compact) would
  // delay a following /abort.
  // ------------------------------------------------------------

  // Also called after /new, /del, /re and at startup
  async cmdState(roomId: string): Promise<void> {
    const resp = await this.requestPi({ type: "get_state" });
    if (!resp.success) {
      await this.reply(roomId, `❌ Status failed: ${resp.error ?? "unknown error"}`);
      return;
    }
    const data = resp.data as { sessionId?: string } | undefined;
    if (data?.sessionId) this.currentSessionId = data.sessionId;
    await this.showStatus(roomId, resp.data);
  }

  async cmdNew(roomId: string): Promise<void> {
    this.resetSession("/new");
    const resp = await this.requestPi({ type: "new_session" });
    if (!resp.success) {
      await this.reply(roomId, `❌ New session failed: ${resp.error ?? "unknown error"}`);
      return;
    }
    await this.reply(roomId, "🆕 New session. Ready to roll 🫡");
    await this.cmdState(roomId);
  }

  async cmdDel(roomId: string): Promise<void> {
    const sessionId = this.currentSessionId;
    if (sessionId) {
      try {
        let info = this.sessionPicker.get(sessionId);
        if (!info) {
          this.scanRecentSessions();
          info = this.sessionPicker.get(sessionId);
        }
        if (info) {
          await this.deleteFile(info.path);
          dbg(1, `deleteSession: unlinked ${info.path}`);
        } else {
          console.error(`[delete] session ${sessionId} not found in picker; skipping unlink`);
        }
      } catch (err: any) {
        if (err?.code !== "ENOENT") {
          console.error(`[delete] unlink failed: ${err?.message ?? err}`);
        }
      }
    } else {
      console.error("[delete] no current session ID to delete");
    }

    this.resetSession("/del");
    const resp = await this.requestPi({ type: "new_session" });
    if (!resp.success) {
      await this.reply(roomId, `❌ New session failed: ${resp.error ?? "unknown error"}`);
      return;
    }
    await this.reply(roomId, "🗑️ Session deleted. New session: standing by 🫡");
    await this.cmdState(roomId);
  }

  // /re lists recent sessions; /re <n> switches (replaces Telegram's inline keyboard)
  async cmdRe(roomId: string, arg: string): Promise<void> {
    if (!arg) {
      const sessions = this.scanRecentSessions();
      if (sessions.length === 0) {
        await this.reply(roomId, "📭 No previous sessions found.");
        return;
      }
      const lines = sessions.map((s, i) =>
        `${i + 1}. ${formatSessionDate(s.created)} - ${s.name ?? s.id.slice(-12)}`);
      await this.reply(roomId, `📋 Resume a session with /re <n>:\n\n${lines.join("\n")}`, "pre");
      return;
    }
    // Use the list /re showed (Map keeps scan order): rescanning could reorder it under the user.
    // Scan only if there is none yet, e.g. after a restart.
    if (this.sessionPicker.size === 0) this.scanRecentSessions();
    const info = [...this.sessionPicker.values()][parseInt(arg, 10) - 1];
    if (!info) {
      await this.reply(roomId, "❌ No such number. Run /re for the list.");
      return;
    }
    await this.reply(roomId, `📋 Resuming session: ${formatSessionDate(info.created)} - ${info.name ?? info.id.slice(-12)}`);
    await this.switchToSession(roomId, info.id);
  }

  async cmdSession(roomId: string): Promise<void> {
    const stats = this.requestPi({ type: "get_session_stats" });
    await this.cmdState(roomId);
    const resp = await stats;
    if (resp.success) await this.showStats(roomId, resp.data);
  }

  async cmdLast(roomId: string): Promise<void> {
    const resp = await this.requestPi({ type: "get_last_assistant_text" });
    if (!resp.success) {
      await this.reply(roomId, `❌ ${resp.error ?? "unknown error"}`);
      return;
    }
    await this.showLastMessage(roomId, resp.data);
  }

  async cmdName(roomId: string, name: string): Promise<void> {
    const resp = await this.requestPi({ type: "set_session_name", name });
    await this.reply(roomId, resp.success ? "✏️ Named." : `❌ Naming failed: ${resp.error ?? "unknown error"}`);
  }

  // /model lists; /model <filter> lists matches; /model <provider>/<id> (exact) switches
  async cmdModels(roomId: string, filter?: string): Promise<void> {
    const resp = await this.requestPi({ type: "get_available_models" });
    if (!resp.success) {
      await this.reply(roomId, `❌ ${resp.error ?? "unknown error"}`);
      return;
    }
    const models = (resp.data as { models?: ModelInfo[] } | undefined)?.models ?? [];
    const exact = filter ? models.find((m) => `${m.provider}/${m.id}`.toLowerCase() === filter.toLowerCase()) : undefined;
    if (exact) {
      await this.reply(roomId, await this.setModel(exact.provider!, exact.id!));
      return;
    }
    await this.showModels(roomId, models, filter);
  }

  async setModel(provider: string, modelId: string): Promise<string> {
    const resp = await this.requestPi({ type: "set_model", provider, modelId });
    return resp.success
      ? `✅ Model: ${provider}/${modelId}`
      : `❌ Model switch failed: ${resp.error ?? "unknown error"}`;
  }

  async cmdThinkingLevels(roomId: string): Promise<void> {
    const resp = await this.requestPi({ type: "get_available_thinking_levels" });
    if (!resp.success) {
      await this.reply(roomId, `❌ ${resp.error ?? "unknown error"}`);
      return;
    }
    const levels = (resp.data as { levels?: string[] } | undefined)?.levels ?? [];
    if (levels.length === 0) {
      await this.reply(roomId, "❌ No thinking levels available.");
      return;
    }
    await this.reply(roomId, `💭 Available thinking levels, set with /think <level>:\n\n${levels.join("\n")}`, "pre");
  }

  async cmdSetThinkingLevel(roomId: string, level: string): Promise<void> {
    const resp = await this.requestPi({ type: "set_thinking_level", level });
    await this.reply(roomId, resp.success
      ? `💭 Thinking level: ${level}`
      : `❌ Thinking level failed: ${resp.error ?? "unknown error"}`);
  }

  async cmdCompact(roomId: string, customInstructions?: string): Promise<void> {
    const cmd: Record<string, unknown> = { type: "compact" };
    if (customInstructions) cmd.customInstructions = customInstructions;
    const resp = await this.requestPi(cmd);
    if (!resp.success) {
      await this.reply(roomId, `❌ Compaction failed: ${resp.error ?? "unknown error"}`);
      return;
    }
    await this.showCompact(roomId, resp.data);
  }

  async cmdAbortBash(roomId: string): Promise<void> {
    const resp = await this.requestPi({ type: "abort_bash" });
    await this.reply(roomId, resp.success ? "🛑 Bash aborted." : `❌ ${resp.error ?? "unknown error"}`);
  }

  // !command / !!command from handleMessage
  async runBash(roomId: string, command: string, excludeFromContext: boolean): Promise<void> {
    const resp = await this.requestPi({ type: "bash", command, ...(excludeFromContext ? { excludeFromContext: true } : {}) });
    if (!resp.success) {
      await this.reply(roomId, `❌ Bash failed: ${resp.error ?? "unknown error"}`);
      return;
    }
    const d = resp.data as { output?: string; exitCode?: number; truncated?: boolean } | undefined;
    const header = `Exit code: ${d?.exitCode ?? "?"}${d?.truncated ? " (truncated)" : ""}`;
    const output = d?.output ?? "(no output)";
    await this.reply(roomId, `${header}\n\n${output}`, "pre"); // api.send splits long output
  }

  // Dispatches a known slash command; returns false for unknown ones, which
  // then pass through to pi as a prompt (skills, extension commands).
  // Telegram had a command menu; Matrix has none, so we only recognize the text.
  dispatchCommand(roomId: string, name: string, arg: string): boolean {
    dbg(1, `/${name} ${arg}`);
    switch (name) {
      case "new": void this.cmdNew(roomId); return true;
      case "abort": void this.abortPi(roomId); return true;
      case "abort_bash": void this.cmdAbortBash(roomId); return true;
      case "status": void this.showDaemonStatus(roomId); return true;
      case "session": void this.cmdSession(roomId); return true;
      case "last": void this.cmdLast(roomId); return true;
      case "del": void this.cmdDel(roomId); return true;
      case "re": void this.cmdRe(roomId, arg); return true;
      case "model": void this.cmdModels(roomId, arg || undefined); return true;
      case "compact": void this.cmdCompact(roomId, arg || undefined); return true;
      case "name":
        if (!arg) void this.reply(roomId, "ℹ️ Usage: /name <name>");
        else void this.cmdName(roomId, arg);
        return true;
      case "think":
        if (arg) void this.cmdSetThinkingLevel(roomId, arg);
        else void this.cmdThinkingLevels(roomId);
        return true;
      case "quit":
        void this.reply(roomId, "🫡 kklaw — station secured. Going dark.").then(() => process.exit(0));
        return true;
      default: return false;
    }
  }

  async showStatus(roomId: string, data: unknown): Promise<void> {
    const s = data as Record<string, unknown> | undefined;
    if (!s) return;

    const model = s.model as { provider?: string; modelId?: string; id?: string } | undefined;
    const modelName = model
      ? `${model.provider ?? "?"}/${model.modelId ?? model.id ?? "?"}`
      : "?";

    const sessionId = String(s.sessionId ?? "?");
    const sessionName = s.sessionName ? `"${s.sessionName}"` : "";
    const lines = [
      `🤖 Model:         ${modelName}`,
      `📋 Session:       ${sessionId}${sessionName ? ` (${sessionName})` : ""}`,
      `💬 Messages:      ${s.messageCount ?? 0}${s.pendingMessageCount ? ` (+${s.pendingMessageCount} pending)` : ""}`,
      `💭 Thinking:      ${s.thinkingLevel ?? "?"}`,
    ];
    if (s.sessionFile) lines.push(`📁 Session file:  ${String(s.sessionFile)}`);
    await this.reply(roomId, lines.join("\n"), "pre");
  }

  async showDaemonStatus(roomId: string): Promise<void> {
    const uptimeMs = Date.now() - this.startedAt.getTime();
    const uptimeH = Math.floor(uptimeMs / 3600000);
    const uptimeM = Math.floor((uptimeMs % 3600000) / 60000);
    const uptimeS = Math.floor((uptimeMs % 60000) / 1000);
    const uptimeStr = `${uptimeH}h ${String(uptimeM).padStart(2, "0")}m ${String(uptimeS).padStart(2, "0")}s`;
    const piStatus = this.piClient
      ? `running (pid=${this.piClient.pid ?? "?"})`
      : "not connected";
    const streaming = this.piStreaming ? "busy" : "idle";
    const lines = [
      `🖥️ Kklaw Daemon`,
      `⏱️ Uptime:        ${uptimeStr}`,
      `🔄 Pi:           ${piStatus}`,
      `📡 Pi streaming: ${streaming}`,
      `📁 Session:      ${this.currentSessionId ? this.currentSessionId.slice(-12) : "none"}`,
      `📑 Cached sessions: ${this.sessionPicker.size}`,
      `🔧 Active tools: ${this.toolMessages.size}`,
    ];
    await this.reply(roomId, lines.join("\n"), "pre");
  }

  async showLastMessage(roomId: string, data: unknown): Promise<void> {
    const d = data as Record<string, unknown> | undefined;
    if (!d) return;
    const text = d.text as string | null | undefined;
    await this.reply(roomId, text || "💬 (No assistant messages yet.)", text ? "md" : undefined);
  }

  async showModels(roomId: string, models: ModelInfo[], modelFilter?: string): Promise<void> {
    let list = models;
    if (modelFilter) {
      const filter = modelFilter.toLowerCase();
      list = models.filter(m =>
        (m.name ?? "").toLowerCase().includes(filter) ||
        (m.id ?? "").toLowerCase().includes(filter) ||
        `${m.provider ?? ""}/${m.id ?? ""}`.toLowerCase().includes(filter)
      );
      if (list.length === 0) {
        await this.reply(roomId, `No models matching "${modelFilter}".`);
        return;
      }
    } else if (list.length === 0) {
      await this.reply(roomId, "No models available.");
      return;
    }

    const lines = [modelFilter
      ? `🔍 Models matching "${modelFilter}" (switch with /model <provider>/<id>):`
      : `🤖 Available models (${list.length}), switch with /model <provider>/<id>:`, ""];
    for (const m of list) {
      const ctx = m.contextWindow ? `${(m.contextWindow / 1000).toFixed(0)}K` : "?";
      const modIcons = ["📝"];
      for (const mod of m.input ?? []) {
        if (mod === "image") modIcons.push("🏙️");
        else if (mod === "audio") modIcons.push("🎤");
        else if (mod === "video") modIcons.push("🎬");
      }
      const costStr = m.cost ? `$${m.cost.input}/${m.cost.output}` : "?";
      lines.push(`${m.provider ?? "?"}/${m.id ?? "?"} — ${m.name ?? m.id ?? "?"}`);
      lines.push(`  ${modIcons.join("")}  ${costStr}  ${ctx}`);
    }
    // XXX: long lists become many messages (api.send splits); filter to narrow
    await this.reply(roomId, lines.join("\n"), "pre");
  }

  async showCompact(roomId: string, data: unknown): Promise<void> {
    const d = data as { tokensBefore?: number; estimatedTokensAfter?: number } | undefined;
    const tok = (n: number) => n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}K` : String(n);
    const lines = ["🗜️ Compacted"];
    if (d?.tokensBefore != null) {
      lines.push(`📥 Context before: ${tok(d.tokensBefore)} tokens`);
    }
    if (d?.estimatedTokensAfter != null) {
      lines.push(`🔄 Context after: ~${tok(d.estimatedTokensAfter)} tokens (est.)`);
    }
    await this.reply(roomId, lines.join("\n"), "pre");
  }

  async showStats(roomId: string, data: unknown): Promise<void> {
    const s = data as Record<string, unknown> | undefined;
    if (!s) return;

    const tokens = s.tokens as Record<string, number> | undefined;
    const tok = (n: number) => n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}K` : String(n);

    const lines = [
      `📋 Session:       ${String(s.sessionId ?? "?")}`,
      `💬 Total messages: ${s.totalMessages ?? 0} (user: ${s.userMessages ?? 0}, assistant: ${s.assistantMessages ?? 0})`,
      `🔧 Tool calls:    ${s.toolCalls ?? 0} / results: ${s.toolResults ?? 0}`,
      `📥 Tokens in:     ${tokens ? tok(tokens.input!) : "?"}`,
      `📤 Tokens out:    ${tokens ? tok(tokens.output!) : "?"}`,
      `💾 Tokens cache:  ${tokens ? `r:${tok(tokens.cacheRead!)} w:${tok(tokens.cacheWrite!)}` : "?"}`,
      `📊 Tokens total:  ${tokens ? tok(tokens.total!) : "?"}`,
      `💰 Cost:          $${s.cost != null ? Number(s.cost).toFixed(4) : "?"}`,
    ];
    if (s.sessionFile) lines.push(`📁 Session file:  ${String(s.sessionFile)}`);
    await this.reply(roomId, lines.join("\n"), "pre");
  }

  injectPrompt(text: string, filename: string): void {
    const roomId = this.currentChatId || this.homeRoom;
    dbg(1, `injectPrompt file=${filename} room=${roomId} text="${text.slice(0, 80)}${text.length > 80 ? "..." : ""}"`);

    if (this.piStreaming) {
      dbg(1, `pi busy, steering injected prompt`);
      void this.steerPi(roomId, text);
      return;
    }

    void this.startPiSession(roomId, text);
  }

  // Access control: one user, one room. Everything else is ignored.
  // Called by the wiring below for every incoming message.
  accepts(sender: string, roomId: string): boolean {
    return sender === this.allowedUser && roomId === this.homeRoom;
  }

  // Called by the wiring below for every text message that passed accepts().
  async handleMessage(roomId: string, eventId: string, raw: string): Promise<void> {
    const text = raw.trim(); // one trimmed variable, so " !ls" and " /new" behave like "!ls" and "/new"
    if (!text) return;
    if (verbosity >= 2) dbg(2, `matrix msg: ${JSON.stringify({ roomId, eventId, text })}`);

    const cmd = /^\/(\w+)(?:\s+([\s\S]*))?$/.exec(text);
    if (cmd && this.dispatchCommand(roomId, cmd[1]!.toLowerCase(), (cmd[2] ?? "").trim())) return;

    if (text.startsWith("!")) {
      const excludeFromContext = text.startsWith("!!");
      const command = text.slice(excludeFromContext ? 2 : 1).trim();
      if (!command) {
        await this.reply(roomId, "Usage: !<command>");
        return;
      }
      void this.runBash(roomId, command, excludeFromContext);
      return;
    }

    this.routePrompt(roomId, eventId, text);
  }

  // Busy pi: steer the running turn and react 👀; idle: start a new run.
  // Called by handleMessage() and handleUpload().
  routePrompt(roomId: string, eventId: string, text: string): void {
    if (this.piStreaming) {
      dbg(1, `pi busy, steering message`);
      this.api.react(roomId, eventId, "👀").catch((err: Error) => dbg(1, `[matrix] react failed: ${err.message}`));
      void this.steerPi(roomId, text);
      return;
    }

    void this.startPiSession(roomId, text);
  }

  // A file pi dropped in the outbox, posted to the home room. Errors go to the room
  // (pi never sees them); the watcher deletes the file regardless.
  async sendOutbox(path: string, name: string): Promise<void> {
    try {
      const size = (await stat(path)).size;
      // A .md that fits one message reads better inline than as a download.
      if (name.endsWith(".md") && size <= MAX_BYTES) {
        await this.api.send(this.homeRoom, `**${name}**\n\n---\n\n${await readFile(path, "utf8")}`, "md");
        return;
      }
      if (size > MAX_UPLOAD_BYTES) throw new Error(`too large (limit ${MAX_UPLOAD_BYTES >> 20} MB)`);
      await this.api.sendFile(this.homeRoom, name, await readFile(path), Bun.file(path).type.split(";")[0]!);
    } catch (err) {
      console.error(`[outbox] ${name}: ${err instanceof Error ? err.message : String(err)}`);
      await this.reply(this.homeRoom, `❌ couldn't send ${name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // Photo/file/voice/video from the user (m.image etc.): saved to UPLOAD_DIR, then
  // pi is told the path (it reads the file itself, with its own tools). Called by the wiring.
  // XXX: photos are not passed to the model as ImageContent; pi must open the file.
  async handleUpload(roomId: string, eventId: string, content: Record<string, any>): Promise<void> {
    const dir = uploadDir();
    if (!dir) {
      await this.reply(roomId, "❌ UPLOAD_DIR is not set. Cannot save files.");
      return;
    }
    if (typeof content.url !== "string") {
      await this.reply(roomId, "❌ Attachment has no plain mxc:// url (encrypted room?).");
      return;
    }
    if ((content.info?.size ?? 0) > MAX_UPLOAD_BYTES) {
      await this.reply(roomId, `❌ File too large (limit ${MAX_UPLOAD_BYTES >> 20} MB).`);
      return;
    }
    // Newer clients: `filename` + `body` = caption; older: `body` = filename.
    const filename: string = content.filename ?? content.body ?? "";
    const caption = content.filename && content.body !== content.filename ? String(content.body ?? "") : "";
    // The name is user-controlled: basename + charset whitelist (no spaces: the path goes into a prompt) keep it inside `dir`.
    const safe = basename(filename).replace(/[^\w.-]+/g, "_").slice(-100) || "file";
    const path = join(dir, `${Date.now()}-${safe}`);
    try {
      await writeFile(path, await this.api.download(content.url, MAX_UPLOAD_BYTES), { mode: 0o600 }); // private photos
    } catch (err) {
      console.error(`[upload] ${err instanceof Error ? err.message : String(err)}`);
      await this.reply(roomId, `❌ Upload failed: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    dbg(1, `saved upload ${path}`);
    this.routePrompt(roomId, eventId, `file from user: ${path}${caption ? `\n${caption}` : ""}`);
  }
}

// ============================================================
// Matrix wiring & start (only when run as main)
// ============================================================

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) {
    console.error(`FATAL: ${name} not set`);
    process.exit(1);
  }
  return v;
}

if (import.meta.main) {
  (async () => {
  const homeserver = requireEnv("MATRIX_HOMESERVER");
  const user = requireEnv("MATRIX_USER");
  const password = requireEnv("MATRIX_PASSWORD");
  const allowedUser = requireEnv("MATRIX_ALLOWED_USER"); // full mxid, e.g. @me:example.org
  const deviceId = process.env.MATRIX_DEVICE_ID || "kklaw";

  const client = new MatrixClient(homeserver);
  // Never throws: retries (2s backoff) until the homeserver gives us a token.
  await client.ensureLogin({ user, password, deviceId, tokenFile: join(import.meta.dir, ".matrix-token.json") });
  console.error(`[matrix] logged in as ${client.userId}, allowed user ${allowedUser}`);

  dbg(1, `PI_PATH=${PI_PATH}`);

  const gateway = new Gateway({ allowedUser, api: client });

  function spawnPi(): void {
    const args = ["--mode", "rpc"];

    // Pass through all args except kklaw's own -v/-vv/-vvv. A `--` is dropped
    // too: optional, and bun strips it anyway when it follows the script name.
    args.push(...process.argv.slice(2).filter((a) => a !== "--" && !/^-v{1,3}$/.test(a)));

    dbg(1, `spawning pi: ${PI_PATH} ${args.join(" ")}`);

    gateway.piClient = createPiClient({
      path: PI_PATH,
      args,
      env: process.env,
      onEvent: gateway.handlePiEvent,
      onLine: (line) => dbg(3, `pi stdout: ${line}`),
      onStderr: (data) => process.stderr.write(`[pi] ${data}`),
      onExit: (code) => {
        gateway.piStreaming = false;
        gateway.currentRelay = null;
        console.error(`[pi] exited (code=${code}). Restarting in 1s...`);
        setTimeout(spawnPi, 1000);
      },
      onError: (err) => {
        gateway.piStreaming = false;
        gateway.currentRelay = null;
        console.error(`[pi] spawn error: ${err.message}`);
        setTimeout(spawnPi, 1000);
      },
    });

    dbg(1, `pi pid=${gateway.piClient.pid}`);
  }

  // Spawn pi before any network round-trips: a message arriving during startup must find it.
  spawnPi();

  // One user, one room: the home room is a DM with the allowed user. An invite
  // from them is accepted and becomes the home room (latest wins); at startup
  // we reuse an existing 2-member room, or create one and invite them.
  // Everything else (other senders, other rooms, other inviters) is ignored.
  let onReady!: () => void;
  const ready = new Promise<void>((r) => { onReady = r; });
  void client.startSync({
    onReady,
    async onInvite(roomId, inviter) {
      if (inviter !== allowedUser) { dbg(1, `ignoring invite from ${inviter}`); return; }
      await client.join(roomId);
      gateway.homeRoom = roomId;
      console.error(`[matrix] joined ${roomId} (invite from ${inviter})`);
    },
    onMessage(m) {
      if (!gateway.accepts(m.sender, m.roomId)) {
        dbg(1, `ignored message from ${m.sender} in ${m.roomId}`);
        return;
      }
      if (m.edit) return;
      if (m.msgtype === "m.text") {
        void gateway.handleMessage(m.roomId, m.eventId, m.body);
      } else if (["m.image", "m.file", "m.audio", "m.video"].includes(m.msgtype)) {
        void gateway.handleUpload(m.roomId, m.eventId, m.content);
      }
    },
  }).catch((err) => {
    console.error(`FATAL: matrix sync: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });

  await ready;
  // The server can drop between the first sync and here; losing the daemon over it
  // costs every message until it is back, so retry instead of escaping to exit(1).
  while (!gateway.homeRoom) {
    try {
      gateway.homeRoom = (await client.findDm(allowedUser)) ?? (await client.createDm(allowedUser));
    } catch (err) {
      console.error(`[matrix] home room: ${err instanceof Error ? err.message : String(err)}; retry in 5s`);
      await Bun.sleep(5000);
    }
  }
  console.error(`[matrix] home room ${gateway.homeRoom}`);

  const upDir = uploadDir();
  if (upDir) await mkdir(upDir, { recursive: true, mode: 0o700 });

  void gateway.cmdState(gateway.homeRoom);
  gateway.reply(gateway.homeRoom, "🫡 kklaw — station green. Ready for tasking.");

  const watcher = new InjectWatcher(INJECT_DIR, (text, filename) => gateway.injectPrompt(text, filename));
  watcher.start();
  dbg(1, `inject watcher started dir=${INJECT_DIR}`);

  await new OutboxWatcher(OUTBOX_DIR, (path, name) => gateway.sendOutbox(path, name)).start();
  dbg(1, `outbox watcher started dir=${OUTBOX_DIR}`);

  console.log("kklaw gateway started");
  })().catch((err) => {
    console.error(`FATAL: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
