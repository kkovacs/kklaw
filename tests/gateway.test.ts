import { describe, it, expect, beforeEach, afterAll } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Gateway, createEditor } from "../index";
import { MAX_BYTES } from "../matrix";
import type { PiResponse } from "../pi-client";
import type { SessionInfo } from "../sessions";
import { fakeApi, loadFixtureLines } from "./helpers";

const ROOM = "!home:x";

// Gateway wired to a fake chat API and a fake pi: requestPi() records commands and
// answers success (prompt -> "started", steer -> "queued"); `respond` overrides per command.
const DISPOSITION: Record<string, string> = { prompt: "started", steer: "queued" };
function setup(respond?: (cmd: Record<string, unknown>) => Partial<PiResponse> | undefined) {
  const { api, calls, sent, typings } = fakeApi();
  const gateway = new Gateway({ allowedUser: "@me:x", api });
  gateway.homeRoom = ROOM;
  const piCommands: Record<string, unknown>[] = [];
  gateway.requestPi = async (cmd) => {
    piCommands.push(cmd);
    const disposition = DISPOSITION[String(cmd.type)];
    return {
      type: "response", command: String(cmd.type), success: true,
      ...(disposition ? { data: { disposition } } : {}),
      ...respond?.(cmd),
    };
  };
  return { gateway, api, calls, sent, typings, piCommands };
}

type Ev = Parameters<Gateway["handlePiEvent"]>[0];
const feed = async (g: Gateway, ...events: object[]) => { for (const e of events) await g.handlePiEvent(e as Ev); };
const settle = () => new Promise((r) => setTimeout(r, 10)); // commands are fired with `void`
const assistantStart = { type: "message_start", message: { role: "assistant" } };
const delta = (d: string) => ({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: d } });

