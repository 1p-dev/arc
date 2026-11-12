/**
 * The `lock` tool: the holder is the run's own session, with its agent and
 * arc team; break is the operator's, refused to any other turn; a sandboxed
 * session has no locks.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearAgentRunContext, registerAgentRunContext, type AgentRunContext } from "../../infra/agent-events.js";
import { setLockServiceDepsForTests } from "../../locks/service-state.js";
import { stopLockService } from "../../locks/sweeper.js";
import { setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { getDefaultConfig, getEffectiveToolsConfig, type AgentRoleHint } from "../prompt-config/config.js";
import { createLockTool, LOCK_TOOL_NAME } from "./lock-tool.js";
import { TOOLS_ANY_ACTIVE } from "./policy/agent-tool-groups.js";
import { getToolset } from "./registry/toolsets.js";

vi.mock("../../gateway/session-utils.lookup.js", () => ({
  loadSessionEntry: (sessionKey: string) => ({ canonicalKey: sessionKey.trim().toLowerCase() }),
}));
vi.mock("../../sessions/arc-team-store.js", () => ({
  readArcTeamEntryFromStore: (sessionKey: string) =>
    sessionKey === "agent:coder:worker-1" ? { arcTeam: "build" } : { label: "main" },
}));

let scratch = "";
const delivered: unknown[] = [];

function details(result: unknown): Record<string, unknown> {
  return (result as { details: Record<string, unknown> }).details;
}

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "lock-tool-"));
  setPlayerOneDbPathForTests(path.join(scratch, "1p.db"));
  delivered.length = 0;
  setLockServiceDepsForTests({
    deliver: async (params) => {
      delivered.push(params);
      return { deliveryId: "d", status: "queued" };
    },
  });
});

afterEach(() => {
  stopLockService();
  setLockServiceDepsForTests(null);
  setPlayerOneDbPathForTests(null);
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe("lock tool", () => {
  it("claims for the run's own session, with its agent and arc team, and shows it on the board", async () => {
    const tool = createLockTool({ sessionKey: "agent:coder:worker-1" });
    const claimed = details(
      await tool.execute("t1", { action: "claim", resource: "Test-Runner", reason: "lint #12", ttl_minutes: 15 }),
    );
    expect(claimed).toMatchObject({ status: "held", resource: "test-runner" });
    const status = details(await tool.execute("t2", { action: "status" }));
    expect(status.holders).toEqual([
      expect.objectContaining({
        session: "agent:coder:worker-1",
        agent: "coder",
        team: "build",
        reason: "lint #12",
        expiresInMinutes: expect.any(Number),
      }),
    ]);
  });

  it("wait queues behind the holder, and release hands it on", async () => {
    const a = createLockTool({ sessionKey: "agent:main:a" });
    const b = createLockTool({ sessionKey: "agent:main:b" });
    await a.execute("t1", { action: "claim", resource: "deploy-mai", reason: "deploy #9" });
    expect(
      details(await b.execute("t2", { action: "claim", resource: "deploy-mai", reason: "deploy #10" })).status,
    ).toBe("busy");
    expect(
      details(await b.execute("t3", { action: "wait", resource: "deploy-mai", reason: "deploy #10" })),
    ).toMatchObject({
      status: "queued",
      position: 1,
    });
    expect(details(await a.execute("t4", { action: "release", resource: "deploy-mai" })).status).toBe("released");
    expect(delivered).toHaveLength(1);
  });

  it("refuses break to a turn without the operator's authority, and takes it from one with it", async () => {
    const holder = createLockTool({ sessionKey: "agent:main:a" });
    await holder.execute("t1", { action: "claim", resource: "test-runner", reason: "sweep" });

    for (const senderIsOwner of [undefined, false]) {
      const agent = createLockTool({ sessionKey: "agent:main:b", senderIsOwner, ownerAuthoritySource: "none" });
      const refused = details(
        await agent.execute("t2", { action: "break", resource: "test-runner", reason: "mine now" }),
      );
      expect(refused).toMatchObject({ status: "error", error: "operator_only" });
    }
    expect(delivered).toEqual([]);

    const operator = createLockTool({
      sessionKey: "agent:main:main",
      senderIsOwner: true,
      ownerAuthoritySource: "connection",
    });
    const broken = details(
      await operator.execute("t3", { action: "break", resource: "test-runner", reason: "wedged" }),
    );
    expect(broken).toMatchObject({ status: "broken", broken: [expect.objectContaining({ session: "agent:main:a" })] });
    expect(delivered).toHaveLength(1);
  });

  describe("break is the operator speaking, not the owner flag alone", () => {
    const runs: string[] = [];
    const STAMPED = { senderIsOwner: true, ownerAuthoritySource: "session-stamp" } as const;

    afterEach(() => {
      for (const runId of runs.splice(0)) {
        clearAgentRunContext(runId);
      }
    });

    /** Break a held lock from a run with these owner facts and this registered run context. */
    async function tryBreak(
      owner: { senderIsOwner?: boolean; ownerAuthoritySource?: "connection" | "session-stamp" | "none" },
      run?: Omit<AgentRunContext, "sessionKey">,
    ) {
      const holder = createLockTool({ sessionKey: "agent:main:a" });
      await holder.execute("t1", { action: "claim", resource: "test-runner", reason: "sweep" });
      let runId: string | undefined;
      if (run) {
        runId = `run-${runs.length}`;
        runs.push(runId);
        registerAgentRunContext(runId, { sessionKey: "agent:main:main", ...run });
      }
      const tool = createLockTool({ sessionKey: "agent:main:main", runId, ...owner });
      return details(await tool.execute("t2", { action: "break", resource: "test-runner", reason: "wedged" }));
    }

    it.each([
      // A cron or hook run hands its tools the owner flag with no resolver behind it (`cron/isolated-agent/run.ts`).
      ["a cron run: the owner flag and no authority source", { senderIsOwner: true }, { verboseLevel: "off" }],
      // As production runs the HTTP surfaces: no owner source, no provenance in the run context.
      ["an app on either HTTP API, as production runs it", { senderIsOwner: true }, { verboseLevel: "off" }],
      // The second guard, by provenance alone.
      [
        "an app on the openai-compatible API, by its provenance",
        { senderIsOwner: true, ownerAuthoritySource: "connection" },
        { inputProvenance: { kind: "external_user", sourceChannel: "openai-http" } },
      ],
      [
        "an app on the openresponses API, by its provenance",
        { senderIsOwner: true, ownerAuthoritySource: "connection" },
        { inputProvenance: { kind: "external_user", sourceChannel: "openresponses-http" } },
      ],
      [
        "a teammate's message in a session the operator's stamp covers",
        STAMPED,
        { inputProvenance: { kind: "inter_session", sourceSessionKey: "agent:main:b", sourceTool: "teammate" } },
      ],
      [
        "a timer's system entry in a session the operator's stamp covers",
        STAMPED,
        { inputSystemEntry: { type: "system-notice", text: "Check on it.", idempotencyKey: "t-1" } },
      ],
      [
        "an internal system turn in a session the operator's stamp covers",
        STAMPED,
        { inputProvenance: { kind: "internal_system" } },
      ],
    ] as Array<
      [
        string,
        { senderIsOwner?: boolean; ownerAuthoritySource?: "connection" | "session-stamp" },
        Omit<AgentRunContext, "sessionKey">,
      ]
    >)("refuses %s", async (_case, owner, run) => {
      expect(await tryBreak(owner, run)).toMatchObject({ status: "error", error: "operator_only" });
      expect(delivered).toEqual([]);
    });

    // The browser's chat.send goes through the auto-reply path, which registers no
    // provenance (`auto-reply/reply/agent-runner-execution.ts`): no provenance is the
    // operator's ordinary turn, so a missing one cannot be a reason to refuse.
    it.each([
      [
        "the operator's own chat turn, which records no provenance",
        { senderIsOwner: true, ownerAuthoritySource: "connection" },
      ],
      ["a later turn in the stamped chat", STAMPED],
    ] as const)("takes it from %s", async (_case, owner) => {
      expect(await tryBreak(owner, { verboseLevel: "off", isControlUiVisible: true })).toMatchObject({
        status: "broken",
      });
      expect(delivered).toHaveLength(1);
    });

    it("takes it from the operator's turn when the run context is gone, the same as a turn that never recorded one", async () => {
      expect(await tryBreak({ senderIsOwner: true, ownerAuthoritySource: "connection" })).toMatchObject({
        status: "broken",
      });
    });
  });

  it("asks for a reason, and refuses a sandboxed session outright", async () => {
    const tool = createLockTool({ sessionKey: "agent:main:a" });
    await expect(tool.execute("t1", { action: "claim", resource: "test-runner" })).rejects.toThrow(/reason/);
    await expect(tool.execute("t2", { action: "claim", resource: "a\nb", reason: "x" })).rejects.toThrow(/one line/);
    const jailed = createLockTool({ sessionKey: "agent:support:x", sandboxed: true });
    expect(details(await jailed.execute("t3", { action: "status" }))).toMatchObject({ error: "sandbox_forbidden" });
  });
});

describe("the lock tool's place", () => {
  it("is the last member of the arc toolset, so no other member's place moved, and every active agent may load it", () => {
    const arc = getToolset("arc")?.tools ?? [];
    expect(arc.at(-1)).toBe(LOCK_TOOL_NAME);
    expect(arc.slice(0, -1)).toEqual(["journal", "teammate", "oc_subagents", "timer", "pins", "teammate_send"]);
    expect(TOOLS_ANY_ACTIVE).toContain(LOCK_TOOL_NAME);
  });

  it.each<AgentRoleHint>(["main", "coordinator", "worker", "engram", "passthrough", "sandbox"])(
    "is neither force-loaded nor hinted for a %s agent",
    (role) => {
      const tools = getEffectiveToolsConfig(getDefaultConfig(role), role, role === "sandbox");
      expect(tools.forceLoaded).not.toContain(LOCK_TOOL_NAME);
      expect(tools.hinted).not.toContain(LOCK_TOOL_NAME);
    },
  );
});
