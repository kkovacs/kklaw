import { describe, expect, it } from "bun:test";
import { Gateway } from "../index";
import type { PiResponse } from "../pi-client";
import { fakeApi } from "./helpers";

// requestPi stub: records commands; clear_queue resolves with `clearResp`
// (undefined = never resolves, to exercise the timeout fallback)
function makeAbortGateway(clearResp?: Partial<PiResponse>) {
  const { api, sent } = fakeApi();
  const piCommands: Record<string, unknown>[] = [];
  const gateway = new Gateway({ allowedUser: "@me:x", api });
  gateway.requestPi = (cmd) => {
    piCommands.push(cmd);
    if (cmd.type === "clear_queue" && !clearResp) return new Promise(() => {});
    return Promise.resolve({ type: "response", command: String(cmd.type), success: true, ...(cmd.type === "clear_queue" ? clearResp : {}) });
  };
  return { gateway, piCommands, sent };
}

describe("Gateway.abortPi", () => {
  it("sends clear_queue before abort (abort alone would resume queued messages) and resets state", () => {
    const { gateway, piCommands } = makeAbortGateway({ data: { steering: [], followUp: [] } });
    gateway.piStreaming = true;
    gateway.turnToolCounts.set("bash", 2);
    void gateway.abortPi("!r:x");
    expect(piCommands).toEqual([{ type: "clear_queue" }, { type: "abort" }]);
    expect(gateway.piStreaming).toBe(false);
    expect(gateway.turnToolCounts.size).toBe(0);
  });

  it("reports how many queued messages were cleared", async () => {
    const { gateway, sent } = makeAbortGateway({ data: { steering: ["a"], followUp: ["b", "c"] } });
    await gateway.abortPi("!r:x");
    expect(sent()).toEqual(["🛑 Aborted. Cleared 3 queued messages."]);
  });

  it("replies plain abort after 1500ms when clear_queue never answers", async () => {
    const { gateway, sent } = makeAbortGateway();
    const started = Date.now();
    await gateway.abortPi("!r:x");
    expect(Date.now() - started).toBeGreaterThanOrEqual(1400);
    expect(sent()).toEqual(["🛑 Aborted."]);
  });
});