describe("streaming a reply", () => {
  it("replays a recorded pi run: one Markdown reply message, no placeholder, then idle", async () => {
    const { gateway, calls } = setup();
    await gateway.startPiSession(ROOM, "Hello robot!");
    for (const line of loadFixtureLines("hello-robot.jsonl")) await feed(gateway, JSON.parse(line));
    await feed(gateway, { type: "agent_settled" }); // fixture predates agent_settled
    // The fixture reply ends inside the initial window, so its single write is the final one:
    // no id yet, and no redundant m.replace (which would show an "edited" badge).
    expect(calls.filter((c) => c[0] === "send")).toHaveLength(1);
    expect(calls.filter((c) => c[0] === "edit")).toHaveLength(0);
    const last = calls.filter((c) => c[0] === "send").at(-1)!;
    expect(last[2]).toStartWith("\n\nHello! I'm here to help with your kklaw project");
    expect(last[2]).toEndWith("Just let me know what you need!");
    expect(last[3]).toBe("md");
    expect(gateway.piStreaming).toBe(false);
    expect(gateway.currentChatId).toBe("");
  });

  it("splits text over the per-event limit into follow-up messages on the final edit", async () => {
    const { gateway, calls } = setup();
    await gateway.startPiSession(ROOM, "go");
    const line = "x".repeat(99) + "\n";
    const text = line.repeat(Math.ceil((MAX_BYTES * 2.5) / line.length));
    await feed(gateway, assistantStart, delta(text), { type: "message_end", message: {} });
    // Whole reply inside the initial window: the final edit is also the first write (a send).
    const sends = calls.filter((c) => c[0] === "send");
    const parts = sends.map((c) => c[2] as string);
    expect(parts.length).toBe(3); // first part + two follow-ups
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(MAX_BYTES);
    expect(parts.join("\n").trimEnd()).toBe(text.trimEnd());
  });

  it("holds the first chunk for the initial delay, then streams as edits of that message", async () => {
    const { gateway, calls } = setup();
    await gateway.startPiSession(ROOM, "go");
    await feed(gateway, assistantStart, delta("Yes"));
    expect(calls.filter((c) => c[0] === "send")).toHaveLength(0); // nothing yet: "Yes" alone is not a message
    await Bun.sleep(560); // EDIT_INITIAL_MS (500) plus slack
    expect(calls.filter((c) => c[0] === "send")).toHaveLength(1);
    await feed(gateway, delta(" it is"));
    await gateway.currentRelay!.onDone();
    const edits = calls.filter((c) => c[0] === "edit");
    expect(edits.length).toBe(1);
    const edit = edits.at(-1)!;
    expect(edit[2]).toBe("$e1"); // same message the first chunk created
    expect(edit[3]).toBe("Yes it is");
  });

  it("shows a pi error as a message, exactly once, when no text was produced", async () => {
    const { gateway, calls } = setup();
    await gateway.startPiSession(ROOM, "go");
    await feed(gateway, assistantStart,
      { type: "message_end", message: { stopReason: "error", errorMessage: "boom" } },
      { type: "agent_end", messages: [{ stopReason: "error", errorMessage: "boom" }] });
    const errors = calls.filter((c) => JSON.stringify(c).includes("Error: boom"));
    expect(errors).toEqual([["send", ROOM, "❌ Error: boom", undefined, false]]);
  });

  it("a tool-call-only message creates no chat message at all (no 'Message deleted' tombstones)", async () => {
    const { gateway, calls } = setup();
    await gateway.startPiSession(ROOM, "go");
    await feed(gateway, assistantStart, { type: "message_end", message: {} });
    expect(calls).toEqual([]);
  });

  it("sends a second assistant message as a new chat message, not an edit of the first", async () => {
    const { gateway, calls } = setup();
    await gateway.startPiSession(ROOM, "go");
    await feed(gateway, assistantStart, delta("one"), { type: "message_end", message: {} },
      assistantStart, delta("two"), { type: "message_end", message: {} });
    // Identical text is not re-sent as a final edit (no redundant "edited" badge).
    expect(calls.map((c) => c.slice(0, 4))).toEqual([
      ["send", ROOM, "one", "md"],
      ["send", ROOM, "two", "md"], // a new message, not an edit of $e1
    ]);
  });

  it("a whitespace-only text block (\"\\n\\n\" before a tool call) creates no message and no edit", async () => {
    const { gateway, calls } = setup();
    await gateway.startPiSession(ROOM, "go");
    await feed(gateway, assistantStart, delta("\n\n"), { type: "message_end", message: {} });
    expect(calls).toEqual([]);
  });

  it("shows tool calls as 🔧 then ✅ edit, plus a summary at agent_end", async () => {
    const { gateway, calls } = setup();
    await gateway.startPiSession(ROOM, "go");
    await feed(gateway,
      { type: "tool_execution_start", toolName: "bash", toolCallId: "t1", args: { command: "ls -la\nmore" } },
      { type: "tool_execution_end", toolName: "bash", toolCallId: "t1" },
      { type: "agent_end", messages: [] });
    await settle();
    // all tool noise is m.notice (no push notification): starts, their ✅ edits, the summary
    expect(calls).toContainEqual(["send", ROOM, "🔧 bash ls -la", undefined, true]);
    expect(calls).toContainEqual(["edit", ROOM, "$e1", "✅ bash ls -la", undefined, true]);
    expect(calls).toContainEqual(["send", ROOM, "🔧 1 tools used: bash", undefined, true]);
  });

  it("forwards extension notify events, ignores other UI requests", async () => {
    const { gateway, sent } = setup();
    await feed(gateway,
      { type: "extension_ui_request", method: "notify", message: "careful", notifyType: "warning" },
      { type: "extension_ui_request", method: "select" });
    expect(sent()).toEqual(["⚠️ careful"]); // no run active: falls back to the home room
  });

  it("typing goes on once at run start (no heartbeat) and off once at agent_settled", async () => {
    const { gateway, calls, typings } = setup();
    await gateway.startPiSession(ROOM, "go");
    expect(typings()).toBe(1);
    await gateway.startPiSession(ROOM, "steered fallback"); // run already going
    await feed(gateway, { type: "turn_start" }, { type: "message_end", message: {} });
    await Bun.sleep(30);
    expect(typings()).toBe(1);
    await feed(gateway, { type: "agent_settled" });
    expect(calls).toEqual([["typing off", ROOM]]);
    await feed(gateway, { type: "agent_settled" }); // already off: nothing more
    expect(calls).toEqual([["typing off", ROOM]]);
  });

  it("typing goes off on /new, and when no run started (extension command)", async () => {
    const a = setup();
    await a.gateway.startPiSession(ROOM, "go");
    a.gateway.resetSession("test");
    expect(a.calls).toEqual([["typing off", ROOM]]);

    const b = setup((c) => c.type === "prompt" ? { data: { disposition: "handled" } } : undefined);
    await b.gateway.startPiSession(ROOM, "/undo");
    expect(b.calls).toEqual([["typing off", ROOM]]);
  });

  it("a new run after settle starts typing again", async () => {
    const { gateway, typings } = setup();
    await gateway.startPiSession(ROOM, "go");
    await feed(gateway, { type: "agent_settled" });
    await gateway.startPiSession(ROOM, "again");
    expect(typings()).toBe(2);
  });
});

