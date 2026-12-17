import os from "node:os";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions.js";
import { validateSessionsPatchParams } from "../gateway/protocol/index.js";
import { applySessionsPatchToStore } from "../gateway/sessions-patch.js";
import type { TurnOrigin } from "../sessions/message-origin.js";
import type { SessionOwnerAuthoritySource } from "./session-owner-authority.js";
import { resetSubagentRegistryForTests } from "./subagent-registry.js";
import { spawnSubagentDirect } from "./subagent-spawn.js";
import { holdRunTurnOrigin, resetRunTurnOriginsForTest } from "./turn-origin.js";

// A helper `sessions_spawn` starts from the operator's own turn carries the owner flag on its row before its
// first turn; a helper of any other turn, or of a spawn with no run behind it, does not.

const callGatewayMock = vi.fn();
// What the requester's own record says of its latest turn, when no run speaks for it: the real reader unless a test
// seeds it, so the no-run guard is proven against a session whose latest turn reads as the operator's.
const notice = vi.hoisted(() => ({
  origin: undefined as import("../sessions/message-origin.js").TurnOrigin | undefined,
}));
const stampMock = vi.fn();
const store: Record<string, SessionEntry> = {};

vi.mock("../gateway/call.js", () => ({
  callGateway: (opts: unknown) => callGatewayMock(opts),
}));

vi.mock("../gateway/session-utils.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../gateway/session-utils.js")>();
  return {
    ...actual,
    loadSessionEntry: (key: string) => ({ canonicalKey: key, storePath: "/store/sessions.json", entry: store[key] }),
  };
});

vi.mock("./command/session-store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./command/session-store.js")>();
  return {
    ...actual,
    stampSessionOwnerAuthority: (params: { storePath: string; sessionKey: string }) => stampMock(params),
  };
});

vi.mock("./turn-origin.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./turn-origin.js")>();
  return {
    ...actual,
    noticeTurnForSession: (sessionKey: string | undefined) => notice.origin ?? actual.noticeTurnForSession(sessionKey),
  };
});

vi.mock("../config/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/config.js")>();
  return {
    ...actual,
    loadConfig: () => ({
      session: { mainKey: "main", scope: "per-sender" },
      agents: { defaults: { workspace: os.tmpdir() } },
    }),
  };
});

vi.mock("./subagent-registry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./subagent-registry.js")>();
  return { ...actual, countActiveRunsForSession: () => 0, registerSubagentRun: () => {} };
});

vi.mock("./subagent-announce.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./subagent-announce.js")>();
  return { ...actual, buildSubagentSystemPrompt: () => "system-prompt" };
});

vi.mock("./subagent-depth.js", () => ({
  getSubagentDepthFromSessionStore: () => 0,
}));

vi.mock("../plugins/hook-runner-global.js", () => ({
  getGlobalHookRunner: () => ({ hasHooks: () => false }),
}));

const REQUESTER = "agent:main:main";
const RUN = "run-owner-flag";

const steps: string[] = [];

async function gateway(request: { method: string; params: Record<string, unknown> }): Promise<unknown> {
  steps.push(request.method);
  const named = request.params.key ?? request.params.sessionKey;
  const key = typeof named === "string" ? named : "";
  if (request.method === "sessions.patch") {
    if (!validateSessionsPatchParams(request.params)) {
      throw new Error("invalid sessions.patch params");
    }
    const applied = await applySessionsPatchToStore({
      cfg: {} as PlayerOneConfig,
      store,
      storeKey: key,
      patch: request.params,
    });
    if (!applied.ok) {
      throw new Error(applied.error.message);
    }
    return { ok: true, entry: applied.entry };
  }
  if (request.method === "agent") {
    return { runId: "run-child" };
  }
  return {};
}

function ctx(params: { senderIsOwner?: boolean; source?: SessionOwnerAuthoritySource; runId?: string }) {
  return {
    agentSessionKey: REQUESTER,
    compactionTurn: {
      sessionKey: REQUESTER,
      sandboxed: false,
      ...(params.runId ? { runId: params.runId } : {}),
      senderIsOwner: params.senderIsOwner,
      ownerAuthoritySource: params.source,
    },
  };
}

