import { describe, it, expect } from "bun:test";
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatSessionDate, scanSessions } from "../sessions";

// pi session files: first line is the header, later lines may rename the session.
function session(dir: string, file: string, id: string, mtime: number, extra: object[] = []) {
  const path = join(dir, file);
  mkdirSync(join(path, ".."), { recursive: true });
  const lines = [{ type: "session", id, timestamp: "2026-01-02T03:04:05Z" }, ...extra];
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  utimesSync(path, mtime, mtime);
}

describe("scanSessions", () => {
  it("finds sessions recursively, newest first, with the latest name, and honors the limit", () => {
    const dir = mkdtempSync(join(tmpdir(), "kklaw-sess-"));
    session(dir, "a.jsonl", "old", 1000);
    session(dir, "sub/b.jsonl", "mid", 2000, [{ type: "session_info", name: "first" }, { type: "session_info", name: " renamed " }]);
    session(dir, "c.jsonl", "new", 3000);
    writeFileSync(join(dir, "junk.jsonl"), "not json\n");        // unreadable header: skipped
    writeFileSync(join(dir, "notes.txt"), "ignored");            // not a session file
    const all = scanSessions(dir, 10);
    expect(all.map((s) => s.id)).toEqual(["new", "mid", "old"]);
    expect(all[1]!.name).toBe("renamed");
    expect(all[0]!.name).toBeUndefined();
    expect(scanSessions(dir, 2).map((s) => s.id)).toEqual(["new", "mid"]);
    expect(scanSessions(join(dir, "missing"), 5)).toEqual([]);
  });

  it("formats dates for the /resume list", () => {
    expect(formatSessionDate("2026-01-02T03:04:05Z")).toBe("2026-01-02 03:04");
  });
});