describe("routing incoming messages", () => {
  it("accepts only the allowed user, and only in the home room", () => {
    const { gateway } = setup();
    expect(gateway.accepts("@me:x", ROOM)).toBe(true);
    expect(gateway.accepts("@stranger:x", ROOM)).toBe(false);
    expect(gateway.accepts("@me:x", "!other:x")).toBe(false);
  });

  it("idle: starts a prompt, with no reaction (typing is the working signal)", async () => {
    const { gateway, calls, piCommands } = setup();
    await gateway.handleMessage(ROOM, "$m1", "hello pi");
    expect(piCommands).toEqual([{ type: "prompt", message: "hello pi" }]);
    expect(gateway.piStreaming).toBe(true);
    expect(gateway.currentChatId).toBe(ROOM);
    await settle();
    expect(calls).toEqual([]);
  });

  it("busy: steers and reacts 👀", async () => {
    const { gateway, calls, piCommands } = setup();
    gateway.piStreaming = true;
    await gateway.handleMessage(ROOM, "$m2", "also this");
    await settle();
    expect(piCommands).toEqual([{ type: "steer", message: "also this" }]);
    expect(calls).toContainEqual(["react", ROOM, "$m2", "👀"]);
  });

  it("busy but steer rejected: resends as a fresh prompt", async () => {
    const { gateway, piCommands } = setup((c) => c.type === "steer" ? { data: { disposition: "handled" } } : undefined);
    gateway.piStreaming = true;
    await gateway.handleMessage(ROOM, "$m3", "/undo");
    await settle();
    expect(piCommands.map((c) => c.type)).toEqual(["steer", "prompt"]);
  });

  it("prompt consumed by an extension ('handled'): goes idle, no agent_settled will come", async () => {
    const { gateway } = setup((c) => c.type === "prompt" ? { data: { disposition: "handled" } } : undefined);
    await gateway.startPiSession(ROOM, "/undo");
    expect(gateway.piStreaming).toBe(false);
    expect(gateway.currentChatId).toBe("");
  });

  it("injected prompts go to the home room (idle) or steer (busy)", async () => {
    const { gateway, piCommands } = setup();
    gateway.injectPrompt("wake up", "a.txt");
    await settle();
    expect(gateway.currentChatId).toBe(ROOM);
    gateway.injectPrompt("again", "b.txt");
    await settle();
    expect(piCommands.map((c) => c.type)).toEqual(["prompt", "steer"]);
  });
});

