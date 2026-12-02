// matrix.ts — minimal Matrix client-server API client (fetch only, no SDK):
// login (cached token), /sync loop, send/edit/react/typing.
// Unencrypted rooms only. XXX: no E2EE (decided: private server, v1).
// Callers: index.ts (Gateway uses ChatApi; main wiring uses login/startSync).

import { readFileSync, writeFileSync } from "node:fs";

// Per-event text budget in UTF-8 BYTES, not characters (CJK is 3 bytes, emoji 4). The
// Matrix event limit is 64 KiB and an edit carries the text three times (formatted_body,
// new_content.body, new_content.formatted_body), so 3 x 12000 + fallback stays under it.
// Longer texts are split. XXX: text full of < > & grows 4-6x when HTML-escaped and could still overflow.
export const MAX_BYTES = 12000;

export type Fmt = "md" | "pre" | undefined;

// What Gateway needs from a chat transport.
export interface ChatApi {
  send(roomId: string, text: string, fmt?: Fmt, notice?: boolean): Promise<string>; // returns first event id
  edit(roomId: string, eventId: string, text: string, fmt?: Fmt, notice?: boolean): Promise<void>;
  typing(roomId: string, on?: boolean): Promise<void>; // on (default) or off
  react(roomId: string, eventId: string, emoji: string): Promise<void>;
  download(mxc: string, maxBytes: number): Promise<Buffer>; // attachment from the user
  sendFile(roomId: string, name: string, bytes: Buffer, mime: string): Promise<void>; // attachment to the user
}

// Synapse's maximum. The gateway turns typing on at run start and off at its end; only a
// crash (or a run with no message for this long) leaves it differently.
const TYPING_MS = 120000;

// A failed /sync is cheap (a GET with a dead token), so retry quickly.
// Password logins are rate-limited per IP (see ensureLogin), so those back off
// instead.
const SYNC_RETRY_MS = 5000;
const LOGIN_RETRY_MS = 2000; // first re-login wait, doubling up to...
const LOGIN_MAX_MS = 60000; // ...this (Synapse: burst 5, then retry_after_ms on 429)

export class MatrixError extends Error {
  constructor(public status: number, public errcode: string, message: string) {
    super(`${status} ${errcode}: ${message}`);
  }
}

const utf8 = (s: string) => Buffer.byteLength(s, "utf8");

