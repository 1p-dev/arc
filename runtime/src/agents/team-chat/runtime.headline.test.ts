import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { DeliverSessionInputParams } from "../session-input/types.js";

/**
 * A teammate message's headline: the short line the org view shows for it,
 * carried on the message's team-chat record (`teamChat.headline`) on both
 * sides, normalized as a journal entry's is (`shared/headline.ts`).
 */

const { __testing, createAgentChatRuntime } = await import("./runtime.js");
const { closeTeamChatThreadStore, setTeamChatDbPathForTests } = await import("./thread-store.js");

let tempDir = "";

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-chat-headline-"));
  setTeamChatDbPathForTests(path.join(tempDir, "team-chat.db"));
  __testing.setAgentProjectScopeResolver(({ cfg, requesterAgentId }) => ({
    projectId: "test-project",
    agentIds: new Set([requesterAgentId, ...(cfg.agents?.list ?? []).map((entry) => entry.id)]),
  }));
});

afterEach(() => {
  closeTeamChatThreadStore();
  setTeamChatDbPathForTests(null);
  __testing.setAgentProjectScopeResolver();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function config(): PlayerOneConfig {
  return {
    agents: { list: [{ id: "main" }, { id: "researcher" }] },
    tools: { sessions: { visibility: "all" } },
    session: { agentToAgent: { maxPingPongTurns: 7 } },
  } as PlayerOneConfig;
}

function harness() {
  const gateway = vi.fn(async (_request: { method: string; params?: Record<string, unknown> }) => ({ ok: true }));
  const deliverSessionInput = vi.fn(async (_params: DeliverSessionInputParams) => ({
    deliveryId: "delivery-1",
    status: "queued" as const,
  }));
  const execute = createAgentChatRuntime(
    { agentSessionKey: "agent:main:main", config: config(), callGateway: gateway as never },
    { deliverSessionInput, inheritSessionProjectId: vi.fn(() => "default") },
  );
  return { gateway, execute, deliverSessionInput };
}

type GatewayCall = { method: string; params?: Record<string, unknown> };

function paramsOf(gateway: ReturnType<typeof harness>["gateway"], method: string): Array<Record<string, unknown>> {
  return gateway.mock.calls
    .map(([request]) => request as GatewayCall)
    .filter((request) => request.method === method)
    .map((request) => request.params ?? {});
}

type Delivered = { input: { teamChat?: { record?: Record<string, unknown> } } };

function deliveredRecord(deliver: ReturnType<typeof harness>["deliverSessionInput"]): Record<string, unknown> {
  const [params] = deliver.mock.calls.at(-1) as unknown as [Delivered];
  return params.input.teamChat?.record ?? {};
}

function senderRecord(details: unknown): Record<string, unknown> {
  const messages = (details as { teamChatMessages?: Array<{ teamChat: Record<string, unknown> }> }).teamChatMessages;
  return messages?.[0]?.teamChat ?? {};
}

describe("teammate's headline", () => {
  it("rides a send's record, on the receiver's row and the sender's copy", async () => {
    const { execute, deliverSessionInput } = harness();
    const result = await execute({
      action: "send",
      sessionKey: "agent:researcher:main",
      message: "The delete guard fix is on the branch.\nDetails in the PR.",
      headline: "  Delete guard fix\nready for review ",
    });
    expect(result.details).toMatchObject({ status: "accepted" });
    expect(deliveredRecord(deliverSessionInput)).toMatchObject({ headline: "Delete guard fix ready for review" });
    expect(senderRecord(result.details)).toMatchObject({ headline: "Delete guard fix ready for review" });
    expect(result.details).not.toHaveProperty("warning");
  });

  it("rides a start's first message, beside the chat's title", async () => {
    const { gateway, execute, deliverSessionInput } = harness();
    await execute({
      action: "start",
      agentId: "researcher",
      title: "Working on UI",
      message: "Have a look at the settings page.",
      headline: "Settings page flashes on load",
    });
    expect(paramsOf(gateway, "sessions.title.set")).toEqual([expect.objectContaining({ title: "Working on UI" })]);
    expect(deliveredRecord(deliverSessionInput)).toMatchObject({ headline: "Settings page flashes on load" });
  });

  it("past 60 characters is cut to fit and the sender told", async () => {
    const { execute, deliverSessionInput } = harness();
    const result = await execute({
      action: "send",
      sessionKey: "agent:researcher:main",
      message: "hi",
      headline: "w".repeat(75),
    });
    expect(deliveredRecord(deliverSessionInput)).toMatchObject({ headline: "w".repeat(60) });
    expect(result.details).toMatchObject({ status: "accepted", warning: expect.stringMatching(/headline/) });
  });

  it("is absent when not given or blank, never empty", async () => {
    const { execute, deliverSessionInput } = harness();
    await execute({ action: "send", sessionKey: "agent:researcher:main", message: "hi" });
    expect(deliveredRecord(deliverSessionInput)).not.toHaveProperty("headline");
    await execute({ action: "send", sessionKey: "agent:researcher:main", message: "hi again", headline: " \n " });
    expect(deliveredRecord(deliverSessionInput)).not.toHaveProperty("headline");
  });

  it("a hostile headline is refused by name, and nothing is sent", async () => {
    const { execute, deliverSessionInput } = harness();
    for (const headline of [42, "ok\u0000bad", "ok\u001b[31m", "x".repeat(5_000)]) {
      const result = await execute({ action: "send", sessionKey: "agent:researcher:main", message: "hi", headline });
      expect(result.details).toMatchObject({ status: "error", error: expect.stringMatching(/^headline /) });
    }
    expect(deliverSessionInput).not.toHaveBeenCalled();
  });

  it("a hostile headline on start is refused before anything is opened or delivered", async () => {
    const { gateway, execute, deliverSessionInput } = harness();
    const result = await execute({
      action: "start",
      agentId: "researcher",
      title: "Working on UI",
      message: "hi",
      headline: "a\u0007b",
    });
    expect(result.details).toMatchObject({ status: "error", error: expect.stringMatching(/^headline /) });
    expect(gateway).not.toHaveBeenCalled();
    expect(deliverSessionInput).not.toHaveBeenCalled();
  });

  it("send still refuses a title", async () => {
    const { execute } = harness();
    const result = await execute({
      action: "send",
      sessionKey: "agent:researcher:main",
      message: "hi",
      headline: "A headline",
      title: "Working on UI",
    });
    expect(result.details).toMatchObject({
      status: "error",
      error: expect.stringContaining("send does not accept title"),
    });
  });
});
