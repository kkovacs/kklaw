import { describe, it, expect, afterEach } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MatrixClient, MatrixError, splitText, tablesToCode, MAX_BYTES } from "../matrix";

// Stub fetch: `handler` gets (method, path, body) and returns [status, json], or HANG.
// HANG parks the caller forever: startSync() never returns, so a sync test ends by
// hanging its next request instead of awaiting a promise that cannot settle.
type Req = { method: string; path: string; body: any; auth?: string; bytes: number; type?: string };
const HANG = "hang";
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
function stub(handler: (r: Req) => [number, unknown] | typeof HANG): Req[] {
  const reqs: Req[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const r: Req = {
      method: init.method!, path: (({ pathname, search }) => pathname + search)(new URL(url)).replace("/_matrix/client/v3", ""),
      body: typeof init.body === "string" ? JSON.parse(init.body) : init.body, // raw Buffer for media uploads
      auth: (init.headers as Record<string, string>).authorization,
      type: (init.headers as Record<string, string>)["content-type"],
      bytes: init.body ? Buffer.byteLength(init.body as string) : 0,
    };
    reqs.push(r);
    const out = handler(r);
    if (out === HANG) return new Promise(() => {});
    const [status, json] = out;
    return new Response(JSON.stringify(json), { status });
  }) as unknown as typeof fetch;
  return reqs;
}
// Sync callbacks are fire-and-forget; wait for them instead of for startSync().
async function until(cond: () => boolean, ms = 1000): Promise<void> {
  for (const end = Date.now() + ms; !cond() && Date.now() < end;) await Bun.sleep(2);
}
const client = (token = "tok") => Object.assign(new MatrixClient("https://hs.example/"), { token, userId: "@bot:hs" });

describe("typing", () => {
  const TYPING = "/rooms/!r%3Ahs/typing/%40bot%3Ahs";
  const isTyping = (r: Req) => r.path === TYPING;
  const ok = () => [200, { event_id: "$x" }] as [number, unknown];

  it("on is one request with a 120 s timeout, off is one request", async () => {
    const reqs = stub(ok);
    await client().typing("!r:hs");
    await client().typing("!r:hs", false);
    expect(reqs.map((r) => [r.method, r.path, r.body])).toEqual([
      ["PUT", TYPING, { typing: true, timeout: 120000 }],
      ["PUT", TYPING, { typing: false }],
    ]);
  });

  it("after a message posted while typing is on: off at once, on again a moment later", async () => {
    const reqs = stub(ok);
    const c = client();
    c.retypeMs = 20;
    await c.typing("!r:hs");
    reqs.length = 0;
    await c.send("!r:hs", "🔧 bash ls");
    await Bun.sleep(5);
    expect(reqs.filter(isTyping).map((r) => r.body)).toEqual([{ typing: false }]); // the on has not come yet
    await Bun.sleep(40);
    expect(reqs.filter(isTyping).map((r) => r.body)).toEqual([{ typing: false }, { typing: true, timeout: 120000 }]);
  });

  it("no typing traffic for messages when typing is off or in another room", async () => {
    const reqs = stub(ok);
    const c = client();
    c.retypeMs = 10;
    await c.send("!r:hs", "hello"); // never on
    await c.typing("!other:hs");
    reqs.length = 0;
    await c.send("!r:hs", "hello");
    await c.typing("!r:hs", false); // off, then messages
    reqs.length = 0;
    await c.send("!r:hs", "hello");
    await Bun.sleep(30);
    expect(reqs.filter((r) => r.path.includes("/typing/"))).toEqual([]);
  });

  it("an explicit off cancels the pending re-announce (no 'typing…' after the run ended)", async () => {
    const reqs = stub(ok);
    const c = client();
    c.retypeMs = 20;
    await c.typing("!r:hs");
    await c.send("!r:hs", "last reply");
    await c.typing("!r:hs", false);
    reqs.length = 0;
    await Bun.sleep(50);
    expect(reqs.filter(isTyping)).toEqual([]);
  });

  it("edits count too (an edit hides it just like a new message)", async () => {
    const reqs = stub(ok);
    const c = client();
    c.retypeMs = 10;
    await c.typing("!r:hs");
    reqs.length = 0;
    await c.edit("!r:hs", "$e", "✅ bash ls");
    await Bun.sleep(30);
    expect(reqs.filter(isTyping).map((r) => r.body)).toEqual([{ typing: false }, { typing: true, timeout: 120000 }]);
  });

  it("files count as messages too", async () => {
    const reqs = stub((r) => r.path.includes("/upload") ? [200, { content_uri: "mxc://hs/u" }] : ok());
    const c = client();
    c.retypeMs = 10;
    await c.typing("!r:hs");
    reqs.length = 0;
    await c.sendFile("!r:hs", "a.txt", Buffer.from("x"), "text/plain");
    await Bun.sleep(30);
    expect(reqs.filter(isTyping).map((r) => r.body)).toEqual([{ typing: false }, { typing: true, timeout: 120000 }]);
  });
});

