import { describe, it, expect, vi, beforeEach, afterEach } from "bun:test";
import { createRelay } from "../relay";

describe("createRelay", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("sends the first delta at once (no lag before the reply appears), then debounces", () => {
    const edits: string[] = [];
    const relay = createRelay({
      edit: (text) => { edits.push(text); return Promise.resolve(); },
      debounceMs: 30,
    });

    relay.onDelta("hello");
    expect(edits).toEqual(["hello"]); // immediately

    relay.onDelta(" world");
    expect(edits).toEqual(["hello"]); // debounced
    vi.advanceTimersByTime(60);
    expect(edits).toEqual(["hello", "hello world"]);
  });

  it("debounces later edits into one", () => {
    const edits: string[] = [];
    const relay = createRelay({
      edit: (text) => { edits.push(text); return Promise.resolve(); },
      debounceMs: 50,
    });

    relay.onDelta("a");
    vi.advanceTimersByTime(10);
    relay.onDelta("b");
    vi.advanceTimersByTime(10);
    relay.onDelta("c");
    vi.advanceTimersByTime(10);
    expect(edits).toEqual(["a"]);

    vi.advanceTimersByTime(30);
    expect(edits).toEqual(["a", "abc"]);
  });

  it("onDone flushes immediately as the final edit and clears buffer; the next message starts fresh", async () => {
    const edits: [string, boolean | undefined][] = [];
    const relay = createRelay({
      edit: async (text, isFinal) => edits.push([text, isFinal]),
      debounceMs: 9999, // never fires during test
    });

    relay.onDelta("first");
    relay.onDelta(" more"); // debounced: still pending
    await relay.onDone();
    expect(edits).toEqual([["first", undefined], ["first more", true]]);

    relay.onDelta("new"); // a new message: first delta goes out at once again
    await relay.onDone();
    expect(edits.slice(2)).toEqual([["new", undefined], ["new", true]]);
  });

  it("logs via optional log callback", async () => {
    const logs: string[] = [];
    const relay = createRelay({
      edit: async () => {},
      debounceMs: 30,
      log: (msg) => logs.push(msg),
    });

    relay.onDelta("x");
    relay.onDelta("y");
    expect(logs.length).toBe(2);
    expect(logs[0]).toContain("first edit");
    expect(logs[1]).toContain("scheduling edit");

    await relay.onDone();
    expect(logs.length).toBe(3);
    expect(logs[2]).toContain("final edit");
  });
});
