import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { __testing as gatewayTesting, transcriptHasSessionInputDelivery } from "./gateway.js";
import type { QueuedSessionInput } from "./types.js";

/**
 * A row's proof that it is already in its transcript, read back to the row's own queue time (A-1125-36). On 25 Nov 2026
 * the Arc lead's "go" to the Ops lead started a turn at 13:51, the 13:56 restart cut that turn after it had written
 * 1.78 MB, the 1 MiB tail no longer held the row, and the boot ran it a second time at 14:02.
 */

const tempDirs: string[] = [];
const MINUTE = 60_000;
const QUEUED_AT = Date.parse("2026-11-25T12:51:20.000Z");

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function writeTranscript(lines: unknown[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "session-input-read-back-"));
  tempDirs.push(dir);
  const transcript = path.join(dir, "session.jsonl");
  fs.writeFileSync(transcript, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
  return transcript;
}

const at = (offsetMs: number): string => new Date(QUEUED_AT + offsetMs).toISOString();

/** A turn's own writing after its prompt: `count` lines of `bytes` each, stamped after the row was queued. */
function turnOutput(count: number, bytes: number, fromMs = MINUTE): unknown[] {
  return Array.from({ length: count }, (_, index) => ({
    type: "message",
    timestamp: at(fromMs + index * 1000),
    message: { role: "toolResult", content: "r".repeat(bytes) },
  }));
}

function row(createdAt: number, attempts = 0): QueuedSessionInput {
  return {
    deliveryId: "delivery-go",
    sessionKey: "agent:ops-manager:subagent:lead",
    idempotencyKey: "teammate:toolu_go",
    inputKind: "user",
    payload: { version: 1, input: { kind: "user", text: "Arc lead: go, target 077a5d2027." } },
    attempts,
    availableAt: createdAt,
    createdAt,
    updatedAt: createdAt,
  };
}

const prompt = {
  type: "message",
  timestamp: at(1000),
  message: { role: "user", content: "Arc lead: go, target 077a5d2027.", clientMessageId: "teammate:toolu_go" },
};

describe("a row's read-back to its queue time", () => {
  it("finds a row its turn wrote more than the tail after, so a restart does not run it again", async () => {
    const transcript = writeTranscript([prompt, ...turnOutput(9, 200_000)]);
    expect(fs.statSync(transcript).size).toBeGreaterThan(1024 * 1024 + 500_000);
    // The tail alone misses it, as the boot's check did at 14:02.
    expect(transcriptHasSessionInputDelivery(transcript, "teammate:toolu_go")).toBe(false);
    await expect(
      gatewayTesting.hasOrRepairPersistedSessionInput({ item: row(QUEUED_AT), transcriptPath: transcript }),
    ).resolves.toBe(true);
  });

  it("stops at a line older than the row: a row cannot be in its transcript before it was queued", () => {
    const older = { type: "message", timestamp: at(-10 * MINUTE), message: { role: "user", content: "earlier" } };
    const transcript = writeTranscript([...turnOutput(8, 200_000, -60 * MINUTE), older, ...turnOutput(2, 1000)]);
    const scan = gatewayTesting.scanTranscriptSessionInputDeliveries(transcript, ["teammate:toolu_go"], QUEUED_AT);
    expect(scan.found.size).toBe(0);
    expect(scan.covered).toBe(true);
  });

  it("keeps the tail-only read when no queue time is given", () => {
    const transcript = writeTranscript([prompt, ...turnOutput(9, 200_000)]);
    const scan = gatewayTesting.scanTranscriptSessionInputDeliveries(transcript, ["teammate:toolu_go"]);
    expect(scan.found.size).toBe(0);
    expect(scan.covered).toBe(false);
  });

  // A-1125-34's own case: a send queued before a restart waits behind older rows, never tried, and must still arrive.
  it("replays a row queued before the restart, never tried, that the read-back proves absent", async () => {
    const older = { type: "message", timestamp: at(-10 * MINUTE), message: { role: "user", content: "earlier" } };
    const transcript = writeTranscript([older, ...turnOutput(9, 200_000)]);
    const warn = vi.fn();
    await expect(
      gatewayTesting.hasOrRepairPersistedSessionInput({
        item: row(QUEUED_AT),
        transcriptPath: transcript,
        processStartedAt: QUEUED_AT + 17 * MINUTE,
        log: { warn },
      }),
    ).resolves.toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });

  it("dispatches a row it proves absent", async () => {
    const transcript = writeTranscript(turnOutput(3, 1000));
    await expect(
      gatewayTesting.hasOrRepairPersistedSessionInput({ item: row(QUEUED_AT), transcriptPath: transcript }),
    ).resolves.toBe(false);
  });
});

describe("a row the read-back cannot prove absent", () => {
  // Newer than the row all the way past the cap, with the row itself beyond it.
  const pastTheCap = () => writeTranscript([prompt, ...turnOutput(6, 100_000)]);
  const maxBytes = 300_000;

  it("is not run again when it crossed a restart, and the skip is logged with why", async () => {
    const warn = vi.fn();
    await expect(
      gatewayTesting.hasOrRepairPersistedSessionInput({
        item: row(QUEUED_AT),
        transcriptPath: pastTheCap(),
        processStartedAt: QUEUED_AT + 5 * MINUTE,
        maxBytes,
        log: { warn },
      }),
    ).resolves.toBe(true);
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0]?.[0]).toMatch(
      /evt=session-input-replay-skipped deliveryId=delivery-go .*reason=transcript-not-read-back-to-row queuedAt=2026-11-25T12:51:20.000Z readBytes=300000/u,
    );
  });

  it("is not run again after a failed attempt in this process either", async () => {
    const warn = vi.fn();
    await expect(
      gatewayTesting.hasOrRepairPersistedSessionInput({
        item: row(QUEUED_AT, 1),
        transcriptPath: pastTheCap(),
        processStartedAt: QUEUED_AT - MINUTE,
        maxBytes,
        log: { warn },
      }),
    ).resolves.toBe(true);
    expect(warn).toHaveBeenCalledOnce();
  });

  it("is dispatched when it was queued in this process and never tried: it cannot have run", async () => {
    const warn = vi.fn();
    await expect(
      gatewayTesting.hasOrRepairPersistedSessionInput({
        item: row(QUEUED_AT),
        transcriptPath: pastTheCap(),
        processStartedAt: QUEUED_AT - MINUTE,
        maxBytes,
        log: { warn },
      }),
    ).resolves.toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });
});
