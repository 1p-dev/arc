import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import googleAntigravityPlugin from "../../extensions/google-antigravity/index.js";
import { useBundledProviderPlugins } from "../../test/helpers/bundled-provider-plugins.js";
import { AcpSessionManager } from "../acp/control-plane/manager.core.js";
import { readHarnessSessionStart } from "../acp/control-plane/manager.hand-over.js";
import { DEFAULT_DEPS, type AcpSessionManagerDeps } from "../acp/control-plane/manager.types.js";
import { encodeHarnessHandle } from "../acp/harness-client/handle.js";
import { ensureConfiguredAcpBindingSession, resetAcpSessionInPlace } from "../acp/persistent-bindings.lifecycle.js";
import { registerAcpRuntimeBackend, unregisterAcpRuntimeBackend } from "../acp/runtime/registry.js";
import { upsertAcpSessionMeta } from "../acp/runtime/session-meta.js";
import type { AcpRuntime, AcpRuntimeCapabilities, AcpRuntimeHandle } from "../acp/runtime/types.js";
import { buildHarnessHandOver, harnessAgentFirstPromptBrief } from "../agents/agent-harness/hand-over.js";
import { openHarnessAgentChat } from "../agents/agent-harness/open-chat.js";
import { resolveHarnessAgentTarget } from "../agents/agent-harness/start-target.js";
import { defaultAgentHarnessRow, setAgentHarness } from "../agents/agent-harness/store.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  updateAuthProfileStoreWithLock,
} from "../agents/auth-profiles/store.js";
import { readHarnessPoolValue, setRoutingDbPathForTests, writeHarnessPoolValue } from "../agents/routing/store.js";
import { machineSignInProfileId } from "../canon/machine-sign-in.js";
import type { PlayerOneConfig } from "../config/config.js";
import {
  clearSessionStoreCacheForTest,
  getSessionEntry,
  resolveStorePath,
  SessionStore,
  type SessionEntry,
} from "../config/sessions.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import {
  validateAgentParams,
  validateChatSendParams,
  validateSessionsCreateParams,
  validateSessionsPatchParams,
} from "../gateway/protocol/index.js";
import { applySessionsPatchToStore } from "../gateway/sessions-patch.js";
import { changeMachine } from "../machines/store.js";
import { resetHarnessSessionCredentialsForTests } from "../mcp-server/harness-session/credential.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { resetHarnessKeyFilesForTests } from "../vault/harness-key-file-registry.js";
import { settleOffPathEntryWrites } from "./off-path-entry-writes.js";
import { buildHarnessSessionTargetForStart, resolveSessionTargetForRowUpdate } from "./session-target-start.js";
import { readStoredSessionTarget, writeSessionTarget } from "./session-target-store.js";
import { createSessionTarget, readSessionTarget } from "./session-target.js";