describe("react", () => {
  it("annotates the event with the emoji", async () => {
    const reqs = stub(() => [200, { event_id: "$reaction" }]);
    await client().react("!r:hs", "$msg", "👀");
    expect(reqs[0]!.path).toContain("/send/m.reaction/");
    expect(reqs[0]!.body).toEqual({ "m.relates_to": { rel_type: "m.annotation", event_id: "$msg", key: "👀" } });
  });
});

describe("sendFile", () => {
  it("uploads the raw bytes, then posts image/audio/video as their msgtype and the rest as m.file", async () => {
    const reqs = stub((r) => r.path.includes("/upload") ? [200, { content_uri: "mxc://hs/up1" }] : [200, { event_id: "$x" }]);
    await client().sendFile("!r:hs", "cat photo.png", Buffer.from("PNG"), "image/png");
    await client().sendFile("!r:hs", "a.pdf", Buffer.from("PDF"), "application/pdf");
    const [up, ev, , ev2] = reqs;
    expect(up!.path).toBe("/_matrix/media/v3/upload?filename=cat%20photo.png");
    expect(up!.auth).toBe("Bearer tok");
    expect(up!.type).toBe("image/png");
    expect(Buffer.from(up!.body as Buffer).toString()).toBe("PNG");
    expect(ev!.body).toEqual({ msgtype: "m.image", body: "cat photo.png", url: "mxc://hs/up1", info: { mimetype: "image/png", size: 3 } });
    expect(ev2!.body.msgtype).toBe("m.file");
  });

  it("throws on a rejected upload and posts no message", async () => {
    const reqs = stub(() => [413, { errcode: "M_TOO_LARGE", error: "too big" }]);
    await expect(client().sendFile("!r:hs", "a.bin", Buffer.from("x"), "application/octet-stream")).rejects.toThrow("M_TOO_LARGE");
    expect(reqs).toHaveLength(1);
  });
});

describe("splitText", () => {
  it("budgets bytes, not characters: every event, even as an edit (3 copies), fits 64 KiB for ASCII, CJK and emoji", async () => {
    // "a" + emoji shifts the cut by one byte: a lone surrogate would "fit" (3 bytes) mid-pair
    for (const [pre, ch] of [["", "a"], ["", "字"], ["", "😀"], ["a", "😀"]] as const) {
      const reqs = stub(() => [200, { event_id: "$x" }]);
      const text = pre + ch.repeat(Math.ceil((MAX_BYTES * 3) / ch.length));
      const parts = splitText(text);
      expect(parts.length).toBeGreaterThan(1);
      for (const p of parts) {
        expect(Buffer.byteLength(p)).toBeLessThanOrEqual(MAX_BYTES);
        expect(p.isWellFormed()).toBe(true); // no surrogate pair cut in half
      }
      expect(parts.join("")).toBe(text);
      await client().edit("!r:hs", "$e", parts[0]!, "md");
      await client().send("!r:hs", parts[0]!, "md");
      for (const r of reqs) expect(r.bytes).toBeLessThan(60000);
    }
  });

  it("keeps short text whole; splits long text at newlines, losing nothing", () => {
    expect(splitText("short")).toEqual(["short"]);
    const text = Array.from({ length: 50 }, (_, i) => `line ${i}`.padEnd(40, ".")).join("\n");
    const parts = splitText(text, 300);
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(300);
    expect(parts.join("\n")).toBe(text);
  });
});

