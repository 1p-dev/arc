import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CONTACT_FAILURE_TEXT } from "../canon/contact-failure.js";
import type { PlayerOneConfig } from "../config/config.js";
import { keepRunFailureReason } from "../gateway/run-failure-reason.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../utils/message-channel.js";
import {
  __testing as subagentControlTesting,
  buildSpawnedSessionRunView,
  buildSubagentList,
  killSubagentRunAdmin,
  sendControlledSubagentMessage,
  steerControlledSubagentRun,
} from "./subagent-control.js";
import {
  addSubagentRunForTests,
  getSubagentRunByChildSessionKey,
  resetSubagentRegistryForTests,
} from "./subagent-registry.js";

const inside = vi.hoisted(() => ({ keys: new Set<string>() }));
vi.mock("./tools/policy/inside-session.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./tools/policy/inside-session.js")>()),
  insideSessionPassesOn: (key: string) => inside.keys.has(key),
}));

describe("sendControlledSubagentMessage", () => {
  it("rejects runs controlled by another session", async () => {
    const result = await sendControlledSubagentMessage({
      cfg: {
        channels: { whatsapp: { allowFrom: ["*"] } },
      } as PlayerOneConfig,
      controller: {
        controllerSessionKey: "agent:main:subagent:leaf",
        callerSessionKey: "agent:main:subagent:leaf",
        callerIsSubagent: true,
        controlScope: "children",
      },
      entry: {
        runId: "run-foreign",
        childSessionKey: "agent:main:subagent:other",
        requesterSessionKey: "agent:main:main",
        requesterDisplayKey: "main",
        controllerSessionKey: "agent:main:subagent:other-parent",
        task: "foreign run",
        cleanup: "keep",
        createdAt: Date.now() - 5_000,
        startedAt: Date.now() - 4_000,
        endedAt: Date.now() - 1_000,
        outcome: { status: "ok" },
      },
      message: "continue",
    });

    expect(result).toEqual({
      status: "forbidden",
      error: "Subagents can only control runs spawned from their own session.",
    });
  });
});

// Arc lane F review, re-check 2: a manager's steer reached its session with no
// sender, so it could not lift that session's halt, and the gateway took the
// message for the operator's. A steer and a message say who sent them.
describe("a controller's steer and message name it as their sender", () => {
  const LEAD = "agent:main:subagent:lead";
  const WORKER = "agent:main:subagent:worker";
  const controller = {
    controllerSessionKey: LEAD,
    callerSessionKey: LEAD,
    callerIsSubagent: true,
    controlScope: "children" as const,
  };
  const entry = {
    runId: "run-worker",
    childSessionKey: WORKER,
    requesterSessionKey: LEAD,
    requesterDisplayKey: "lead",
    controllerSessionKey: LEAD,
    task: "write the page",
    cleanup: "keep" as const,
    createdAt: 1,
    startedAt: 1,
  };
  let directory = "";
  let cfg: PlayerOneConfig;
  const calls: Array<{ method?: string; params?: Record<string, unknown> }> = [];

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-control-sender-"));
    const storePath = path.join(directory, "sessions.json");
    fs.writeFileSync(storePath, "{}", "utf-8");
    cfg = { session: { mainKey: "main", store: storePath } } as PlayerOneConfig;
    calls.length = 0;
    subagentControlTesting.setDepsForTest({
      callGateway: (async (opts: { method?: string; params?: Record<string, unknown> }) => {
        calls.push(opts);
        if (opts.method === "agent") {
          return { runId: "run-next" };
        }
        return opts.method === "chat.history" ? { messages: [] } : { status: "ok" };
      }) as never,
    });
  });

  afterEach(() => {
    subagentControlTesting.setDepsForTest();
    resetSubagentRegistryForTests({ persist: false });
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it("says a sent message is waiting for a slot, and behind how many, when the wait ends before it starts", async () => {
    const queued = { lane: "subagent", queuedAhead: 2, activeCount: 8, queuedAt: 1234 };
    subagentControlTesting.setDepsForTest({
      callGateway: (async (opts: { method?: string }) =>
        opts.method === "agent"
          ? { runId: "run-next" }
          : opts.method === "agent.wait"
            ? { status: "timeout", waitExpired: true, queued }
            : { messages: [] }) as never,
    });

    await expect(sendControlledSubagentMessage({ cfg, controller, entry, message: "go on" })).resolves.toEqual({
      status: "timeout",
      runId: "run-next",
      queued,
    });
  });

  it("tells an inside lead why its helper's run failed, and any other chat the neutral sentence", async () => {
    keepRunFailureReason("run-next", { status: "error", error: "Work hit its weekly limit", ownerFailure: true });
    subagentControlTesting.setDepsForTest({
      callGateway: (async (opts: { method?: string }) =>
        opts.method === "agent" ? { runId: "run-next" } : { status: "error", error: CONTACT_FAILURE_TEXT }) as never,
    });
    const send = async () => await sendControlledSubagentMessage({ cfg, controller, entry, message: "go on" });
    inside.keys.add(LEAD);
    expect(await send()).toMatchObject({ error: expect.stringContaining("Work hit its weekly limit") });
    inside.keys.clear();
    expect(await send()).toMatchObject({ error: CONTACT_FAILURE_TEXT });
  });

  it.each(["steer", "send"] as const)("a %s", async (action) => {
    if (action === "steer") {
      await steerControlledSubagentRun({ cfg, controller, entry, message: "go on" });
    } else {
      await sendControlledSubagentMessage({ cfg, controller, entry, message: "go on" });
    }
    const agentCall = calls.find((call) => call.method === "agent");
    expect(agentCall?.params?.inputProvenance).toEqual({
      kind: "inter_session",
      sourceSessionKey: LEAD,
      sourceChannel: INTERNAL_MESSAGE_CHANNEL,
      sourceTool: "subagents",
    });
  });
});