vi.mock("../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([googleAntigravityPlugin]);

const TEST_BACKEND_ID = "session-target-at-start-test-backend";

const BASE_CFG: PlayerOneConfig = {
  acp: {
    enabled: true,
    backend: TEST_BACKEND_ID,
    dispatch: { enabled: true },
  },
  agents: {
    list: [
      { id: "main", default: true },
      { id: "claude-local" },
      { id: "codex-remote" },
      { id: "agy-default-home" },
      { id: "agy-named-home" },
      { id: "agy-unplaced" },
      { id: "custom-acp" },
    ],
  },
};

function makeFakeRuntime(overrides?: Partial<AcpRuntime>): {
  runtime: AcpRuntime;
  ensureSession: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
} {
  const ensureSession = vi.fn(
    async (input: {
      sessionKey: string;
      agent: string;
      mode: "persistent" | "oneshot";
      cwd?: string;
      computer?: { name: string; nodeId: string; reach: "folder" | "computer"; home?: string };
    }): Promise<AcpRuntimeHandle> => ({
      sessionKey: input.sessionKey,
      backend: TEST_BACKEND_ID,
      runtimeSessionName: encodeHarnessHandle({
        name: input.sessionKey,
        agent: input.agent,
        cwd: input.computer ? "" : (input.cwd ?? "/tmp/work"),
        mode: input.mode,
        backendSessionId: "backend-session-1",
        ...(input.computer ? { computer: input.computer } : {}),
      }),
      ...(input.cwd ? { cwd: input.cwd } : {}),
      backendSessionId: "backend-session-1",
    }),
  );
  const close = vi.fn(async () => {});
  const runtime: AcpRuntime = {
    ensureSession,
    runTurn: vi.fn(async function* () {
      yield { type: "done" as const };
    }),
    getCapabilities: vi.fn(
      async (): Promise<AcpRuntimeCapabilities> => ({
        controls: ["session/status", "session/set_config_option"],
      }),
    ),
    setConfigOption: vi.fn(async () => {}),
    getStatus: vi.fn(async () => ({ summary: "status=alive", details: { status: "alive" } })),
    cancel: vi.fn(async () => {}),
    close,
    routesThroughEndpoint: () => true,
    deliversSystemPrompt: () => true,
    ...overrides,
  };
  return { runtime, ensureSession, close };
}

function makeManager(runtime: AcpRuntime, extraDeps?: Partial<AcpSessionManagerDeps>): AcpSessionManager {
  return new AcpSessionManager({
    ...DEFAULT_DEPS,
    requireRuntimeBackend: () => ({ id: TEST_BACKEND_ID, runtime }),
    harnessEndpoint: {
      routingAccount: async () => "routes",
      wasRouted: async () => true,
      servedModels: async () => ({ main: "claude-sonnet-5-5", served: [] }),
      ensureKey: async () => true,
      endKey: async () => {},
      ownSignInAccount: async () => undefined,
    },
    ...extraDeps,
  });
}

let tmpRoot = "";
let previousStateDir: string | undefined;
let previousHome: string | undefined;

function storePathFor(agentId: string): string {
  return resolveStorePath(BASE_CFG.session?.store, { agentId });
}

beforeEach(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "session-target-at-start-"));
  const stateDir = path.join(tmpRoot, "state");
  const homeDir = path.join(tmpRoot, "home");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  previousHome = process.env.PLAYER_ONE_HOME;
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_HOME = homeDir;
  setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
  setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
  setSessionsDbPathForTests(path.join(stateDir, "sessions.db"));
  closePlayerOneDb();
  clearSessionStoreCacheForTest();

  const provenance = { createdBy: "test", createdAt: 1, updatedBy: "test", updatedAt: 1 };
  await changeMachine("work-box", () => ({
    write: {
      name: "work-box",
      kind: "sidekick",
      nodeId: "node-work",
      setup: [],
      notes: "",
      provenance,
    },
    result: undefined,
  }));
  await changeMachine("other-box", () => ({
    write: {
      name: "other-box",
      kind: "sidekick",
      nodeId: "node-other",
      setup: [],
      notes: "",
      provenance,
    },
    result: undefined,
  }));
  await setAgentHarness(defaultAgentHarnessRow("claude-local", "claude"));
  await setAgentHarness({
    ...defaultAgentHarnessRow("codex-remote", "codex"),
    machine: "work-box",
  });
  await setAgentHarness({
    ...defaultAgentHarnessRow("agy-default-home", "antigravity"),
    machine: "work-box",
  });
  await setAgentHarness({
    ...defaultAgentHarnessRow("agy-named-home", "antigravity"),
    machine: "work-box",
    signInHome: "work-home",
  });
  await setAgentHarness(defaultAgentHarnessRow("agy-unplaced", "antigravity"));
});