describe("tables", () => {
  it("become aligned monospace blocks (mobile clients can't render HTML tables), honoring alignment", () => {
    const md = "Intro\n\n| Name | Qty | Note |\n|:-----|----:|:----:|\n| apple | 3 | ok |\n| kiwi | 12 | **hot** |\n\nOutro";
    expect(tablesToCode(md)).toBe([
      "Intro", "", "```",
      "Name  | Qty | Note",
      "------+-----+-----",
      "apple |   3 |  ok",
      "kiwi  |  12 | hot",
      "```", "", "Outro"].join("\n"));
  });

  it("leaves tables inside code fences and non-tables (pipes, rules) alone", () => {
    const fenced = "```\n| a | b |\n|---|---|\n| 1 | 2 |\n```";
    expect(tablesToCode(fenced)).toBe(fenced);
    const other = "a | b\n---\nuse x | y in shell";
    expect(tablesToCode(other)).toBe(other);
  });

  it("are sent as a code block in formatted_body, never as <table>; plain body is untouched", async () => {
    const reqs = stub(() => [200, { event_id: "$x" }]);
    const md = "| a | b |\n|---|---|\n| 1 | 2 |";
    await client().send("!r:hs", md, "md");
    expect(reqs[0]!.body.formatted_body).toContain("<pre><code>a | b");
    expect(reqs[0]!.body.formatted_body).not.toContain("<table");
    expect(reqs[0]!.body.body).toBe(md);
  });
});

describe("sending", () => {
  it("raw HTML in prose is shown literally, never rendered", async () => {
    const reqs = stub(() => [200, { event_id: "$x" }]);
    await client().send("!r:hs", "Use the <b> tag, not <div>.\n\n<script>alert(1)</script>", "md");
    const html = reqs[0]!.body.formatted_body as string;
    expect(html).toContain("Use the &lt;b&gt; tag, not &lt;div&gt;.");
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<b>");
  });

  it("md and pre messages carry formatted_body (Element ignores Markdown in bot messages); plain does not", async () => {
    const reqs = stub(() => [200, { event_id: "$x" }]);
    const c = client();
    await c.send("!r:hs", "**hi**", "md");
    await c.send("!r:hs", "a <b> & c", "pre");
    await c.send("!r:hs", "plain");
    expect(reqs[0]!.body).toMatchObject({ msgtype: "m.text", body: "**hi**", format: "org.matrix.custom.html" });
    expect(reqs[0]!.body.formatted_body).toContain("<strong>hi</strong>");
    expect(reqs[1]!.body.formatted_body).toBe("<pre>a &lt;b&gt; &amp; c</pre>");
    expect(reqs[2]!.body).toEqual({ msgtype: "m.text", body: "plain" });
    expect(reqs[0]!.auth).toBe("Bearer tok");
    expect(reqs[0]!.path).toStartWith("/rooms/!r%3Ahs/send/m.room.message/");
  });

  it("splits over-long text into several events and returns the first event id", async () => {
    let n = 0;
    const reqs = stub(() => [200, { event_id: `$e${++n}` }]);
    const id = await client().send("!r:hs", "x".repeat(MAX_BYTES * 2 + 5));
    expect(reqs.length).toBe(3);
    expect(id).toBe("$e1");
  });

  it("edit is an m.replace of the original event with the new content", async () => {
    const reqs = stub(() => [200, { event_id: "$x" }]);
    await client().edit("!r:hs", "$orig", "new text", "md");
    const b = reqs[0]!.body;
    expect(b["m.relates_to"]).toEqual({ rel_type: "m.replace", event_id: "$orig" });
    expect(b["m.new_content"].body).toBe("new text");
    expect(b["m.new_content"].formatted_body).toContain("new text");
    expect(b.body).toBe("* new text"); // fallback for clients without edit support
  });

  it("retries on 429 honoring retry_after_ms, then gives up on other errors", async () => {
    let n = 0;
    stub(() => (++n === 1 ? [429, { errcode: "M_LIMIT_EXCEEDED", retry_after_ms: 1 }] : [200, { event_id: "$x" }]));
    expect(await client().send("!r:hs", "hi")).toBe("$x");
    expect(n).toBe(2);
    stub(() => [403, { errcode: "M_FORBIDDEN", error: "nope" }]);
    await expect(client().send("!r:hs", "hi")).rejects.toBeInstanceOf(MatrixError);
  });
});