describe("slash commands and !bash", () => {
  it("/new, /think <level>, /compact <focus> map to their pi commands", async () => {
    const { gateway, piCommands } = setup();
    for (const t of ["/new", "/think high", "/compact keep the plan"]) await gateway.handleMessage(ROOM, "$m", t);
    await settle();
    expect(piCommands).toContainEqual({ type: "new_session" });
    expect(piCommands).toContainEqual({ type: "set_thinking_level", level: "high" });
    expect(piCommands).toContainEqual({ type: "compact", customInstructions: "keep the plan" });
  });

  it("unknown slash commands pass through to pi as a prompt (skills, extensions)", async () => {
    const { gateway, piCommands } = setup();
    await gateway.handleMessage(ROOM, "$m", "/skill:foo bar");
    expect(piCommands).toEqual([{ type: "prompt", message: "/skill:foo bar" }]);
  });

  it("! runs bash and shows output as preformatted text; !! excludes it from context", async () => {
    const { gateway, calls, piCommands } = setup((c) => c.type === "bash" ? { data: { output: "hi\n", exitCode: 0 } } : undefined);
    await gateway.handleMessage(ROOM, "$m", "!echo hi");
    await gateway.handleMessage(ROOM, "$m", "!!echo hi");
    await settle();
    expect(piCommands).toEqual([
      { type: "bash", command: "echo hi" },
      { type: "bash", command: "echo hi", excludeFromContext: true },
    ]);
    expect(calls).toContainEqual(["send", ROOM, "Exit code: 0\n\nhi\n", "pre", false]);
  });

  describe("/re", () => {
    const sessions: SessionInfo[] = [
      { path: "/s/a.jsonl", id: "a", created: "2026-01-01T10:00:00Z", name: "alpha", mtime: 2 },
      { path: "/s/b.jsonl", id: "b", created: "2026-01-02T11:00:00Z", mtime: 1 },
    ];
    const withSessions = () => {
      const t = setup((c) => c.type === "get_last_assistant_text" ? { data: { text: "bye" } } : undefined);
      const st = { scans: 0 };
      t.gateway.scanRecentSessions = () => {
        st.scans++;
        t.gateway.sessionPicker = new Map(sessions.map((s) => [s.id, s]));
        return sessions;
      };
      return { ...t, st };
    };

    it("lists numbered sessions; /re <n> then switches to that one without rescanning", async () => {
      const { gateway, sent, piCommands, st } = withSessions();
      await gateway.handleMessage(ROOM, "$m", "/re");
      await settle();
      expect(sent()[0]).toContain("1. 2026-01-01 10:00 - alpha\n2. 2026-01-02 11:00 - b");
      await gateway.handleMessage(ROOM, "$m", "/re 2");
      await settle();
      expect(piCommands).toContainEqual({ type: "switch_session", sessionPath: "/s/b.jsonl" });
      await gateway.handleMessage(ROOM, "$m", "/re 9");
      await settle();
      expect(sent().at(-1)).toContain("No such number");
      expect(st.scans).toBe(1); // a rescan could reorder the list under the user
    });

    it("/re <n> works as the very first command (e.g. after a restart)", async () => {
      const { gateway, piCommands, st } = withSessions();
      await gateway.handleMessage(ROOM, "$m", "/re 1");
      await settle();
      expect(piCommands).toContainEqual({ type: "switch_session", sessionPath: "/s/a.jsonl" });
      expect(st.scans).toBe(1);
    });

    it("/re <n> ends with the last assistant message, as /last would show it", async () => {
      const { gateway, sent, piCommands } = withSessions();
      await gateway.handleMessage(ROOM, "$m", "/re 1");
      await settle();
      expect(piCommands.at(-1)).toEqual({ type: "get_last_assistant_text" });
      expect(sent().at(-1)).toBe("bye");
    });
  });

  it("surrounding whitespace does not matter: ' !ls' is bash, ' /new' is a command", async () => {
    const { gateway, piCommands } = setup((c) => c.type === "bash" ? { data: { output: "", exitCode: 0 } } : undefined);
    await gateway.handleMessage(ROOM, "$m", "  !ls ");
    await gateway.handleMessage(ROOM, "$m", " /new");
    await settle();
    expect(piCommands.map((c) => c.type)).toEqual(expect.arrayContaining(["bash", "new_session"]));
    expect(piCommands.some((c) => c.type === "prompt")).toBe(false);
  });

  it("/model <filter> lists matches; /model <provider>/<id> switches", async () => {
    const models = [
      { provider: "openrouter", id: "xiaomi/mimo", name: "Mimo" },
      { provider: "openrouter", id: "other/model", name: "Other" },
    ];
    const { gateway, sent, piCommands } = setup((c) => c.type === "get_available_models" ? { data: { models } } : undefined);
    await gateway.handleMessage(ROOM, "$m", "/model mimo");
    await settle();
    expect(sent()[0]).toContain("openrouter/xiaomi/mimo");
    expect(sent()[0]).not.toContain("other/model");
    await gateway.handleMessage(ROOM, "$m", "/model openrouter/other/model");
    await settle();
    expect(piCommands).toContainEqual({ type: "set_model", provider: "openrouter", modelId: "other/model" });
  });
});

