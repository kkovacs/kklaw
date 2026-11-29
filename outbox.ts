import { mkdir, readdir, stat, unlink } from "node:fs/promises";
import { join } from "node:path";

// Polls a directory and hands each settled file to onFile, then deletes it whether or
// not onFile worked: no retries, no state (the room gets the error message instead).
export class OutboxWatcher {
  private timer: ReturnType<typeof setInterval> | null = null;
  private busy = false; // a slow upload must not overlap the next poll

  constructor(
    private dir: string,
    private onFile: (path: string, name: string) => Promise<void>,
    private pollMs = 3000,
    private settleMs = 1500,
  ) {}

  async start(): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await this.scan(); // files queued while we were down
    this.timer = setInterval(() => void this.scan(), this.pollMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async scan(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      for (const e of await readdir(this.dir, { withFileTypes: true })) {
        if (!e.isFile() || e.name.startsWith(".")) continue; // symlinks and dotfiles are ignored
        const path = join(this.dir, e.name);
        const st = await stat(path).catch(() => null);
        // ctime, not mtime: `cp -p` keeps an old mtime, but every write bumps ctime
        if (!st || Date.now() - st.ctimeMs < this.settleMs) continue; // still being written
        try {
          await this.onFile(path, e.name);
        } catch (err) {
          console.error(`[outbox] ${e.name}: ${err instanceof Error ? err.message : String(err)}`);
        }
        await unlink(path).catch((err: Error) => console.error(`[outbox] unlink ${e.name}: ${err.message}`));
      }
    } catch (err) {
      console.error(`[outbox] scan error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.busy = false;
    }
  }
}