describe("room discovery", () => {
  it("findDm picks the room with exactly me and the user (not group rooms), else null; createDm makes a private DM", async () => {
    const members: Record<string, string[]> = {
      "!group:hs": ["@bot:hs", "@me:hs", "@other:hs"],
      "!other:hs": ["@bot:hs", "@other:hs"],
      "!dm:hs": ["@bot:hs", "@me:hs"],
    };
    const reqs = stub((r) => {
      if (r.path === "/joined_rooms") return [200, { joined_rooms: Object.keys(members) }];
      const room = decodeURIComponent(/\/rooms\/([^/]+)\/joined_members/.exec(r.path)![1]!);
      return [200, { joined: Object.fromEntries(members[room]!.map((u) => [u, {}])) }];
    });
    expect(await client().findDm("@me:hs")).toBe("!dm:hs");
    expect(await client().findDm("@nobody:hs")).toBeNull();
    stub(() => [200, { room_id: "!new:hs" }]);
    const reqs2 = stub(() => [200, { room_id: "!new:hs" }]);
    expect(await client().createDm("@me:hs")).toBe("!new:hs");
    expect(reqs2[0]!.body).toEqual({ is_direct: true, invite: ["@me:hs"], preset: "trusted_private_chat" });
    expect(reqs.length).toBeGreaterThan(0);
  });
});

describe("download", () => {
  const respond = (body: string, headers: Record<string, string> = {}, status = 200) => {
    const seen: { url: string; auth: string }[] = [];
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      seen.push({ url, auth: (init.headers as Record<string, string>).authorization! });
      return new Response(body, { status, headers });
    }) as unknown as typeof fetch;
    return seen;
  };

  it("fetches through the authenticated media endpoint with the bearer token", async () => {
    const seen = respond("bytes");
    const buf = await client().download("mxc://hs.example/AbC123", 100);
    expect(buf.toString()).toBe("bytes");
    expect(seen).toEqual([{ url: "https://hs.example/_matrix/client/v1/media/download/hs.example/AbC123", auth: "Bearer tok" }]);
  });

  it("rejects malformed urls, HTTP errors and files over the cap (declared or actual)", async () => {
    await expect(client().download("http://x/y", 10)).rejects.toThrow("bad mxc");
    respond("nope", {}, 404);
    await expect(client().download("mxc://hs/a", 10)).rejects.toThrow("404");
    respond("123456", { "content-length": "999" });
    await expect(client().download("mxc://hs/a", 5)).rejects.toThrow("too large");
    respond("123456"); // no content-length: caught after reading
    await expect(client().download("mxc://hs/a", 5)).rejects.toThrow("too large");
  });
});