describe("uploads from the user", () => {
  // Bun loads .env for tests too: never write into the real UPLOAD_DIR.
  const dir = mkdtempSync(join(tmpdir(), "kklaw-up-"));
  beforeEach(() => { process.env.UPLOAD_DIR = dir; });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const savedPath = (cmd: Record<string, unknown> | undefined) => /^file from user: (\S+)/.exec(String(cmd?.message))?.[1] ?? "";

  it("saves the file and prompts pi with its path plus the caption", async () => {
    const { gateway, calls, piCommands } = setup();
    await gateway.handleUpload(ROOM, "$m", { msgtype: "m.image", url: "mxc://hs/abc", filename: "cat.jpg", body: "look at this", info: { size: 10 } });
    expect(calls).toContainEqual(["download", "mxc://hs/abc"]);
    const path = savedPath(piCommands[0]);
    expect(path).toMatch(/\/\d+-cat\.jpg$/);
    expect(readFileSync(path, "utf8")).toBe("file-bytes");
    expect(statSync(path).mode & 0o777).toBe(0o600); // private photos
    expect(piCommands[0]).toEqual({ type: "prompt", message: `file from user: ${path}\nlook at this` });
  });

  it("no caption when body is just the file name (old-style events, or new-style without caption)", async () => {
    const { gateway, piCommands } = setup();
    await gateway.handleUpload(ROOM, "$m", { msgtype: "m.file", url: "mxc://hs/abc", body: "report.pdf" });
    await gateway.handleUpload(ROOM, "$m", { msgtype: "m.file", url: "mxc://hs/abc", body: "report.pdf", filename: "report.pdf" });
    for (const c of piCommands) expect(c.message).toMatch(/^file from user: \S+-report\.pdf$/);
    expect(piCommands.length).toBe(2);
  });

  it("keeps hostile file names inside the upload dir", async () => {
    const { gateway, piCommands } = setup();
    await gateway.handleUpload(ROOM, "$m", { msgtype: "m.file", url: "mxc://hs/abc", body: "../../etc/pass wd" });
    const path = savedPath(piCommands[0]);
    expect(dirname(path)).toBe(dir);
    expect(path).toEndWith("-pass_wd"); // no spaces: the path goes into a prompt
    expect(existsSync(path)).toBe(true);
  });

  it("busy pi: the file notice is steered into the run and reacted to with 👀", async () => {
    const { gateway, calls, piCommands } = setup();
    gateway.piStreaming = true;
    await gateway.handleUpload(ROOM, "$m9", { msgtype: "m.audio", url: "mxc://hs/v", body: "voice.ogg" });
    await settle();
    expect(piCommands[0]!.type).toBe("steer");
    expect(calls).toContainEqual(["react", ROOM, "$m9", "👀"]);
  });

  it("refuses without prompting pi: no UPLOAD_DIR, too large, failed download", async () => {
    const mxc = { msgtype: "m.file", url: "mxc://hs/abc", body: "a.bin" };
    let t = setup();
    delete process.env.UPLOAD_DIR;
    await t.gateway.handleUpload(ROOM, "$m", mxc);
    expect(t.sent().at(-1)).toContain("UPLOAD_DIR is not set");
    expect(t.piCommands).toEqual([]);

    process.env.UPLOAD_DIR = dir;
    t = setup();
    await t.gateway.handleUpload(ROOM, "$m", { ...mxc, info: { size: 60 * 1024 * 1024 } });
    expect(t.sent().at(-1)).toContain("too large");
    expect(t.calls.some((c) => c[0] === "download")).toBe(false);
    expect(t.piCommands).toEqual([]);

    t = setup();
    t.api.download = async () => { throw new Error("download failed: 404"); };
    await t.gateway.handleUpload(ROOM, "$m", mxc);
    expect(t.sent().at(-1)).toContain("❌ Upload failed: download failed: 404");
    expect(t.piCommands).toEqual([]);
  });
});

describe("outbox: files pi sends to the user", () => {
  const dir = mkdtempSync(join(tmpdir(), "kklaw-out-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("posts the file to the home room with its mime type", async () => {
    const { gateway, calls } = setup();
    writeFileSync(join(dir, "notes.txt"), "hello");
    await gateway.sendOutbox(join(dir, "notes.txt"), "notes.txt");
    expect(calls).toEqual([["sendFile", ROOM, "notes.txt", "hello", "text/plain"]]);
  });

  it("tells the room (not pi) when it can't send: too large, or the upload fails", async () => {
    const t = setup();
    writeFileSync(join(dir, "big.bin"), "");
    truncateSync(join(dir, "big.bin"), 51 * 1024 * 1024);
    await t.gateway.sendOutbox(join(dir, "big.bin"), "big.bin");
    expect(t.sent().at(-1)).toContain("❌ couldn't send big.bin: too large");
    expect(t.calls.some((c) => c[0] === "sendFile")).toBe(false);

    t.api.sendFile = async () => { throw new Error("413 M_TOO_LARGE: nope"); };
    await t.gateway.sendOutbox(join(dir, "notes.txt"), "notes.txt");
    expect(t.sent().at(-1)).toContain("❌ couldn't send notes.txt: 413 M_TOO_LARGE");
    expect(t.piCommands).toEqual([]);
  });
});

describe("createEditor", () => {
  it("creates the message on the first edit and edits it afterwards, even if the first send is slow", async () => {
    const { api, calls } = fakeApi();
    const slow = api.send;
    api.send = async (...a) => { await Bun.sleep(30); return slow(...a); };
    const ed = createEditor(api, ROOM);
    await Promise.all([ed.edit("par"), ed.edit("partial text", true)]); // final edit races the first send
    expect(calls.map((c) => c.slice(0, 4))).toEqual([["send", ROOM, "par", "md"], ["edit", ROOM, "$e1", "partial text"]]);
  });
});
