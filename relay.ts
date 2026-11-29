// relay.ts — debounced streaming relay for chat message edits

export interface Relay {
  onDelta(text: string): void;
  onDone(): Promise<boolean>;
  cancel(): void;
}

export function createRelay(opts: {
  edit(text: string, isFinal?: boolean): Promise<unknown>;
  debounceMs?: number;
  log?(msg: string): void;
}): Relay {
  let buf = '';
  let editTimer: ReturnType<typeof setTimeout> | null = null;
  let started = false; // the first delta of a message is sent at once, the rest debounced
  const debounceMs = opts.debounceMs ?? 600;

  function doEdit(): void {
    if (!buf) return;
    opts.edit(buf).catch((err) => {
      opts.log?.(`mid-stream edit failed: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  function scheduleEdit(): void {
    if (editTimer) return;
    opts.log?.(`scheduling edit in ${debounceMs}ms (pending=${buf.length})`);
    editTimer = setTimeout(() => {
      editTimer = null;
      doEdit();
    }, debounceMs);
  }

  return {
    onDelta(text: string): void {
      buf += text;
      if (!started) {
        started = true;
        opts.log?.("first edit now (no debounce)");
        doEdit();
        return;
      }
      scheduleEdit();
    },
    async onDone(): Promise<boolean> {
      if (editTimer) {
        clearTimeout(editTimer);
        editTimer = null;
      }
      if (!buf) {
        opts.log?.("finalize: empty buffer, nothing to edit");
        return false;
      }
      opts.log?.(`final edit len=${buf.length}`);
      await opts.edit(buf, true).catch(() => {});
      buf = '';
      started = false;
      return true;
    },
    cancel(): void {
      if (editTimer) {
        clearTimeout(editTimer);
        editTimer = null;
      }
      buf = '';
      started = false;
    },
  };
}
