import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import {
  __testing as runsTesting,
  setActiveEmbeddedRun,
  type EmbeddedPiQueueHandle,
} from "../pi-embedded-runner/runs.js";
import type { DeliverSessionInputParams } from "../session-input/types.js";
import { __testing as resolutionTesting } from "../tools/sessions-resolution.js";
import { holdRunTurnOrigin } from "../turn-origin.js";

/**
 * T-7e2c9a14b5f3: an "accepted" teammate / teammate_send call to a busy embedded session never sits in a queue
 * without saying so. When the target's running turn refuses steering (origin mismatch or busy), the tool result
 * reports `queuedBehindTurn: true`, `queuedReason`, and `queuedNote`.
 */

const hoisted = vi.hoisted(() => ({
  harnessDeliveryOutlook: vi.fn(),
}));

vi.mock("../../acp/harness-steer.js", () => ({
  harnessDeliveryOutlook: hoisted.harnessDeliveryOutlook,
}));

const { __testing, createAgentChatRuntime } = await import("./runtime.js");
const { closeTeamChatThreadStore, setTeamChatDbPathForTests } = await import("./thread-store.js");

const SENDER = "agent:ops-manager:subagent:a2a-f4b40d95";
const TARGET = "agent:daedalus:subagent:a2a-d49d3ed0";
const TARGET_SESSION_ID = "session-daedalus-live";
const TARGET_RUN_ID = "run-daedalus-webhook";
const SENDER_RUN_ID = "run-ops-operator";

let tempDir = "";
const releases: Array<() => void> = [];

function holdOrigin(runId: string, origin: Parameters<typeof holdRunTurnOrigin>[1]): void {
  releases.push(holdRunTurnOrigin(runId, origin));
}

function activeHandle(overrides: Partial<EmbeddedPiQueueHandle> = {}): EmbeddedPiQueueHandle {
  return {
    queueMessage: async () => {},
    steerCustom: (message) => message,
    steerMessage: (message) => message,
    isStreaming: () => true,
    isCompacting: () => false,
    abort: () => {},
    runId: TARGET_RUN_ID,
    ...overrides,
  };
}

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-chat-embedded-delivery-"));
  setTeamChatDbPathForTests(path.join(tempDir, "team-chat.db"));
  __testing.setAgentProjectScopeResolver(({ cfg, requesterAgentId }) => ({
    projectId: "test-project",
    agentIds: new Set([requesterAgentId, ...(cfg.agents?.list ?? []).map((entry) => entry.id)]),
  }));
  hoisted.harnessDeliveryOutlook.mockReset().mockReturnValue(undefined);
  runsTesting.resetActiveEmbeddedRuns();
  holdOrigin(SENDER_RUN_ID, { origin: "operator", passedOn: true });
});

afterEach(() => {
  for (const release of releases.splice(0)) {
    release();
  }
  runsTesting.resetActiveEmbeddedRuns();
  closeTeamChatThreadStore();
  setTeamChatDbPathForTests(null);
  __testing.setAgentProjectScopeResolver();
  resolutionTesting.setDepsForTest();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

const config = {
  agents: { list: [{ id: "ops-manager" }, { id: "daedalus" }] },
  tools: { sessions: { visibility: "all" } },
} as PlayerOneConfig;

const loadSessionEntry = (key: string) => ({
  cfg: {},
  storePath: "",
  store: {},
  entry:
    key === TARGET
      ? { sessionId: TARGET_SESSION_ID, updatedAt: 1 }
      : key === SENDER
        ? { sessionId: "session-ops", updatedAt: 1 }
        : undefined,
  canonicalKey: key,
});

async function sendViaRuntime() {
  const deliver = vi.fn(async (_params: DeliverSessionInputParams) => ({
    deliveryId: "delivery-1",
    status: "queued" as const,
  }));
  const run = createAgentChatRuntime(
    {
      agentSessionKey: SENDER,
      runId: SENDER_RUN_ID,
      config,
      callGateway: vi.fn(async () => {
        throw new Error("no gateway in this test");
      }) as never,
      loadSessionEntry: loadSessionEntry as never,
    },
    {
      deliverSessionInput: deliver,
      arcTeams: { read: () => undefined, write: vi.fn(async () => true), findLead: vi.fn(() => null) },
    },
  );
  return (await run({ action: "send", sessionKey: TARGET, message: "Pool 33 ready" })) as {
    details?: Record<string, unknown>;
  };
}

describe("a teammate send to an embedded session", () => {
  it("reports queuedBehindTurn + origin_mismatch when the target runs an outside-origin turn", async () => {
    holdOrigin(TARGET_RUN_ID, { origin: "webhook", passedOn: false });
    setActiveEmbeddedRun(TARGET_SESSION_ID, activeHandle(), TARGET, "daedalus");

    const answer = await sendViaRuntime();

    expect(answer.details).toMatchObject({
      status: "accepted",
      queuedBehindTurn: true,
      queuedReason: "origin_mismatch",
      queuedNote:
        "The target has a running turn with a different origin, so your message did not join it. It is queued for a turn of its own once the running turn ends.",
    });
  });

  it("reports queuedBehindTurn + busy when the target's running turn is not streaming", async () => {
    holdOrigin(TARGET_RUN_ID, { origin: "operator", passedOn: true });
    setActiveEmbeddedRun(TARGET_SESSION_ID, activeHandle({ isStreaming: () => false }), TARGET, "daedalus");

    const answer = await sendViaRuntime();

    expect(answer.details).toMatchObject({
      status: "accepted",
      queuedBehindTurn: true,
      queuedReason: "busy",
      queuedNote:
        "The target has a running turn that cannot take mid-turn input right now. Your message is queued behind it until the turn can take it or ends.",
    });
  });

  it("omits queued fields when the target is idle or its running turn takes the steer", async () => {
    const idle = await sendViaRuntime();
    expect(idle.details?.status).toBe("accepted");
    expect(idle.details).not.toHaveProperty("queuedBehindTurn");
    expect(idle.details).not.toHaveProperty("queuedReason");
    expect(idle.details).not.toHaveProperty("queuedNote");

    holdOrigin(TARGET_RUN_ID, { origin: "operator", passedOn: true });
    setActiveEmbeddedRun(TARGET_SESSION_ID, activeHandle(), TARGET, "daedalus");
    const joins = await sendViaRuntime();
    expect(joins.details?.status).toBe("accepted");
    expect(joins.details).not.toHaveProperty("queuedBehindTurn");
    expect(joins.details).not.toHaveProperty("queuedReason");
    expect(joins.details).not.toHaveProperty("queuedNote");
  });
});
