import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { DeliverSessionInputParams } from "../session-input/types.js";

/**
 * Arc: `teammate` start hands the session it creates its pinned files and the
 * skills it keeps, in the call that gives it its title, description and model.
 * They are applied once the new session's row and project exist, inside the
 * start's own rollback, and before its first message is delivered.
 */

const { __testing, createAgentChatRuntime } = await import("./runtime.js");
const { closeTeamChatThreadStore, setTeamChatDbPathForTests } = await import("./thread-store.js");

let tempDir = "";

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-chat-hand-over-"));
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

type Applied =
  | { ok: true; warning?: string; toolsNotLoaded?: Array<{ name: string; reason: string }> }
  | { ok: false; message: string };

function harness(applied: Applied = { ok: true }) {
  const operations: string[] = [];
  const gateway = vi.fn(async (request: { method: string; params?: Record<string, unknown> }) => {
    operations.push(`gateway:${request.method}`);
    return { ok: true };
  });
  const deliverSessionInput = vi.fn(async (_params: DeliverSessionInputParams) => {
    operations.push("deliver");
    return { deliveryId: "delivery-1", status: "queued" as const };
  });
  const applySessionHandOver = vi.fn(async (_params: Record<string, unknown>) => {
    operations.push("hand-over");
    return applied;
  });
  const execute = createAgentChatRuntime(
    { agentSessionKey: "agent:main:main", config, callGateway: gateway as never },
    {
      deliverSessionInput,
      applySessionHandOver: applySessionHandOver as never,
      inheritSessionProjectId: vi.fn(() => {
        operations.push("project:inherit");
        return "default";
      }),
    },
  );
  return { execute, applySessionHandOver, deliverSessionInput, operations };
}

const start = (extra: Record<string, unknown>) => ({
  action: "start",
  agentId: "worker",
  title: "Release notes",
  message: "Write the release notes.",
  ...extra,
});

describe("teammate action=start hands over pinned files, texts, skills and tools", () => {
  it("applies them after the row and its project exist, before the first message is delivered, as the creator's", async () => {
    const { execute, applySessionHandOver, operations } = harness();
    const result = await execute(
      start({
        pinnedFiles: ["arc/DIRECTIVE.md", "arc/WORKERS.md"],
        pinnedText: ["Keep notes in arc/work/writer."],
        skills: ["delegate"],
        tools: ["arc"],
      }),
    );

    expect(result.details).toMatchObject({ status: "accepted" });
    expect(applySessionHandOver).toHaveBeenCalledOnce();
    expect(applySessionHandOver.mock.calls[0][0]).toMatchObject({
      cfg: config,
      sessionKey: (result.details as { sessionKey: string }).sessionKey,
      handOver: {
        pinnedFiles: ["arc/DIRECTIVE.md", "arc/WORKERS.md"],
        pinnedText: ["Keep notes in arc/work/writer."],
        skills: ["delegate"],
        tools: ["arc"],
      },
      pinnedBy: expect.any(String),
      caller: "team-chat:start",
    });
    expect(operations.indexOf("hand-over")).toBeGreaterThan(operations.indexOf("project:inherit"));
    expect(operations.indexOf("deliver")).toBeGreaterThan(operations.indexOf("hand-over"));
  });

  // Review of pins, should-fix 6: the creator is told what a pins add would tell it.
  it("the start's result carries the hand-over's 64 KB warning and the toolset tools it left out", async () => {
    const notes = {
      warning: "Your pinned files and texts come to 70 KB, past 64 KB.",
      toolsNotLoaded: [{ name: "teammate", reason: "not in policy" }],
    };
    const { execute } = harness({ ok: true, ...notes });
    const result = await execute(start({ pinnedFiles: ["arc/PLAN.md"], tools: ["arc"] }));

    expect(result.details).toMatchObject({ status: "accepted", pins: notes });
  });

  it("a refused hand-over rolls the new session back and delivers nothing", async () => {
    const { execute, deliverSessionInput, operations } = harness({
      ok: false,
      message: 'pinnedFiles: "arc/GONE.md" is not in the session\'s workspace. No session was created.',
    });
    const result = await execute(start({ pinnedFiles: ["arc/GONE.md"] }));

    expect(result.details).toMatchObject({ status: "error" });
    expect(String((result.details as { error?: unknown }).error)).toContain("arc/GONE.md");
    expect(operations).toContain("gateway:sessions.delete");
    expect(deliverSessionInput).not.toHaveBeenCalled();
  });

  it.each([
    ["a traversal", { pinnedFiles: ["../main/DIRECTIVE.md"] }],
    ["an absolute path that steps out of any workspace", { pinnedFiles: ["/home/node/library/../../etc/passwd"] }],
    ["a skill name that is not one", { skills: ["../evil"] }],
  ])("refuses %s before anything is created", async (_case, extra) => {
    const { execute, applySessionHandOver, operations } = harness();
    const result = await execute(start(extra));

    expect(result.details).toMatchObject({ status: "error" });
    expect(operations).not.toContain("gateway:sessions.create");
    expect(applySessionHandOver).not.toHaveBeenCalled();
  });

  // The new session's workspace is not known until its row exists, so a full path is judged by the apply.
  it("passes an absolute path on for the apply to judge against the new session's workspace", async () => {
    const { execute, applySessionHandOver } = harness();
    const result = await execute(start({ pinnedFiles: ["/home/node/.1p/workspaces/library/arc/PLAN.md"] }));

    expect(result.details).toMatchObject({ status: "accepted" });
    expect(applySessionHandOver.mock.calls[0][0]).toMatchObject({
      handOver: { pinnedFiles: ["/home/node/.1p/workspaces/library/arc/PLAN.md"] },
    });
  });

  it("a start without them applies nothing", async () => {
    const { execute, applySessionHandOver } = harness();
    const result = await execute(start({}));

    expect(result.details).toMatchObject({ status: "accepted" });
    expect(applySessionHandOver).not.toHaveBeenCalled();
  });

  it.each([
    ["pinnedFiles", ["arc/DIRECTIVE.md"]],
    ["pinnedText", ["note"]],
    ["skills", ["delegate"]],
    ["tools", ["arc"]],
  ])("send refuses %s, naming start and the pins tool", async (field, value) => {
    const { execute } = harness();
    const result = await execute({
      action: "send",
      sessionKey: "agent:worker:subagent:existing",
      message: "hello",
      [field]: value,
    });

    expect(result.details).toMatchObject({ status: "error" });
    expect(String((result.details as { error?: unknown }).error)).toContain(`send does not accept ${field}`);
    expect(String((result.details as { error?: unknown }).error)).toContain("action=start");
    expect(String((result.details as { error?: unknown }).error)).toContain("pins tool");
  });

  it("there is no pin action any more: pins is its own tool", async () => {
    const { execute } = harness();
    const result = await execute({ action: "pin", pinnedFiles: ["arc/DIRECTIVE.md"] });

    expect(result.details).toMatchObject({ status: "error", error: "Unsupported action: pin" });
  });
});
