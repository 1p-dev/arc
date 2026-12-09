import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  dropGatewayEntry,
  markGatewayEntry,
  markLaneAcquired,
  markRunEnqueued,
  recordSessionRepair,
} from "./turn-timing.js";

// The gateway-entry mark belongs to the message whose run it times. A message that joins the running turn (a mid-turn
// steer, drained or withdrawn) starts no run, so its mark must not be read by the session's next run: on roll 133 on
// mai the turn after a steer logged gateway-entry->run-enqueued=35019ms, the time since the steer's send, for a turn
// that started within a second.

const lines = vi.hoisted((): string[] => []);
vi.mock("./logger.js", () => ({ log: { info: (line: string) => lines.push(line) } }));

const SESSION = "agent:pip:steered";

beforeEach(() => {
  vi.stubEnv("PLAYER_ONE_TURN_TIMING", "1");
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-18T12:15:00.000Z"));
  lines.length = 0;
});

afterEach(() => {
  markLaneAcquired(SESSION);
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

const enqueuedLine = () => lines.find((line) => line.includes("gateway-entry->run-enqueued"));

describe("the gateway-entry mark of a message that joined the running turn", () => {
  it("is not read by the session's next run", () => {
    markGatewayEntry(SESSION);
    dropGatewayEntry(SESSION); // the steer was accepted into the running turn
    vi.advanceTimersByTime(35_000);
    markRunEnqueued(SESSION);
    expect(enqueuedLine()).toBeUndefined();
  });

  it("gives way to the next turn's own mark, which is what that turn logs", () => {
    markGatewayEntry(SESSION);
    dropGatewayEntry(SESSION);
    vi.advanceTimersByTime(35_000);
    markGatewayEntry(SESSION); // the next turn's own request
    vi.advanceTimersByTime(12);
    markRunEnqueued(SESSION);
    expect(enqueuedLine()).toContain("gateway-entry->run-enqueued=12ms");
  });

  it("is kept for a message that starts its own run", () => {
    markGatewayEntry(SESSION);
    vi.advanceTimersByTime(30);
    markRunEnqueued(SESSION);
    expect(enqueuedLine()).toContain("gateway-entry->run-enqueued=30ms");
  });
});

describe("recordSessionRepair", () => {
  it("logs duration, mode, and bytes scanned when PLAYER_ONE_TURN_TIMING is enabled", () => {
    recordSessionRepair(SESSION, { mode: "incremental", bytesScanned: 412, durationMs: 4 });
    expect(lines).toContain("[turn-timing] session=agent:pip:steered session-repair=4ms mode=incremental bytes=412");
  });

  it("stays silent when PLAYER_ONE_TURN_TIMING is disabled", () => {
    vi.stubEnv("PLAYER_ONE_TURN_TIMING", "0");
    recordSessionRepair(SESSION, { mode: "full", bytesScanned: 134_050_000, durationMs: 420 });
    expect(lines).toEqual([]);
  });
});