// Splits at newline/space boundaries into parts of at most `max` UTF-8 bytes.
export function splitText(text: string, max = MAX_BYTES): string[] {
  const chunks: string[] = [];
  let rest = text;
  while (utf8(rest) > max) {
    // longest prefix (in UTF-16 units) that fits; bytes >= units, so n <= max
    let lo = 0, hi = Math.min(rest.length, max);
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (utf8(rest.slice(0, mid)) <= max) lo = mid; else hi = mid - 1;
    }
    let n = lo;
    const last = rest.charCodeAt(n - 1);
    if (last >= 0xd800 && last <= 0xdbff) n--; // don't cut a surrogate pair
    if (n < 1) throw new Error("splitText: max too small");
    let cut = rest.lastIndexOf("\n", n);
    if (cut < n * 0.5) cut = rest.lastIndexOf(" ", n);
    if (cut < n * 0.5) cut = n;
    chunks.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest || !chunks.length) chunks.push(rest);
  return chunks;
}

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// Mobile clients (Element X) drop HTML <table>, so Markdown tables are sent as
// aligned monospace blocks instead. Tables inside code fences are left alone.
// XXX: width = string length (wrong for CJK/emoji); inline Markdown in cells is stripped.
const TABLE_SEP = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
const tableCells = (line: string) =>
  line.trim().replace(/^\||\|$/g, "").split(/(?<!\\)\|/).map((c) => c.trim().replace(/\*\*|`/g, "").replace(/\\\|/g, "|"));

export function tablesToCode(md: string): string {
  const lines = md.split("\n");
  const out: string[] = [];
  let fence = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const sep = lines[i + 1] ?? "";
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    const head = tableCells(line);
    const aligns = tableCells(sep);
    if (fence || !line.includes("|") || !sep.includes("|") || !TABLE_SEP.test(sep) || head.length !== aligns.length) {
      out.push(line);
      continue;
    }
    const rows = [head];
    let j = i + 2;
    while (j < lines.length && lines[j]!.includes("|") && lines[j]!.trim()) rows.push(tableCells(lines[j++]!));
    const width = head.map((_, c) => Math.max(1, ...rows.map((r) => (r[c] ?? "").length)));
    const align = aligns.map((a) => (a.startsWith(":") && a.endsWith(":") ? "c" : a.endsWith(":") ? "r" : "l"));
    const pad = (s: string, c: number) =>
      align[c] === "r" ? s.padStart(width[c]!)
      : align[c] === "c" ? s.padStart((width[c]! + s.length) >> 1).padEnd(width[c]!)
      : s.padEnd(width[c]!);
    const fmt = (r: string[]) => head.map((_, c) => pad(r[c] ?? "", c)).join(" | ").trimEnd();
    out.push("```", fmt(head), width.map((n) => "-".repeat(n)).join("-+-"), ...rows.slice(1).map(fmt), "```");
    i = j - 1;
  }
  return out.join("\n");
}

// Element renders only formatted_body for bot messages; it won't parse Markdown itself.
// notice = m.notice: the default push rules don't notify for it (used for tool noise).
function content(text: string, fmt: Fmt, notice = false): Record<string, unknown> {
  const c: Record<string, unknown> = { msgtype: notice ? "m.notice" : "m.text", body: text };
  if (fmt === "md") {
    c.format = "org.matrix.custom.html";
    // Raw HTML in pi's prose ("use the <b> tag") must show literally, not render: escape it.
    c.formatted_body = Bun.markdown.html(tablesToCode(text), { noHtmlBlocks: true, noHtmlSpans: true });
  } else if (fmt === "pre") {
    c.format = "org.matrix.custom.html";
    c.formatted_body = `<pre>${esc(text)}</pre>`;
  }
  return c;
}

export class MatrixClient implements ChatApi {
  token = "";
  userId = "";
  private creds: { user: string; password: string; deviceId: string; tokenFile?: string } | null = null;
  retypeMs = 1000; // a field so tests can shorten it
  syncRetryMs = SYNC_RETRY_MS; // ditto; the real backoff would make the tests wait
  loginRetryMs = LOGIN_RETRY_MS;
  private typingRoom = ""; // room where typing is on ("" = off)
  private retypeTimer: ReturnType<typeof setTimeout> | null = null;
  constructor(public base: string) {
    this.base = base.replace(/\/+$/, "");
  }

  // Raw call. Retries 429 (honoring retry_after_ms); everything else throws.
  async call(method: string, path: string, body?: unknown, timeoutMs = 30000): Promise<any> {
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(`${this.base}/_matrix/client/v3${path}`, {
        method,
        headers: {
          "content-type": "application/json",
          ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const json: any = (await res.json().catch(() => ({}))) ?? {}; // body can be literal `null` (proxy errors)
      if (res.status === 429 && attempt < 5) {
        await Bun.sleep(Math.min(json.retry_after_ms ?? 1000, 10000));
        continue;
      }
      if (!res.ok) throw new MatrixError(res.status, json.errcode ?? "?", json.error ?? res.statusText);
      return json;
    }
  }

  // Login. Synapse rate-limits password logins per IP (burst 5, slow refill), so
  // a crash/restart loop would get locked out: reuse the access token cached in
  // tokenFile, and password-login only if the server rejects it. A fixed
  // device_id keeps all logins on one device instead of piling up new ones.
  // Accounts are created by the server admin; kklaw never registers.
  // Never throws: an unreachable homeserver, a proxy answering 401, or a rejected
  // password is retried with backoff (2s doubling to 60s) until it works, because a
  // dead daemon misses messages for good (startSync drops the batch it wakes up to).
  // Callers: index.ts startup wiring, startSync() after a 401.
  async ensureLogin(opts: { user: string; password: string; deviceId: string; tokenFile?: string }): Promise<void> {
    this.creds = opts;
    for (let wait = this.loginRetryMs; ; wait = Math.min(wait * 2, LOGIN_MAX_MS)) {
      try {
        if (opts.tokenFile && (await this.loadToken(opts))) return;
        await this.loginFresh(opts);
        this.saveToken();
        return;
      } catch (err) {
        console.error(`[matrix] login failed: ${err instanceof Error ? err.message : String(err)}; retry in ${wait / 1000}s`);
        await Bun.sleep(wait);
      }
    }
  }

  private saveToken(): void {
    const c = this.creds;
    if (!c?.tokenFile) return;
    writeFileSync(c.tokenFile, JSON.stringify({ base: this.base, user: c.user, deviceId: c.deviceId, token: this.token, userId: this.userId }), { mode: 0o600 });
  }

  // True if the cached token for this exact server/user/device still works.
  private async loadToken(opts: { user: string; deviceId: string; tokenFile?: string }): Promise<boolean> {
    let c: any;
    try { c = JSON.parse(readFileSync(opts.tokenFile!, "utf8")); } catch { return false; }
    if (c.base !== this.base || c.user !== opts.user || c.deviceId !== opts.deviceId) return false;
    this.token = c.token;
    try {
      const w = await this.call("GET", "/account/whoami");
      this.userId = w.user_id;
      return true;
    } catch (err) {
      if (err instanceof MatrixError && err.status === 401) { this.token = ""; return false; }
      throw err;
    }
  }

  private async loginFresh(opts: { user: string; password: string; deviceId: string }): Promise<void> {
    const r = await this.call("POST", "/login", {
      type: "m.login.password",
      identifier: { type: "m.id.user", user: opts.user.replace(/^@/, "").split(":")[0] },
      password: opts.password,
      device_id: opts.deviceId,
    });
    this.token = r.access_token;
    this.userId = r.user_id;
  }

  // Long-poll loop; never returns. The first sync only collects invites (old
  // messages are dropped, like Telegram's drop_pending_updates). Errors never end
  // the loop: a 401 logs in again (the token was rejected), a stale since token is
  // dropped, anything else retries.
  async startSync(h: {
    onMessage(m: { roomId: string; eventId: string; sender: string; msgtype: string; body: string; edit: boolean; content: Record<string, any> }): void;
    onInvite(roomId: string, inviter: string): void | Promise<void>;
    onReady(): void; // after the first sync (pending invites already handled)
  }): Promise<never> {
    const filter = JSON.stringify({
      presence: { types: [] },
      account_data: { types: [] },
      room: { ephemeral: { types: [] }, account_data: { types: [] }, state: { types: [] }, timeline: { types: ["m.room.message"] } },
    });
    let since = "";
    // Not `!since`: resetting since below (M_UNKNOWN_POS) must not turn a recovery batch
    // into a "first" one, or its messages would be dropped right when they are all we have.
    let first = true;
    for (;;) {
      try {
        const q = `/sync?timeout=30000&filter=${encodeURIComponent(filter)}${since ? `&since=${since}` : ""}`;
        const r = await this.call("GET", q, undefined, 60000);
        const wasFirst = first;
        first = false;
        since = r.next_batch;
        for (const [roomId, room] of Object.entries<any>(r.rooms?.invite ?? {})) {
          const ev = (room.invite_state?.events ?? []).find((e: any) => e.type === "m.room.member" && e.state_key === this.userId);
          // A failed join (stale invite, banned, room gone) must not stop the loop or kill the daemon.
          if (ev) try { await h.onInvite(roomId, ev.sender); } catch (err) {
            console.error(`[matrix] invite to ${roomId} failed: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        if (wasFirst) { h.onReady(); continue; }
        for (const [roomId, room] of Object.entries<any>(r.rooms?.join ?? {})) {
          for (const e of room.timeline?.events ?? []) {
            if (e.sender === this.userId) continue;
            h.onMessage({
              roomId, eventId: e.event_id, sender: e.sender,
              msgtype: e.content?.msgtype ?? "", body: e.content?.body ?? "", content: e.content ?? {},
              edit: e.content?.["m.relates_to"]?.rel_type === "m.replace",
            });
          }
        }
      } catch (err) {
        // 401: the token was rejected (soft logout, auth proxy restarting, server reset).
        // ensureLogin blocks until it has a working token again, backing off its own
        // password attempts; a 403 is an account/room permission problem, not a login one.
        if (err instanceof MatrixError && err.status === 401 && this.creds) {
          console.error(`[matrix] sync rejected (${err.message}); logging in again`);
          await this.ensureLogin(this.creds);
          console.error("[matrix] logged in again; resuming sync");
          continue;
        }
        // After a long outage the server may have dropped our sync position.
        if (err instanceof MatrixError && err.errcode === "M_UNKNOWN_POS") {
          since = "";
          continue;
        }
        console.error(`[matrix] sync error: ${err instanceof Error ? err.message : String(err)}; retry in ${this.syncRetryMs / 1000}s`);
        await Bun.sleep(this.syncRetryMs);
      }
    }
  }

  // Downloads an mxc:// attachment. Uses the authenticated media endpoint (the old
  // unauthenticated /media/v3 one is disabled on current Synapse). Rooms are
  // unencrypted, so no decryption. XXX: whole file is buffered in memory (capped by maxBytes).
  async download(mxc: string, maxBytes: number): Promise<Buffer> {
    const m = /^mxc:\/\/([^/]+)\/([^/]+)$/.exec(mxc);
    if (!m) throw new Error(`bad mxc url: ${mxc}`);
    const res = await fetch(`${this.base}/_matrix/client/v1/media/download/${encodeURIComponent(m[1]!)}/${encodeURIComponent(m[2]!)}`, {
      headers: { authorization: `Bearer ${this.token}` },
      signal: AbortSignal.timeout(120000),
    });
    if (!res.ok) throw new Error(`download failed: ${res.status}`);
    if (Number(res.headers.get("content-length") ?? 0) > maxBytes) throw new Error("file too large");
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) throw new Error("file too large");
    return buf;
  }

  // Uploads to the media repo, then posts it: image/audio/video get their own msgtype
  // (clients preview them), anything else is a plain file. XXX: no 429 retry here.
  async sendFile(roomId: string, name: string, bytes: Buffer, mime: string): Promise<void> {
    const res = await fetch(`${this.base}/_matrix/media/v3/upload?filename=${encodeURIComponent(name)}`, {
      method: "POST",
      headers: { "content-type": mime, authorization: `Bearer ${this.token}` },
      body: bytes,
      signal: AbortSignal.timeout(120000),
    });
    const json: any = (await res.json().catch(() => ({}))) ?? {};
    if (!res.ok) throw new MatrixError(res.status, json.errcode ?? "?", json.error ?? res.statusText);
    const msgtype = ({ image: "m.image", audio: "m.audio", video: "m.video" } as Record<string, string>)[mime.split("/")[0]!] ?? "m.file";
    await this.put(roomId, "m.room.message", { msgtype, body: name, url: json.content_uri, info: { mimetype: mime, size: bytes.length } });
    this.reannounceTyping(roomId);
  }

  async join(roomId: string): Promise<void> {
    await this.call("POST", `/join/${encodeURIComponent(roomId)}`, {});
  }

  // Room where exactly `me` and `other` are joined, or null.
  async findDm(other: string): Promise<string | null> {
    const { joined_rooms } = await this.call("GET", "/joined_rooms");
    for (const roomId of joined_rooms as string[]) {
      const { joined } = await this.call("GET", `/rooms/${encodeURIComponent(roomId)}/joined_members`);
      const ids = Object.keys(joined);
      if (ids.length === 2 && ids.includes(other)) return roomId;
    }
    return null;
  }

  async createDm(other: string): Promise<string> {
    const r = await this.call("POST", "/createRoom", { is_direct: true, invite: [other], preset: "trusted_private_chat" });
    return r.room_id;
  }

  private put(roomId: string, type: string, content: unknown): Promise<any> {
    return this.call("PUT", `/rooms/${encodeURIComponent(roomId)}/send/${type}/${crypto.randomUUID()}`, content);
  }

  async send(roomId: string, text: string, fmt?: Fmt, notice = false): Promise<string> {
    let first = "";
    for (const chunk of splitText(text)) {
      const r = await this.put(roomId, "m.room.message", content(chunk, fmt, notice));
      first ||= r.event_id;
    }
    this.reannounceTyping(roomId);
    return first;
  }

  // Edits are separate events (m.replace). XXX: no length handling here; the
  // caller (index.ts streaming editor) keeps text under MAX_BYTES.
  async edit(roomId: string, eventId: string, text: string, fmt?: Fmt, notice = false): Promise<void> {
    const c = content(text, fmt, notice);
    await this.put(roomId, "m.room.message", {
      ...c,
      body: "* " + text.slice(0, 2000), // fallback for clients without edit support
      "m.new_content": c,
      "m.relates_to": { rel_type: "m.replace", event_id: eventId },
    });
    this.reannounceTyping(roomId); // an edit hides "typing…" too (tool ✅, streamed text)
  }

  private putTyping(roomId: string, on: boolean): Promise<any> {
    return this.call("PUT", `/rooms/${encodeURIComponent(roomId)}/typing/${encodeURIComponent(this.userId)}`, on ? { typing: true, timeout: TYPING_MS } : { typing: false });
  }

  async typing(roomId: string, on = true): Promise<void> {
    if (this.retypeTimer) clearTimeout(this.retypeTimer); // an explicit on/off wins over a pending re-announce
    this.retypeTimer = null;
    this.typingRoom = on ? roomId : "";
    await this.putTyping(roomId, on);
  }

  // Element hides "typing…" whenever the sender posts a message, and Synapse only announces
  // *changes*, so a repeated "on" never reaches the client. So after a message: off now (not
  // visible, it is hidden already), then on again a moment later. An immediate on is ignored.
  private reannounceTyping(roomId: string): void {
    if (this.typingRoom !== roomId) return;
    if (this.retypeTimer) clearTimeout(this.retypeTimer);
    const log = (err: Error) => console.error(`[matrix] typing failed: ${err.message}`);
    void this.putTyping(roomId, false).catch(log);
    this.retypeTimer = setTimeout(() => {
      this.retypeTimer = null;
      void this.putTyping(roomId, true).catch(log);
    }, this.retypeMs);
    this.retypeTimer.unref?.();
  }

  async react(roomId: string, eventId: string, emoji: string): Promise<void> {
    await this.put(roomId, "m.reaction", { "m.relates_to": { rel_type: "m.annotation", event_id: eventId, key: emoji } });
  }
}
