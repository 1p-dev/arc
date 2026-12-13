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
const { holdRunTurnOrigin, resetRunTurnOriginsForTest } = await import("../turn-origin.js");
const { OUTSIDE_TURN_ERROR_CODE, OUTSIDE_TURN_REFUSAL_MESSAGE } = await import(
  "../tools/policy/outside-turn-gate.js"
);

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
  resetRunTurnOriginsForTest();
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

function harness(
  applied: Applied = { ok: true },
  runtimeOverrides: Partial<Parameters<typeof createAgentChatRuntime>[0]> = {},
) {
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
    { agentSessionKey: "agent:main:main", config, callGateway: gateway as never, ...runtimeOverrides },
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

  describe("outside-turn starts cannot carry hand-over pins, skills or tools", () => {
    it.each([
      ["pinnedFiles", { pinnedFiles: ["arc/DIRECTIVE.md"] }],
      ["pinnedText", { pinnedText: ["Keep notes here."] }],
      ["skills", { skills: ["delegate"] }],
      ["tools", { tools: ["arc"] }],
      ["preCompactionPins", { preCompactionPins: ["arc/PRE.md"] }],
      ["postCompactionPins", { postCompactionPins: ["arc/POST.md"] }],
    ])("refuses %s on a contact-origin outside turn before creating a session", async (_field, extra) => {
      const runId = "run-outside-contact";
      holdRunTurnOrigin(runId, { origin: "direct", passedOn: false });
      const { execute, applySessionHandOver, deliverSessionInput, operations } = harness(
        { ok: true },
        { agentSessionKey: "agent:main:telegram:default:direct:77", runId },
      );

      const result = await execute(start(extra));

      expect(result.details).toMatchObject({
        status: "forbidden",
        code: OUTSIDE_TURN_ERROR_CODE,
        error: OUTSIDE_TURN_REFUSAL_MESSAGE,
      });
      expect(operations).not.toContain("gateway:sessions.create");
      expect(applySessionHandOver).not.toHaveBeenCalled();
      expect(deliverSessionInput).not.toHaveBeenCalled();
    });

    it("refuses hand-over when the run has no recorded origin or sessionRefused is set", async () => {
      const unownedRunId = "run-outside-unowned";
      const unowned = harness({ ok: true }, { runId: unownedRunId });
      const unownedResult = await unowned.execute(start({ pinnedFiles: ["arc/DIRECTIVE.md"] }));
      expect(unownedResult.details).toMatchObject({
        status: "forbidden",
        code: OUTSIDE_TURN_ERROR_CODE,
        error: OUTSIDE_TURN_REFUSAL_MESSAGE,
      });
      expect(unowned.applySessionHandOver).not.toHaveBeenCalled();

      const refusedRunId = "run-outside-session-refused";
      holdRunTurnOrigin(refusedRunId, { origin: "operator", passedOn: false, sessionRefused: true });
      const refused = harness({ ok: true }, { runId: refusedRunId });
      const refusedResult = await refused.execute(start({ pinnedText: ["secret"] }));
      expect(refusedResult.details).toMatchObject({
        status: "forbidden",
        code: OUTSIDE_TURN_ERROR_CODE,
        error: OUTSIDE_TURN_REFUSAL_MESSAGE,
      });
      expect(refused.applySessionHandOver).not.toHaveBeenCalled();
    });

    it("still allows an outside turn to start a plain child session without hand-over fields", async () => {
      const runId = "run-outside-plain-start";
      holdRunTurnOrigin(runId, { origin: "direct", passedOn: false });
      const { execute, applySessionHandOver } = harness(
        { ok: true },
        { agentSessionKey: "agent:main:telegram:default:direct:77", runId },
      );

      const result = await execute(start({}));

      expect(result.details).toMatchObject({ status: "accepted" });
      expect(applySessionHandOver).not.toHaveBeenCalled();
    });

    it("keeps inside operator-origin turns able to hand over pins, skills and tools", async () => {
      const runId = "run-inside-operator";
      holdRunTurnOrigin(runId, { origin: "operator", passedOn: false });
      const { execute, applySessionHandOver } = harness({ ok: true }, { runId });

      const result = await execute(
        start({
          pinnedFiles: ["arc/DIRECTIVE.md"],
          pinnedText: ["Keep notes."],
          skills: ["delegate"],
          tools: ["arc"],
        }),
      );

      expect(result.details).toMatchObject({ status: "accepted" });
      expect(applySessionHandOver).toHaveBeenCalledOnce();
    });
  });
});