describe("login", () => {
  const opts = (tokenFile: string) => ({ user: "bot", password: "pw", deviceId: "kklaw", tokenFile });
  const tmp = () => join(mkdtempSync(join(tmpdir(), "kklaw-mx-")), "token.json");
  const saved = (file: string, over: object = {}) => writeFileSync(file, JSON.stringify({ base: "https://hs.example", user: "bot", deviceId: "kklaw", token: "old", userId: "@bot:hs", ...over }));

  it("reuses a cached token that whoami accepts: no password login (Synapse rate-limits those)", async () => {
    const file = tmp(); saved(file);
    const reqs = stub((r) => r.path === "/account/whoami" ? [200, { user_id: "@bot:hs" }] : [500, {}]);
    const c = new MatrixClient("https://hs.example");
    await c.ensureLogin(opts(file));
    expect(reqs.map((r) => r.path)).toEqual(["/account/whoami"]);
    expect([c.token, c.userId]).toEqual(["old", "@bot:hs"]);
  });

  it("logs in with a fixed device id and rewrites the cache when the token was rejected", async () => {
    const file = tmp(); saved(file);
    const reqs = stub((r) => r.path === "/account/whoami" ? [401, { errcode: "M_UNKNOWN_TOKEN" }]
      : [200, { access_token: "fresh", user_id: "@bot:hs" }]);
    const c = new MatrixClient("https://hs.example");
    await c.ensureLogin(opts(file));
    expect(reqs[1]!.body).toMatchObject({ type: "m.login.password", identifier: { user: "bot" }, password: "pw", device_id: "kklaw" });
    expect(JSON.parse(readFileSync(file, "utf8")).token).toBe("fresh");
  });

  it("ignores a cache written for another user or device", async () => {
    const file = tmp(); saved(file, { user: "someone-else" });
    const reqs = stub(() => [200, { access_token: "fresh", user_id: "@bot:hs" }]);
    await new MatrixClient("https://hs.example").ensureLogin(opts(file));
    expect(reqs.map((r) => r.path)).toEqual(["/login"]);
  });

  it("retries instead of throwing when the server is down (or an auth proxy answers 401)", async () => {
    const file = tmp();
    let n = 0;
    const reqs = stub(() => (++n <= 3 ? [503, { errcode: "M_UNAVAILABLE" }] : [200, { access_token: "fresh", user_id: "@bot:hs" }]));
    const c = new MatrixClient("https://hs.example");
    c.loginRetryMs = 2; // the real backoff starts at 2s and doubles
    await c.ensureLogin(opts(file));
    expect(reqs.length).toBe(4);
    expect(c.token).toBe("fresh");
  });
});

describe("sync", () => {
  it("drops the first batch's messages, dispatches invites, then delivers new messages (not its own)", async () => {
    const msg = (sender: string, body: string, extra: object = {}) =>
      ({ type: "m.room.message", sender, event_id: `$${body}`, content: { msgtype: "m.text", body, ...extra } });
    const batches: any[] = [
      { next_batch: "s1", rooms: {
        invite: { "!inv:hs": { invite_state: { events: [{ type: "m.room.member", state_key: "@bot:hs", sender: "@me:hs" }] } } },
        join: { "!r:hs": { timeline: { events: [msg("@me:hs", "old")] } } } } },
      { next_batch: "s2", rooms: { join: { "!r:hs": { timeline: { events: [
        msg("@bot:hs", "mine"), msg("@me:hs", "new"),
        msg("@me:hs", "fixed", { "m.relates_to": { rel_type: "m.replace" } })] } } } } },
    ];
    const reqs = stub(() => batches.length ? [200, batches.shift()] : HANG);
    const seen: string[] = [];
    void client().startSync({
      onReady: () => seen.push("ready"),
      onInvite: (room, who) => { seen.push(`invite ${room} ${who}`); },
      onMessage: (m) => seen.push(`${m.body}${m.edit ? " (edit)" : ""}`),
    });
    await until(() => seen.length === 4);
    expect(seen).toEqual(["invite !inv:hs @me:hs", "ready", "new", "fixed (edit)"]);
    expect(reqs[1]!.path).toContain("since=s1");
  });
});

