import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { DeliverSessionInputParams } from "../session-input/types.js";

/**
 * Arc: a position is a teammate label, and a session is given it in the call
 * that creates it. `teammate` start takes `label` as the new session's label;
 * one another session holds refuses the start before a row exists.
 */

const { __testing, createAgentChatRuntime } = await import("./runtime.js");
const { closeTeamChatThreadStore, setTeamChatDbPathForTests } = await import("./thread-store.js");

let tempDir = "";

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-chat-label-"));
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

const config = {
  agents: { list: [{ id: "main" }, { id: "worker" }] },
  tools: { sessions: { visibility: "all" } },
  session: { agentToAgent: { maxPingPongTurns: 7 } },
} as PlayerOneConfig;

type GatewayCall = { method: string; params?: Record<string, unknown> };

function harness(takenLabel?: string) {
  const gateway = vi.fn(async (request: GatewayCall) => {
    if (request.method === "sessions.create" && takenLabel && request.params?.label === takenLabel) {
      throw new Error(`label already in use: ${takenLabel}`);
    }
    return { ok: true };
  });
  const deliverSessionInput = vi.fn(async (_params: DeliverSessionInputParams) => ({
    deliveryId: "delivery-1",
    status: "queued" as const,
  }));
  const execute = createAgentChatRuntime(
    { agentSessionKey: "agent:main:main", config, callGateway: gateway as never },
    { deliverSessionInput, inheritSessionProjectId: vi.fn(() => "default") },
  );
  const created = () =>
    gateway.mock.calls.map(([request]) => request).filter((request) => request.method === "sessions.create");
  return { execute, created, deliverSessionInput, gateway };
}

const start = (extra: Record<string, unknown>) => ({
  action: "start",
  agentId: "worker",
  title: "Release notes",
  message: "Write the release notes.",
  ...extra,
});

describe("teammate action=start gives the new session the label it names", () => {
  it("creates the session under that label", async () => {
    const { execute, created } = harness();
    const result = await execute(start({ label: "  release-notes-writer  " }));

    expect(result.details).toMatchObject({ status: "accepted" });
    expect(created()).toHaveLength(1);
    expect(created()[0].params).toMatchObject({ label: "release-notes-writer", agentId: "worker" });
  });

  it("keeps the generated label when none is named", async () => {
    const { execute, created } = harness();
    await execute(start({}));

    expect(String(created()[0].params?.label)).toMatch(/^team-chat-main-[0-9a-f]{8}$/);
  });

  it("is refused, creating and delivering nothing, when another session holds the label", async () => {
    const { execute, deliverSessionInput, gateway } = harness("release-notes-writer");
    const result = await execute(start({ label: "release-notes-writer" }));

    expect(result.details).toMatchObject({ status: "error" });
    expect(String((result.details as { error?: unknown }).error)).toContain("label already in use");
    expect(deliverSessionInput).not.toHaveBeenCalled();
    expect(gateway.mock.calls.some(([request]) => request.method === "sessions.patch")).toBe(false);
  });
});
