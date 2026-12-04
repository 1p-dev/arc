import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { DeliverSessionInputParams } from "../session-input/types.js";
import { __testing as resolutionTesting } from "../tools/sessions-resolution.js";

/**
 * A `teammate` send to a coding harness that is working says in its accepted result whether the harness's running
 * turn takes the message or it is queued for a turn of its own (`acp/harness-steer.ts`, `harnessDeliveryOutlook`);
 * a send to anything else says nothing more than it did.
 */

const hoisted = vi.hoisted(() => ({
  harnessDeliveryOutlook: vi.fn(),
}));

vi.mock("../../acp/harness-steer.js", () => ({
  harnessDeliveryOutlook: hoisted.harnessDeliveryOutlook,
}));

const { __testing, createAgentChatRuntime } = await import("./runtime.js");
const { closeTeamChatThreadStore, setTeamChatDbPathForTests } = await import("./thread-store.js");

const MAIN = "agent:main:main";
const HARNESS = "agent:claude:subagent:harness-chat";

let tempDir = "";

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-chat-harness-delivery-"));
  setTeamChatDbPathForTests(path.join(tempDir, "team-chat.db"));
  __testing.setAgentProjectScopeResolver(({ cfg, requesterAgentId }) => ({
    projectId: "test-project",
    agentIds: new Set([requesterAgentId, ...(cfg.agents?.list ?? []).map((entry) => entry.id)]),
  }));
  hoisted.harnessDeliveryOutlook.mockReset();
});

afterEach(() => {
  closeTeamChatThreadStore();
  setTeamChatDbPathForTests(null);
  __testing.setAgentProjectScopeResolver();
  resolutionTesting.setDepsForTest();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

const config = {
  agents: { list: [{ id: "main" }, { id: "claude" }] },
  tools: { sessions: { visibility: "all" } },
} as PlayerOneConfig;

const loadSessionEntry = (key: string) => ({
  cfg: {},
  storePath: "",
  store: {},
  entry: [MAIN, HARNESS].includes(key) ? { sessionId: `s-${key}`, updatedAt: 1 } : undefined,
  canonicalKey: key,
});

type Answer = { details?: Record<string, unknown> };

async function sendToHarness(): Promise<Answer> {
  const deliver = vi.fn(async (_params: DeliverSessionInputParams) => ({
    deliveryId: "delivery-1",
    status: "queued" as const,
  }));
  const run = createAgentChatRuntime(
    {
      agentSessionKey: MAIN,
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
  return (await run({ action: "send", sessionKey: HARNESS, message: "the build is green" })) as Answer;
}

describe("a teammate send to a coding harness", () => {
  it("says it joins the running turn when the harness's turn will take it", async () => {
    hoisted.harnessDeliveryOutlook.mockReturnValue("joins-turn");

    const answer = await sendToHarness();

    expect(answer.details).toMatchObject({ status: "accepted", harnessDelivery: "joins_running_turn" });
    expect(answer.details?.harnessDeliveryNote).toEqual(expect.stringContaining("joins its running turn"));
    expect(hoisted.harnessDeliveryOutlook).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: HARNESS,
        inputProvenance: expect.objectContaining({
          kind: "inter_session",
          sourceSessionKey: MAIN,
          sourceTool: "teammate",
        }),
      }),
    );
  });

  it("says it is queued with queuedReason when the working harness cannot take it into its turn", async () => {
    hoisted.harnessDeliveryOutlook.mockReturnValue({ queued: "origin_mismatch" });

    const answer = await sendToHarness();

    expect(answer.details).toMatchObject({
      status: "accepted",
      harnessDelivery: "queued",
      queuedReason: "origin_mismatch",
    });
    expect(answer.details?.harnessDeliveryNote).toEqual(
      expect.stringContaining("working on a turn with a different origin"),
    );
  });

  it("adds nothing for an idle harness or a session that is no harness", async () => {
    hoisted.harnessDeliveryOutlook.mockReturnValue(undefined);

    const answer = await sendToHarness();

    expect(answer.details?.status).toBe("accepted");
    expect(answer.details).not.toHaveProperty("harnessDelivery");
    expect(answer.details).not.toHaveProperty("harnessDeliveryNote");
  });
});