describe("killSubagentRunAdmin", () => {
  afterEach(() => {
    resetSubagentRegistryForTests({ persist: false });
  });

  it("kills a subagent by session key without requester ownership checks", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-subagent-admin-kill-"));
    const storePath = path.join(tmpDir, "sessions.json");
    const childSessionKey = "agent:main:subagent:worker";

    fs.writeFileSync(
      storePath,
      JSON.stringify(
        {
          [childSessionKey]: {
            sessionId: "sess-worker",
            updatedAt: Date.now(),
          },
        },
        null,
        2,
      ),
      "utf-8",
    );

    addSubagentRunForTests({
      runId: "run-worker",
      childSessionKey,
      controllerSessionKey: "agent:main:other-controller",
      requesterSessionKey: "agent:main:other-requester",
      requesterDisplayKey: "other-requester",
      task: "do the work",
      cleanup: "keep",
      createdAt: Date.now() - 5_000,
      startedAt: Date.now() - 4_000,
    });

    const cfg = {
      session: { store: storePath },
    } as PlayerOneConfig;

    const result = await killSubagentRunAdmin({
      cfg,
      sessionKey: childSessionKey,
    });

    expect(result).toMatchObject({
      found: true,
      killed: true,
      runId: "run-worker",
      sessionKey: childSessionKey,
    });
    expect(getSubagentRunByChildSessionKey(childSessionKey)?.endedAt).toBeTypeOf("number");
  });

  it("returns found=false when the session key is not tracked as a subagent run", async () => {
    const result = await killSubagentRunAdmin({
      cfg: {} as PlayerOneConfig,
      sessionKey: "agent:main:subagent:missing",
    });

    expect(result).toEqual({ found: false, killed: false });
  });
});

// Check 5 of roll 112 on mai: a worker started by `teammate start` (no registry
// run) and stopped by its manager read "done" in the agent's list, for twice the
// time it ran. The sessions list read the row: killed, runtimeMs = endedAt -
// startedAt. The list now reads the same row.
describe("a stopped session in the run lists", () => {
  const startedAt = 1_794_914_312_465;
  const endedAt = 1_794_914_343_709;
  // Far enough back that the fixed 2026 timestamps count as recent.
  const RECENT_MINUTES = 24 * 60 * 365 * 10;
  const row = (status: "killed" | "done") => ({
    sessionId: "sess-w60b",
    updatedAt: endedAt,
    status,
    startedAt,
    endedAt,
    runtimeMs: endedAt - startedAt,
  });
  const listed = (status: "killed" | "done") => {
    const run = buildSpawnedSessionRunView({
      childSessionKey: "agent:pip:subagent:w60b",
      controllerSessionKey: "agent:pip:main",
      entry: row(status),
    });
    const list = buildSubagentList({ cfg: {} as PlayerOneConfig, runs: [run], recentMinutes: RECENT_MINUTES });
    return list.recent[0];
  };

  it("reads stopped when the row says the session was killed, and done when it finished on its own", () => {
    expect(listed("killed")?.status).toBe("stopped");
    expect(listed("done")?.status).toBe("done");
  });

  it("reports the time it ran once, as endedAt minus startedAt", () => {
    for (const status of ["killed", "done"] as const) {
      expect(listed(status)?.runtimeMs).toBe(endedAt - startedAt);
    }
  });
});