afterEach(async () => {
  unregisterAcpRuntimeBackend(TEST_BACKEND_ID);
  await settleOffPathEntryWrites();
  resetHarnessSessionCredentialsForTests();
  resetHarnessKeyFilesForTests();
  closePlayerOneDb();
  closeSessionsDb();
  setPlayerOneDbPathForTests(null);
  setRoutingDbPathForTests(null);
  setSessionsDbPathForTests(null);
  clearSessionStoreCacheForTest();
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  if (previousHome === undefined) {
    delete process.env.PLAYER_ONE_HOME;
  } else {
    process.env.PLAYER_ONE_HOME = previousHome;
  }
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe("Mode 2 unplaced agent with defaultMachineId set", () => {
  it("refuses before initializeSession and leaves no row or target while keeping defaultMachineId stored", async () => {
    writeHarnessPoolValue("antigravity", { accounts: [], defaultMachineId: "node-work" });
    const sessionKey = "agent:agy-unplaced:acp:11111111-2222-3333-4444-000000000001";
    const { runtime, ensureSession } = makeFakeRuntime();
    const manager = makeManager(runtime);
    const initializeSpy = vi.fn();

    const opened = await openHarnessAgentChat(
      {
        cfg: BASE_CFG,
        sessionKey,
        readEntry: () => getSessionEntry(storePathFor("agy-unplaced"), sessionKey),
        byPerson: true,
      },
      {
        initialize: async (initParams) => {
          initializeSpy(initParams as never);
          await manager.initializeSession({
            cfg: initParams.cfg,
            sessionKey: initParams.sessionKey,
            agent: initParams.agent,
            mode: "persistent",
            cwd: initParams.cwd,
            backendId: TEST_BACKEND_ID,
          });
        },
      },
    );

    expect(opened.kind).toBe("refused");
    if (opened.kind === "refused") {
      expect(opened.message).toMatch(/paired computer.*no computer/i);
    }
    expect(initializeSpy).not.toHaveBeenCalled();
    expect(ensureSession).not.toHaveBeenCalled();
    expect(getSessionEntry(storePathFor("agy-unplaced"), sessionKey)).toBeUndefined();
    expect(readStoredSessionTarget({ sessionKey, cfg: BASE_CFG })).toEqual({ status: "absent" });
    expect(readHarnessPoolValue("antigravity")).toEqual({ accounts: [], defaultMachineId: "node-work" });
  });
});

describe("recording sessionTarget once on each kind of harness start", () => {
  it("records gateway target when opening a Mode 1 harness chat on this installation", async () => {
    const sessionKey = "agent:claude-local:acp:11111111-2222-3333-4444-000000000002";
    const { runtime } = makeFakeRuntime();
    const manager = makeManager(runtime);

    const opened = await openHarnessAgentChat(
      {
        cfg: BASE_CFG,
        sessionKey,
        readEntry: () => getSessionEntry(storePathFor("claude-local"), sessionKey),
        byPerson: true,
      },
      {
        initialize: async (initParams) => {
          await manager.initializeSession({
            cfg: initParams.cfg,
            sessionKey: initParams.sessionKey,
            agent: initParams.agent,
            mode: "persistent",
            cwd: initParams.cwd,
            backendId: TEST_BACKEND_ID,
          });
        },
      },
    );

    expect(opened).toMatchObject({ kind: "opened" });
    const stored = readStoredSessionTarget({ sessionKey, cfg: BASE_CFG });
    expect(stored).toMatchObject({
      status: "valid",
      target: {
        version: 1,
        sessionKey,
        agentId: "claude-local",
        kind: "harness",
        harness: "claude",
        place: { kind: "gateway" },
      },
    });
    if (stored.status === "valid" && stored.target.kind === "harness") {
      expect(stored.target.signIn).toBeUndefined();
    }
  });

  it("records what chose the harness with the target, and keeps the first answer", async () => {
    const sessionKey = "agent:claude-local:acp:11111111-2222-3333-4444-0000000000c1";
    const manager = makeManager(makeFakeRuntime().runtime);
    const start = (harnessChosenBy?: { by: "you" } | { by: "auto" }) =>
      manager.initializeSession({
        cfg: BASE_CFG,
        sessionKey,
        agent: "claude",
        mode: "persistent",
        backendId: TEST_BACKEND_ID,
        ...(harnessChosenBy ? { harnessChosenBy } : {}),
      });
    await start({ by: "you" });
    await start({ by: "auto" });
    expect(getSessionEntry(storePathFor("claude-local"), sessionKey)?.harnessChosenBy).toEqual({ by: "you" });
  });

  it("records sidekick target without signIn for a Mode 1 harness on a paired computer", async () => {
    const sessionKey = "agent:codex-remote:acp:11111111-2222-3333-4444-000000000003";
    const { runtime } = makeFakeRuntime();
    const manager = makeManager(runtime);

    await manager.initializeSession({
      cfg: BASE_CFG,
      sessionKey,
      agent: "codex",
      mode: "persistent",
      backendId: TEST_BACKEND_ID,
    });

    const stored = readStoredSessionTarget({ sessionKey, cfg: BASE_CFG });
    expect(stored).toMatchObject({
      status: "valid",
      target: {
        sessionKey,
        agentId: "codex-remote",
        kind: "harness",
        harness: "codex",
        place: { kind: "sidekick", name: "work-box", nodeId: "node-work" },
      },
    });
    if (stored.status === "valid" && stored.target.kind === "harness") {
      expect(stored.target.signIn).toBeUndefined();
    }
  });

  it("records sidekick target with canonical signIn for Mode 2 harness with and without signInHome", async () => {
    const defaultHomeKey = "agent:agy-default-home:acp:11111111-2222-3333-4444-000000000004";
    const namedHomeKey = "agent:agy-named-home:acp:11111111-2222-3333-4444-000000000005";
    const { runtime } = makeFakeRuntime();
    const manager = makeManager(runtime);

    await manager.initializeSession({
      cfg: BASE_CFG,
      sessionKey: defaultHomeKey,
      agent: "antigravity",
      mode: "persistent",
      backendId: TEST_BACKEND_ID,
    });
    await manager.initializeSession({
      cfg: BASE_CFG,
      sessionKey: namedHomeKey,
      agent: "antigravity",
      mode: "persistent",
      backendId: TEST_BACKEND_ID,
    });

    const defaultHomeTarget = readStoredSessionTarget({ sessionKey: defaultHomeKey, cfg: BASE_CFG });
    expect(defaultHomeTarget).toMatchObject({
      status: "valid",
      target: {
        sessionKey: defaultHomeKey,
        agentId: "agy-default-home",
        kind: "harness",
        harness: "antigravity",
        place: { kind: "sidekick", name: "work-box", nodeId: "node-work" },
        signIn: {
          provider: "google-antigravity",
          profileId: machineSignInProfileId("node-work", "google-antigravity"),
        },
      },
    });
    if (defaultHomeTarget.status === "valid" && defaultHomeTarget.target.kind === "harness") {
      expect(defaultHomeTarget.target.signIn?.home).toBeUndefined();
    }

    const namedHomeTarget = readStoredSessionTarget({ sessionKey: namedHomeKey, cfg: BASE_CFG });
    expect(namedHomeTarget).toMatchObject({
      status: "valid",
      target: {
        sessionKey: namedHomeKey,
        agentId: "agy-named-home",
        kind: "harness",
        harness: "antigravity",
        place: { kind: "sidekick", name: "work-box", nodeId: "node-work" },
        signIn: {
          provider: "google-antigravity",
          profileId: machineSignInProfileId("node-work", "google-antigravity", "work-home"),
          home: "work-home",
        },
      },
    });
  });

  it("records the sign-in's identity anchor on a Mode 2 start, so a resume on another account is refused", async () => {
    const key = "agent:agy-default-home:acp:11111111-2222-3333-4444-000000000006";
    await updateAuthProfileStoreWithLock({
      updater: (store) => {
        store.profiles[machineSignInProfileId("node-work", "google-antigravity")] = {
          type: "machine",
          provider: "google-antigravity",
          nodeId: "node-work",
          status: "signed-in",
          statusAt: 1,
          email: "coder@example.test", // pii-ok
          metadata: { seenEmail: "coder@example.test" }, // pii-ok
        };
        return true;
      },
    });
    clearRuntimeAuthProfileStoreSnapshots();
    const { runtime } = makeFakeRuntime();
    await makeManager(runtime).initializeSession({
      cfg: BASE_CFG,
      sessionKey: key,
      agent: "antigravity",
      mode: "persistent",
      backendId: TEST_BACKEND_ID,
    });
    const target = readStoredSessionTarget({ sessionKey: key, cfg: BASE_CFG });
    expect(target).toMatchObject({
      status: "valid",
      target: { signIn: { expectedEmail: "coder@example.test" } }, // pii-ok
    });
  });

  it("records target on a pre-created spawn row (teammate / acp-spawn start shape)", async () => {
    const sessionKey = "agent:claude-local:acp:11111111-2222-3333-4444-000000000006";
    const storePath = storePathFor("claude-local");
    await SessionStore.mutate(storePath, sessionKey, () => ({
      sessionId: "spawn-session-id-1",
      updatedAt: 1000,
      spawnedBy: "agent:main:main",
    }));

    const { runtime } = makeFakeRuntime();
    const manager = makeManager(runtime);
    await manager.initializeSession({
      cfg: BASE_CFG,
      sessionKey,
      agent: "claude",
      mode: "persistent",
      backendId: TEST_BACKEND_ID,
    });

    const row = getSessionEntry(storePath, sessionKey);
    expect(row?.sessionId).toBe("spawn-session-id-1");
    expect(readStoredSessionTarget({ sessionKey, cfg: BASE_CFG })).toMatchObject({
      status: "valid",
      target: {
        sessionKey,
        agentId: "claude-local",
        kind: "harness",
        harness: "claude",
        place: { kind: "gateway" },
      },
    });
  });

  it("records nothing for a non-harness ACP agent and starts cleanly", async () => {
    const { runtime } = makeFakeRuntime();
    registerAcpRuntimeBackend({ id: TEST_BACKEND_ID, runtime });

    const ensured = await ensureConfiguredAcpBindingSession({
      cfg: BASE_CFG,
      spec: {
        channel: "telegram",
        accountId: "default",
        conversationId: "conv-custom",
        agentId: "custom-acp",
        acpAgentId: "custom-acp",
        mode: "persistent",
        backend: TEST_BACKEND_ID,
      },
    });

    expect(ensured.ok).toBe(true);
    const stored = readStoredSessionTarget({ sessionKey: ensured.sessionKey, cfg: BASE_CFG });
    expect(stored).toEqual({ status: "absent" });
    const row = getSessionEntry(storePathFor("custom-acp"), ensured.sessionKey);
    expect(row?.acp?.agent).toBe("custom-acp");
  });

  it("fails the start and leaves no row and no target when a defined harness target cannot be written", async () => {
    const sessionKey = "agent:claude-local:acp:11111111-2222-3333-4444-000000000007";
    const { runtime, close } = makeFakeRuntime({
      // Deliberately return a mismatched handle (wrong agent) so writeSessionTarget's validation rejects it.
      ensureSession: vi.fn(async (input) => ({
        sessionKey: input.sessionKey,
        backend: TEST_BACKEND_ID,
        runtimeSessionName: encodeHarnessHandle({
          name: input.sessionKey,
          agent: "codex",
          cwd: "/tmp/work",
          mode: "persistent",
          backendSessionId: "backend-mismatch",
        }),
      })),
    });
    const manager = makeManager(runtime);

    await expect(
      manager.initializeSession({
        cfg: BASE_CFG,
        sessionKey,
        agent: "claude",
        mode: "persistent",
        backendId: TEST_BACKEND_ID,
      }),
    ).rejects.toThrow(/target|handle/i);

    expect(close).toHaveBeenCalledTimes(1);
    expect(getSessionEntry(storePathFor("claude-local"), sessionKey)).toBeUndefined();
    expect(readStoredSessionTarget({ sessionKey, cfg: BASE_CFG })).toEqual({ status: "absent" });
  });
});

describe("write-once guarantees, legacy preservation, and failed start cleanup", () => {
  it("never writes a second target on resume, second send, hand-over, reset-in-place, or simultaneous first sends", async () => {
    const sessionKey = "agent:agy-named-home:acp:11111111-2222-3333-4444-000000000008";
    const { runtime } = makeFakeRuntime();
    registerAcpRuntimeBackend({ id: TEST_BACKEND_ID, runtime });
    const manager = makeManager(runtime);
    const storePath = storePathFor("agy-named-home");

    // Two simultaneous first sends via openHarnessAgentChat.
    const openOnce = () =>
      openHarnessAgentChat(
        {
          cfg: BASE_CFG,
          sessionKey,
          readEntry: () => getSessionEntry(storePath, sessionKey),
          byPerson: true,
        },
        {
          initialize: async (initParams) => {
            await manager.initializeSession({
              cfg: initParams.cfg,
              sessionKey: initParams.sessionKey,
              agent: initParams.agent,
              mode: "persistent",
              cwd: initParams.cwd,
              backendId: TEST_BACKEND_ID,
            });
          },
        },
      );
    const [firstOpen, concurrentOpen] = await Promise.all([openOnce(), openOnce()]);
    expect(firstOpen).toMatchObject({ kind: "opened" });
    expect(concurrentOpen).toMatchObject({ kind: "opened" });

    const initialRead = readStoredSessionTarget({ sessionKey, cfg: BASE_CFG });
    expect(initialRead.status).toBe("valid");
    const firstRecordedAt = initialRead.status === "valid" ? initialRead.target.recordedAt : -1;

    // Second send sees existing entry.acp and returns ready without rewriting.
    const secondSend = await openOnce();
    expect(secondSend).toEqual({ kind: "ready" });

    // Hand-over reads write nothing.
    await readHarnessSessionStart({ cfg: BASE_CFG, sessionKey, cwd: undefined });
    await buildHarnessHandOver({ agentId: "agy-named-home", sessionKey });
    await harnessAgentFirstPromptBrief({ sessionKey });

    // Resume on a fresh manager (cold runtime cache) writes nothing.
    const resumedManager = makeManager(runtime);
    await resumedManager.runTurn({
      cfg: BASE_CFG,
      sessionKey,
      text: "follow-up turn",
      mode: "prompt",
      requestId: "req-resume-1",
    });

    // Real resetAcpSessionInPlace keeps the original target intact without rewriting.
    const resetResult = await resetAcpSessionInPlace({ cfg: BASE_CFG, sessionKey, reason: "reset" });
    expect(resetResult).toEqual({ ok: true });

    const afterAll = readStoredSessionTarget({ sessionKey, cfg: BASE_CFG });
    expect(afterAll.status).toBe("valid");
    if (afterAll.status === "valid") {
      expect(afterAll.target.recordedAt).toBe(firstRecordedAt);
    }
  });

  it("leaves a failed start after row creation with neither row nor target", async () => {
    const sessionKey = "agent:claude-local:acp:11111111-2222-3333-4444-000000000009";
    const storePath = storePathFor("claude-local");

    // Pre-existing row (like acp-spawn's sessions.patch) that fails during ensureSession.
    await SessionStore.mutate(storePath, sessionKey, () => ({
      sessionId: "precreated-fail-1",
      updatedAt: 1000,
    }));
    const { runtime } = makeFakeRuntime({
      ensureSession: vi.fn(async () => {
        throw new Error("backend launch failed");
      }),
    });
    const manager = makeManager(runtime);

    await expect(
      manager.initializeSession({
        cfg: BASE_CFG,
        sessionKey,
        agent: "claude",
        mode: "persistent",
        backendId: TEST_BACKEND_ID,
      }),
    ).rejects.toThrow(/backend launch failed/);

    expect(getSessionEntry(storePath, sessionKey)?.acp).toBeUndefined();
    expect(readStoredSessionTarget({ sessionKey, cfg: BASE_CFG })).toEqual({ status: "absent" });

    // Brand-new row (open-chat path) that fails during target write removes the row completely.
    const freshKey = "agent:claude-local:acp:11111111-2222-3333-4444-000000000010";
    const { runtime: badHandleRuntime } = makeFakeRuntime({
      ensureSession: vi.fn(async (input) => ({
        sessionKey: input.sessionKey,
        backend: TEST_BACKEND_ID,
        runtimeSessionName: encodeHarnessHandle({
          name: input.sessionKey,
          agent: "codex",
          cwd: "/tmp/work",
          mode: "persistent",
          backendSessionId: "mismatch-2",
        }),
      })),
    });
    const badManager = makeManager(badHandleRuntime);
    await expect(
      badManager.initializeSession({
        cfg: BASE_CFG,
        sessionKey: freshKey,
        agent: "claude",
        mode: "persistent",
        backendId: TEST_BACKEND_ID,
      }),
    ).rejects.toThrow();

    expect(getSessionEntry(storePath, freshKey)).toBeUndefined();
    expect(readStoredSessionTarget({ sessionKey: freshKey, cfg: BASE_CFG })).toEqual({ status: "absent" });
  });

  it("keeps an old legacy session with no stored target unchanged across send, hand-over, resume, and reset-in-place", async () => {
    const legacyKey = "agent:agy-named-home:acp:11111111-2222-3333-4444-000000000011";
    const storePath = storePathFor("agy-named-home");
    await upsertAcpSessionMeta({
      cfg: BASE_CFG,
      sessionKey: legacyKey,
      mutate: () => ({
        backend: TEST_BACKEND_ID,
        agent: "antigravity",
        runtimeSessionName: encodeHarnessHandle({
          name: legacyKey,
          agent: "antigravity",
          cwd: "",
          mode: "persistent",
          backendSessionId: "legacy-backend-1",
          computer: { name: "work-box", nodeId: "node-work", reach: "folder", home: "work-home" },
        }),
        mode: "persistent",
        state: "idle",
        lastActivityAt: 1000,
      }),
    });
    expect(readStoredSessionTarget({ sessionKey: legacyKey, cfg: BASE_CFG })).toEqual({ status: "absent" });

    const { runtime } = makeFakeRuntime();
    registerAcpRuntimeBackend({ id: TEST_BACKEND_ID, runtime });

    const openResult = await openHarnessAgentChat({
      cfg: BASE_CFG,
      sessionKey: legacyKey,
      readEntry: () => getSessionEntry(storePath, legacyKey),
      byPerson: true,
    });
    expect(openResult).toEqual({ kind: "ready" });

    await readHarnessSessionStart({ cfg: BASE_CFG, sessionKey: legacyKey, cwd: undefined });
    const manager = makeManager(runtime);
    await manager.runTurn({
      cfg: BASE_CFG,
      sessionKey: legacyKey,
      text: "legacy resume turn",
      mode: "prompt",
      requestId: "req-legacy-1",
    });
    const resetResult = await resetAcpSessionInPlace({ cfg: BASE_CFG, sessionKey: legacyKey, reason: "reset" });
    expect(resetResult).toEqual({ ok: true });

    expect(readStoredSessionTarget({ sessionKey: legacyKey, cfg: BASE_CFG })).toEqual({ status: "absent" });
  });

  it("commits acp and sessionTarget in one single row update so no reader ever observes acp without sessionTarget", async () => {
    const sessionKey = "agent:claude-local:acp:11111111-2222-3333-4444-000000000013";
    const { runtime } = makeFakeRuntime();
    const manager = makeManager(runtime);

    const mutateSpy = vi.spyOn(SessionStore, "mutate");
    const updateSpy = vi.spyOn(SessionStore, "update");
    try {
      await manager.initializeSession({
        cfg: BASE_CFG,
        sessionKey,
        agent: "claude",
        mode: "persistent",
        backendId: TEST_BACKEND_ID,
      });

      expect(mutateSpy).toHaveBeenCalledTimes(1);
      expect(updateSpy).not.toHaveBeenCalled();
      const committed = await mutateSpy.mock.results[0]?.value;
      expect(committed?.acp?.agent).toBe("claude");
      expect(committed?.sessionTarget).toMatchObject({
        kind: "harness",
        harness: "claude",
        place: { kind: "gateway" },
      });
    } finally {
      mutateSpy.mockRestore();
      updateSpy.mockRestore();
    }
  });

  it("leaves a pre-existing row untouched (including concurrent fields) with a single rejected update when target validation fails", async () => {
    const sessionKey = "agent:claude-local:acp:11111111-2222-3333-4444-000000000014";
    const storePath = storePathFor("claude-local");
    await SessionStore.mutate(storePath, sessionKey, () => ({
      sessionId: "precreated-atomic-1",
      updatedAt: 1000,
      spawnedBy: "agent:main:main",
      poolId: "pool-a",
      poolAssignedBy: "inherited",
    }));

    const { runtime } = makeFakeRuntime({
      ensureSession: vi.fn(async (input) => ({
        sessionKey: input.sessionKey,
        backend: TEST_BACKEND_ID,
        runtimeSessionName: encodeHarnessHandle({
          name: input.sessionKey,
          agent: "codex",
          cwd: "/tmp/work",
          mode: "persistent",
          backendSessionId: "mismatch-atomic",
        }),
      })),
    });
    const manager = makeManager(runtime);

    const origUpdate = SessionStore.update.bind(SessionStore);
    const mutateSpy = vi.spyOn(SessionStore, "mutate");
    const updateSpy = vi.spyOn(SessionStore, "update");
    // Simulate another writer landing a field if a second update ever ran (reproduces snapshot-rollback clobber).
    updateSpy.mockImplementation(async (sp, key, updater) => {
      await origUpdate(sp, key, async () => ({ label: "concurrent-writer-label" }));
      return await origUpdate(sp, key, updater);
    });
    try {
      await expect(
        manager.initializeSession({
          cfg: BASE_CFG,
          sessionKey,
          agent: "claude",
          mode: "persistent",
          backendId: TEST_BACKEND_ID,
        }),
      ).rejects.toThrow(/target|handle/i);

      // Single locked attempt only: no second update and no rollback overwrite.
      expect(mutateSpy).toHaveBeenCalledTimes(1);
      expect(updateSpy).not.toHaveBeenCalled();
    } finally {
      mutateSpy.mockRestore();
      updateSpy.mockRestore();
    }

    const row = getSessionEntry(storePath, sessionKey);
    expect(row).toMatchObject({
      sessionId: "precreated-atomic-1",
      spawnedBy: "agent:main:main",
      poolId: "pool-a",
      poolAssignedBy: "inherited",
    });
    expect(row?.acp).toBeUndefined();
    expect(row?.sessionTarget).toBeUndefined();
  });

  it("records a new target from the agent's current settings when an old targetless session whose acp was cleared starts fresh again", async () => {
    const reopenedKey = "agent:agy-named-home:acp:11111111-2222-3333-4444-000000000015";
    const storePath = storePathFor("agy-named-home");
    // Seed an old targetless session that ran on work-box / work-home.
    await upsertAcpSessionMeta({
      cfg: BASE_CFG,
      sessionKey: reopenedKey,
      mutate: () => ({
        backend: TEST_BACKEND_ID,
        agent: "antigravity",
        runtimeSessionName: encodeHarnessHandle({
          name: reopenedKey,
          agent: "antigravity",
          cwd: "",
          mode: "persistent",
          backendSessionId: "old-before-close",
          computer: { name: "work-box", nodeId: "node-work", reach: "folder", home: "work-home" },
        }),
        mode: "persistent",
        state: "idle",
        lastActivityAt: 1000,
      }),
    });
    expect(readStoredSessionTarget({ sessionKey: reopenedKey, cfg: BASE_CFG })).toEqual({ status: "absent" });

    // Close the session with clearMeta: true (as /acp close does), leaving the row with no acp and no target.
    const { runtime } = makeFakeRuntime();
    const manager = makeManager(runtime);
    const closed = await manager.closeSession({
      cfg: BASE_CFG,
      sessionKey: reopenedKey,
      reason: "manual-close",
      clearMeta: true,
      allowBackendUnavailable: true,
    });
    expect(closed.metaCleared).toBe(true);
    expect(getSessionEntry(storePath, reopenedKey)?.acp).toBeUndefined();
    expect(readStoredSessionTarget({ sessionKey: reopenedKey, cfg: BASE_CFG })).toEqual({ status: "absent" });

    // Change the agent's settings before the chat starts fresh again.
    await setAgentHarness({
      ...defaultAgentHarnessRow("agy-named-home", "antigravity"),
      machine: "other-box",
      signInHome: "second-home",
    });

    const reopened = await openHarnessAgentChat(
      {
        cfg: BASE_CFG,
        sessionKey: reopenedKey,
        readEntry: () => getSessionEntry(storePath, reopenedKey),
        byPerson: true,
      },
      {
        initialize: async (initParams) => {
          await manager.initializeSession({
            cfg: initParams.cfg,
            sessionKey: initParams.sessionKey,
            agent: initParams.agent,
            mode: "persistent",
            cwd: initParams.cwd,
            backendId: TEST_BACKEND_ID,
          });
        },
      },
    );
    expect(reopened).toMatchObject({ kind: "opened" });
    expect(readStoredSessionTarget({ sessionKey: reopenedKey, cfg: BASE_CFG })).toMatchObject({
      status: "valid",
      target: {
        sessionKey: reopenedKey,
        agentId: "agy-named-home",
        kind: "harness",
        harness: "antigravity",
        place: { kind: "sidekick", name: "other-box", nodeId: "node-other" },
        signIn: {
          provider: "google-antigravity",
          profileId: machineSignInProfileId("node-other", "google-antigravity", "second-home"),
          home: "second-home",
        },
      },
    });
  });
});

describe("drift refusal after recording target at start", () => {
  it("refuses to continue a started session with a clear message when the agent moves to another computer or sign-in home", async () => {
    const sessionKey = "agent:agy-named-home:acp:11111111-2222-3333-4444-000000000012";
    const storePath = storePathFor("agy-named-home");
    const { runtime } = makeFakeRuntime();
    const manager = makeManager(runtime);

    const opened = await openHarnessAgentChat(
      {
        cfg: BASE_CFG,
        sessionKey,
        readEntry: () => getSessionEntry(storePath, sessionKey),
        byPerson: true,
      },
      {
        initialize: async (initParams) => {
          await manager.initializeSession({
            cfg: initParams.cfg,
            sessionKey: initParams.sessionKey,
            agent: initParams.agent,
            mode: "persistent",
            cwd: initParams.cwd,
            backendId: TEST_BACKEND_ID,
          });
        },
      },
    );
    expect(opened).toMatchObject({ kind: "opened" });

    // Move the agent to another sign-in home on the same computer.
    await setAgentHarness({
      ...defaultAgentHarnessRow("agy-named-home", "antigravity"),
      machine: "work-box",
      signInHome: "second-home",
    });

    const homeDrift = await openHarnessAgentChat({
      cfg: BASE_CFG,
      sessionKey,
      readEntry: () => getSessionEntry(storePath, sessionKey),
      byPerson: true,
    });
    expect(homeDrift).toEqual({
      kind: "refused",
      message:
        'This chat is bound to a different sign-in home than agent "agy-named-home" currently uses. Open a new chat instead.',
    });

    // Move the agent to another computer.
    await setAgentHarness({
      ...defaultAgentHarnessRow("agy-named-home", "antigravity"),
      machine: "other-box",
      signInHome: "work-home",
    });

    const computerDrift = await openHarnessAgentChat({
      cfg: BASE_CFG,
      sessionKey,
      readEntry: () => getSessionEntry(storePath, sessionKey),
      byPerson: true,
    });
    expect(computerDrift).toEqual({
      kind: "refused",
      message:
        'This chat is bound to paired computer "work-box" and cannot run on another machine or this installation. Open a new chat instead.',
    });

    // The stored target itself stayed intact on its original binding.
    expect(readStoredSessionTarget({ sessionKey, cfg: BASE_CFG })).toMatchObject({
      status: "valid",
      target: {
        place: { kind: "sidekick", name: "work-box", nodeId: "node-work" },
        signIn: { home: "work-home" },
      },
    });
  });
});

describe("caller-supplied sessionTarget is refused or ignored across gateway methods", () => {
  const forgedTarget = {
    version: 1,
    sessionKey: "agent:claude-local:acp:11111111-2222-3333-4444-000000000099",
    agentId: "claude-local",
    kind: "harness",
    harness: "claude",
    place: { kind: "gateway" },
    recordedAt: 1_700_000_000_000,
  };

  it("rejects caller-supplied sessionTarget in gateway RPC schemas", () => {
    expect(
      validateSessionsPatchParams({
        key: "agent:claude-local:acp:11111111-2222-3333-4444-000000000099",
        sessionTarget: forgedTarget,
      }),
    ).toBe(false);
    expect(
      validateSessionsCreateParams({
        agentId: "claude-local",
        sessionTarget: forgedTarget,
      }),
    ).toBe(false);
    expect(
      validateAgentParams({
        message: "hello",
        idempotencyKey: "idem-1",
        sessionKey: "agent:claude-local:acp:11111111-2222-3333-4444-000000000099",
        sessionTarget: forgedTarget,
      }),
    ).toBe(false);
    expect(
      validateAgentParams({
        message: "hello",
        idempotencyKey: "idem-2",
        sessionKey: "agent:claude-local:acp:11111111-2222-3333-4444-000000000099",
        sessionOverrides: { sessionTarget: forgedTarget },
      }),
    ).toBe(false);
    expect(
      validateChatSendParams({
        sessionKey: "agent:claude-local:acp:11111111-2222-3333-4444-000000000099",
        message: "hello",
        idempotencyKey: "idem-3",
        sessionTarget: forgedTarget,
      }),
    ).toBe(false);
  });

  it("ignores any caller-supplied sessionTarget if passed directly into applySessionsPatchToStore", async () => {
    const key = "agent:main:chat:caller-patch-test";
    const store: Record<string, SessionEntry> = {
      [key]: { sessionId: "s-patch-1", updatedAt: 10 },
    };
    const res = await applySessionsPatchToStore({
      cfg: BASE_CFG,
      store,
      storeKey: key,
      patch: {
        key,
        label: "patched",
        sessionTarget: forgedTarget,
      } as never,
    });
    expect(res.ok).toBe(true);
    expect(store[key]?.sessionTarget).toBeUndefined();
    expect(readSessionTarget({ sessionKey: key, entry: store[key] })).toEqual({ status: "absent" });
  });

  it("redacts raw node and profile ids when resolveSessionTargetForRowUpdate encounters a damaged stored target", () => {
    const key = "agent:agy-one:acp:damaged-start-target";
    const rawNodeId = "node-secret-77";
    const rawOtherNodeId = "node-other-66";
    const rawProfileId = `sidekick:${rawOtherNodeId}:google-antigravity`;
    const candidate = buildHarnessSessionTargetForStart({
      sessionKey: key,
      harness: "antigravity",
      computer: { name: "work-box", nodeId: rawNodeId },
      recordedAt: 500,
    });
    expect(candidate.kind).toBe("ok");
    if (candidate.kind !== "ok") {
      return;
    }
    const damagedRow: SessionEntry = {
      sessionId: "s-damaged-start",
      updatedAt: 400,
      sessionTarget: {
        version: 1,
        kind: "harness",
        sessionKey: key,
        agentId: "agy-one",
        harness: "antigravity",
        place: { kind: "sidekick", name: "work-box", nodeId: rawNodeId },
        signIn: { provider: "google-antigravity", profileId: rawProfileId },
        recordedAt: 400,
      } as never,
    };
    const res = resolveSessionTargetForRowUpdate({
      sessionKey: key,
      candidateTarget: candidate.target,
      currentEntry: damagedRow,
      nextEntry: damagedRow,
    });
    expect(res).toEqual({
      ok: false,
      code: "existing_target_invalid",
      error: "This chat's recorded run place can't be read; open a new chat.",
    });
    if (!res.ok) {
      expect(res.error).not.toContain(rawNodeId);
      expect(res.error).not.toContain(rawOtherNodeId);
    }
  });
});

// Keep imports used for direct assertions.
void createSessionTarget;
void writeSessionTarget;
void resolveHarnessAgentTarget;