describe("sessions_spawn carries the operator's owner flag to its helper", () => {
  beforeEach(() => {
    resetSubagentRegistryForTests();
    resetRunTurnOriginsForTest();
    notice.origin = undefined;
    for (const key of Object.keys(store)) {
      delete store[key];
    }
    steps.length = 0;
    callGatewayMock.mockReset();
    callGatewayMock.mockImplementation(gateway);
    stampMock.mockReset();
    stampMock.mockImplementation(async () => {
      steps.push("owner-flag");
      return true;
    });
  });

  it("from the operator's own turn: the helper's row is stamped after it exists and before its first turn", async () => {
    holdRunTurnOrigin(RUN, { origin: "operator", passedOn: false }, REQUESTER);

    const result = await spawnSubagentDirect(
      { task: "check the paired PC" },
      ctx({ senderIsOwner: true, source: "connection", runId: RUN }),
    );

    expect(result.status).toBe("accepted");
    expect(stampMock).toHaveBeenCalledOnce();
    expect(stampMock.mock.calls[0]?.[0]).toEqual({
      storePath: "/store/sessions.json",
      sessionKey: result.childSessionKey,
    });
    expect(steps.indexOf("owner-flag")).toBeGreaterThan(steps.indexOf("sessions.patch"));
    expect(steps.indexOf("agent")).toBeGreaterThan(steps.indexOf("owner-flag"));
  });

  it.each<[string, TurnOrigin, boolean, SessionOwnerAuthoritySource]>([
    ["a phone call", { origin: "phone", passedOn: false }, true, "connection"],
    ["a channel contact", { origin: "direct", passedOn: false }, false, "none"],
    ["a contact's work passed on", { origin: "direct", passedOn: true }, true, "session-stamp"],
    ["a non-owner turn inside the tree", { origin: "operator", passedOn: false }, false, "none"],
    ["a harness under its owner switch", { origin: "operator", passedOn: false }, true, "delegated"],
    [
      "the owner's own message in a group, contact or sandboxed agent's chat",
      { origin: "operator", passedOn: false, sessionRefused: true },
      true,
      "connection",
    ],
  ])("from %s: the helper starts without it", async (_label, origin, senderIsOwner, source) => {
    holdRunTurnOrigin(RUN, origin, REQUESTER);

    const result = await spawnSubagentDirect(
      { task: "check the paired PC" },
      ctx({ senderIsOwner, source, runId: RUN }),
    );

    expect(steps).toContain("agent");
    expect(result.childSessionKey).toBeTruthy();
    expect(stampMock).not.toHaveBeenCalled();
  });

  it("with no run behind the spawn: the helper starts without it, even when the requester's latest turn reads as the operator's", async () => {
    notice.origin = { origin: "operator", passedOn: false };
    const result = await spawnSubagentDirect(
      { task: "check the paired PC" },
      ctx({ senderIsOwner: true, source: "connection" }),
    );

    expect(steps).toContain("agent");
    expect(result.childSessionKey).toBeTruthy();
    expect(stampMock).not.toHaveBeenCalled();
  });

  it("when the stamp write fails: the helper still starts, without the flag", async () => {
    holdRunTurnOrigin(RUN, { origin: "operator", passedOn: false }, REQUESTER);
    stampMock.mockImplementation(async () => {
      steps.push("owner-flag");
      throw new Error("store write failed");
    });

    const result = await spawnSubagentDirect(
      { task: "check the paired PC" },
      ctx({ senderIsOwner: true, source: "connection", runId: RUN }),
    );

    expect(result.status).toBe("accepted");
    expect(steps).toContain("owner-flag");
    expect(steps.indexOf("agent")).toBeGreaterThan(steps.indexOf("owner-flag"));
    expect(steps).not.toContain("sessions.delete");
  });
});
