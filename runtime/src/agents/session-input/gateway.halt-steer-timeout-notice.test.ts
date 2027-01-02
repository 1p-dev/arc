/**
 * Halting a helper (`manager_stop`) or restarting it via steer (`superseded`)
 * while its turn is closing must not dead-letter the delivered message or send
 * the caller a bogus "queued session input turn timed out" stopped-partway notice.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toSubagentWaitResult } from "../../gateway/agent-wait-result.js";
import { noteAgentRunWorkStarted } from "../../infra/agent-run-work.js";
import { getPlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { createSessionInputQueueStore } from "./store.js";

vi.mock("../../gateway/session-utils.js", () => ({
  loadSessionEntry: (sessionKey: string) => ({
    cfg: { agents: { list: [{ id: "main", default: true }] } },
    entry: { sessionId: `sid:${sessionKey}` },
    canonicalKey: sessionKey,
    storePath: "missing-sessions.db",
  }),
}));

vi.mock("../steering.js", () => ({
  steerSystemEntryIntoActiveRun: () => false,
  steerIntoActiveRun: () => false,
  withdrawMidTurnSteer: () => "unknown",
}));

vi.mock("../../gateway/system-entry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../gateway/system-entry.js")>()),
  appendSystemEntryInSessionLane: async () => ({ ok: true }),
}));

import { createGatewaySessionInputDeliveryService } from "./gateway.js";

type ServiceParams = Parameters<typeof createGatewaySessionInputDeliveryService>[0];

const LEAD = "agent:main:subagent:lead";
const HELPER = "agent:main:subagent:helper";

let scratch = "";
let now = Date.UTC(2026, 11, 28, 4, 30, 0);
let stop: (() => void) | undefined;

async function runHelperTurnWithWaitResult(waitPayload: Record<string, unknown>) {
  const deliveredNotices: Array<{ sessionKey: string; text: string }> = [];
  const runFromStoredAuthority = vi.fn<ServiceParams["runFromStoredAuthority"]>(async (params) => {
    const runId = params.idempotencyKey ?? "run-1";
    if (params.sessionKey === HELPER) {
      noteAgentRunWorkStarted(runId, "tool");
    } else {
      const noticeText =
        params.inputSystemEntries?.map((entry) => entry.text).join("\n") ||
        params.inputSystemEntry?.text ||
        params.message;
      deliveredNotices.push({ sessionKey: params.sessionKey, text: noticeText });
    }
    return { runId };
  });
  const store = createSessionInputQueueStore(getPlayerOneDb());
  let helperWaited = false;
  const service = createGatewaySessionInputDeliveryService({
    store,
    now: () => now,
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
    subagent: {
      waitForRun: async () => {
        if (!helperWaited) {
          helperWaited = true;
          return toSubagentWaitResult(waitPayload);
        }
        return { status: "ok" as const };
      },
    },
    runFromStoredAuthority,
  });
  stop = () => service.stop();
  service.start();
  await service.deliver({
    sessionKey: HELPER,
    idempotencyKey: "msg-1",
    input: {
      kind: "user",
      text: "Check the file.",
      inputProvenance: {
        kind: "inter_session",
        sourceSessionKey: LEAD,
        sourceTool: "teammate_send",
      },
      teamChat: {
        record: {
          threadId: "thread-1",
          replyId: "reply-1",
          fromAgentId: "lead",
          fromSessionKey: LEAD,
          toAgentId: "helper",
          deliveryMode: "wake",
          direction: "incoming",
        },
      },
    },
  });
  await service.drainNow();
  await service.waitForIdle();
  await service.drainNow();
  await service.waitForIdle();
  return { deliveredNotices, store };
}

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "session-input-halt-steer-"));
  setPlayerOneDbPathForTests(path.join(scratch, "1p.db"));
});

afterEach(() => {
  stop?.();
  stop = undefined;
  setPlayerOneDbPathForTests(null);
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe("halted or steered helper turns do not report a timeout", () => {
  it("settles cleanly with no sender notice when halted by its manager", async () => {
    const { deliveredNotices, store } = await runHelperTurnWithWaitResult({
      status: "timeout",
      waitExpired: false,
      abortReason: "manager_stop",
    });
    expect(deliveredNotices).toEqual([]);
    expect(store.countQueued()).toBe(0);
  });

  it("settles cleanly with no sender notice when restarted by steer", async () => {
    const { deliveredNotices, store } = await runHelperTurnWithWaitResult({
      status: "timeout",
      waitExpired: false,
      abortReason: "superseded",
    });
    expect(deliveredNotices).toEqual([]);
    expect(store.countQueued()).toBe(0);
  });

  it("reports the actual abort reason instead of timed out for non-timeout aborts", async () => {
    const { deliveredNotices } = await runHelperTurnWithWaitResult({
      status: "timeout",
      waitExpired: false,
      abortReason: "connection_lost",
    });
    expect(deliveredNotices).toHaveLength(1);
    expect(deliveredNotices[0]?.text).toContain("The connection dropped.");
    expect(deliveredNotices[0]?.text).not.toContain("queued session input turn timed out");
  });

  it("still notifies the sender on a genuine timeout after tool work started", async () => {
    const { deliveredNotices } = await runHelperTurnWithWaitResult({
      status: "timeout",
      waitExpired: false,
      abortReason: "request_timeout",
    });
    expect(deliveredNotices).toHaveLength(1);
    expect(deliveredNotices[0]?.text).toContain("queued session input turn timed out");
  });
});