describe("sync resilience", () => {
  const msg = (body: string) => ({ type: "m.room.message", sender: "@me:hs", event_id: `$${body}`, content: { msgtype: "m.text", body } });

  it("a failed invite (403 on join) is logged and skipped: the loop keeps delivering messages", async () => {
    const batches: any[] = [
      { next_batch: "s1", rooms: { invite: { "!stale:hs": { invite_state: { events: [{ type: "m.room.member", state_key: "@bot:hs", sender: "@me:hs" }] } } } } },
      { next_batch: "s2", rooms: { join: { "!r:hs": { timeline: { events: [msg("still alive")] } } } } },
    ];
    stub(() => batches.length ? [200, batches.shift()] : HANG);
    const seen: string[] = [];
    void client().startSync({
      onReady: () => {},
      onInvite: () => { throw new MatrixError(403, "M_FORBIDDEN", "nope"); },
      onMessage: (m) => seen.push(m.body),
    });
    await until(() => seen.length === 1);
    expect(seen).toEqual(["still alive"]);
  });

  it("a 401 is not fatal: it logs in again and resumes syncing", async () => {
    const steps: any[] = [
      [200, { next_batch: "s1", rooms: {} }],
      [401, { errcode: "M_UNKNOWN_TOKEN", error: "soft logout" }], // proxy restart
      [200, { next_batch: "s2", rooms: { join: { "!r:hs": { timeline: { events: [msg("after the outage")] } } } } }],
    ];
    let logins = 0;
    const reqs = stub((r) => {
      if (r.path === "/login") { logins++; return [200, { access_token: `tok${logins}`, user_id: "@bot:hs" }]; }
      return steps.length ? steps.shift() : HANG;
    });
    const c = client();
    await c.ensureLogin({ user: "bot", password: "pw", deviceId: "kklaw" });
    const seen: string[] = [];
    void c.startSync({ onReady: () => seen.push("ready"), onInvite: () => {}, onMessage: (m) => seen.push(m.body) });
    await until(() => seen.length === 2);
    expect(seen).toEqual(["ready", "after the outage"]);
    // (a 6th request, parked on HANG, may already be in flight)
    expect(reqs.slice(0, 5).map((r) => r.path.split("?")[0])).toEqual(["/login", "/sync", "/sync", "/login", "/sync"]);
    expect(reqs[4]!.auth).toBe("Bearer tok2"); // the retried sync uses the new token
  });

  it("a stale since token (M_UNKNOWN_POS) is dropped without losing the recovery batch", async () => {
    const steps: any[] = [
      [200, { next_batch: "s1", rooms: {} }],
      [400, { errcode: "M_UNKNOWN_POS" }],
      [200, { next_batch: "s9", rooms: { join: { "!r:hs": { timeline: { events: [msg("late but delivered")] } } } } }],
    ];
    const reqs = stub(() => (steps.length ? steps.shift() : HANG));
    const seen: string[] = [];
    void client().startSync({ onReady: () => seen.push("ready"), onInvite: () => {}, onMessage: (m) => seen.push(m.body) });
    await until(() => seen.length === 2);
    expect(seen).toEqual(["ready", "late but delivered"]); // not treated as a first batch
    expect(reqs[1]!.path).toContain("since=s1");
    expect(reqs[2]!.path).not.toContain("since="); // reset: no since at all
    expect(reqs[3]!.path).toContain("since=s9");
  });

  it("other errors (network, 5xx, 403) retry after syncRetryMs instead of ending the loop", async () => {
    const steps: any[] = [[503, {}], [403, { errcode: "M_FORBIDDEN" }], [200, { next_batch: "s1", rooms: {} }]];
    const reqs = stub(() => (steps.length ? steps.shift() : HANG));
    const c = client();
    c.syncRetryMs = 2;
    const seen: string[] = [];
    void c.startSync({ onReady: () => seen.push("ready"), onInvite: () => {}, onMessage: () => {} });
    await until(() => seen.length === 1);
    expect(seen).toEqual(["ready"]);
    expect(reqs.length).toBeGreaterThanOrEqual(3); // 503, 403, then the first real batch
  });
});

