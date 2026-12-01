// relay.ts — debounced streaming relay for chat message edits

export interface Relay {
  onDelta(text: string): void;
  onDone(): Promise<boolean>;
  cancel(): void;
}

export function createRelay(opts: {
  edit(text: string, isFinal?: boolean): Promise<unknown>;
  debounceMs?: number;
  initialMs?: number;
  log?(msg: string): void;
}): Relay {
  let buf = '';
  let editTimer: ReturnType<typeof setTimeout> | null = null;
  let started = false; // the first delta of a message is sent at once, the rest debounced
  const debounceMs = opts.debounceMs ?? 600;
  const initialMs = opts.initialMs ?? 0;

  function doEdit(): void {
    if (!buf) return;
    opts.edit(buf).catch((err) => {
      opts.log?.(`mid-stream edit failed: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  function scheduleEdit(ms = debounceMs): void {
    if (editTimer) return;
    opts.log?.(`scheduling edit in ${ms}ms (pending=${buf.length})`);
    editTimer = setTimeout(() => {
      editTimer = null;
      doEdit();
    }, ms);
  }

  return {
    onDelta(text: string): void {
      buf += text;
      if (!started) {
        // Nothing visible yet (models often open with "\n\n" before a tool call): keep the
        // immediate-send slot open, or the real text would wait for the final edit.
        if (!buf.trim()) return;
        started = true;
        if (initialMs > 0) {
          opts.log?.(`first edit after ${initialMs}ms`);
          scheduleEdit(initialMs);
          return;
        }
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
      // Whitespace only = no content (e.g. a message whose only text block is "\n\n"):
      // nothing to finalize, and an error may still be surfaced in this slot.
      if (!buf.trim()) {
        opts.log?.("finalize: no visible content, nothing to edit");
        buf = '';
        started = false;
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
