import type { ChatApi } from "../matrix";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const FIXTURES_DIR = join(import.meta.dirname, "fixtures");

export function loadFixtureLines(name: string): string[] {
  const content = readFileSync(join(FIXTURES_DIR, name), "utf8");
  return content
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
}

// Fake chat transport: records every call; send() hands out sequential event ids.
export type Call = unknown[];
export function fakeApi(): { api: ChatApi; calls: Call[]; typings: () => number; sent: () => string[] } {
  const calls: Call[] = [];
  let typings = 0; // counted apart: the gateway emits typing on nearly every event
  let n = 0;
  const api: ChatApi = {
    send: async (room, text, fmt) => { calls.push(["send", room, text, fmt]); return `$e${++n}`; },
    edit: async (room, id, text, fmt) => { calls.push(["edit", room, id, text, fmt]); },
    del: async (room, id) => { calls.push(["del", room, id]); },
    typing: async (room, on = true) => { if (on) typings++; else calls.push(["typing off", room]); },
    react: async (room, id, emoji) => { calls.push(["react", room, id, emoji]); },
    sendFile: async (room, name, bytes, mime) => { calls.push(["sendFile", room, name, bytes.toString(), mime]); },
    download: async (url) => { calls.push(["download", url]); return Buffer.from("file-bytes"); },
  };
  return { api, calls, typings: () => typings, sent: () => calls.filter((c) => c[0] === "send").map((c) => c[2] as string) };
}
