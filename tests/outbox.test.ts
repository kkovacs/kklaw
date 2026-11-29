import { describe, it, expect } from "bun:test";
import { mkdtempSync, mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OutboxWatcher } from "../outbox";

// settleMs for "settled right now": ctime has sub-ms precision and can be ahead of Date.now(),
// so a just-written file looks "from the future" and would be skipped with 0.
const NOW = -1000;

function tmp() { return mkdtempSync(join(tmpdir(), "outbox-test-")); }

describe("OutboxWatcher", () => {
  it("hands over settled files and deletes them, even when the handler throws", async () => {
    const dir = tmp();
    try {
      writeFileSync(join(dir, "a.txt"), "A");
      writeFileSync(join(dir, "b.txt"), "B");
      const seen: string[] = [];
      const w = new OutboxWatcher(dir, async (_p, name) => { seen.push(name); if (name === "a.txt") throw new Error("boom"); }, 1000, NOW);
      await w.start();
      w.stop();
      expect(seen.sort()).toEqual(["a.txt", "b.txt"]);
      expect(readdirSync(dir)).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("leaves alone: files still being written, dotfiles, symlinks, subdirectories", async () => {
    const dir = tmp();
    try {
      writeFileSync(join(dir, "fresh.txt"), "x"); // just written: not settled for 60 s
      const seen: string[] = [];
      const fresh = new OutboxWatcher(dir, async (_p, n) => { seen.push(n); }, 1000, 60000);
      await fresh.start(); fresh.stop();
      expect(seen).toEqual([]);

      rmSync(join(dir, "fresh.txt"));
      writeFileSync(join(dir, ".hidden"), "x");
      symlinkSync("/etc/hostname", join(dir, "link"));
      mkdirSync(join(dir, "sub"));
      const w = new OutboxWatcher(dir, async (_p, n) => { seen.push(n); }, 1000, NOW);
      await w.start(); w.stop();
      expect(seen).toEqual([]);
      expect(readdirSync(dir).sort()).toEqual([".hidden", "link", "sub"]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("never runs two scans at once: a slow upload is not sent twice", async () => {
    const dir = tmp();
    try {
      writeFileSync(join(dir, "slow.bin"), "x");
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const seen: string[] = [];
      const w = new OutboxWatcher(dir, async (_p, n) => { seen.push(n); await gate; }, 1000, NOW);
      const first = w.scan();
      await Bun.sleep(20); // first scan is now inside the slow handler, file still on disk
      await w.scan(); // overlapping poll: must be a no-op
      release();
      await first;
      expect(seen).toEqual(["slow.bin"]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
