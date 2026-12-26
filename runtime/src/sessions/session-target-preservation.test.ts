import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AcpSessionManager } from "../acp/control-plane/manager.core.js";
import { readHarnessAgentRouting, readHarnessSessionStart } from "../acp/control-plane/manager.hand-over.js";
import { DEFAULT_DEPS, type AcpSessionManagerDeps } from "../acp/control-plane/manager.types.js";
import { encodeHarnessHandle } from "../acp/harness-client/handle.js";
import { AcpRuntimeError } from "../acp/runtime/errors.js";
import { upsertAcpSessionMeta } from "../acp/runtime/session-meta.js";
import type { AcpRuntime, AcpRuntimeCapabilities, AcpRuntimeHandle } from "../acp/runtime/types.js";
import { openHarnessAgentChat } from "../agents/agent-harness/open-chat.js";
import { defaultAgentHarnessRow, setAgentHarness } from "../agents/agent-harness/store.js";
import { harnessSessionKeyAuthority, isAuthorizedAcpSession } from "../agents/harness-permissions/index.js";
import { isAuthorizedSessionAgent } from "../agents/session-agent-authority.js";
import { incrementCompactionCount } from "../auto-reply/reply/session-updates.js";
import type { PlayerOneConfig } from "../config/config.js";
import {
  clearSessionStoreCacheForTest,
  getSessionEntry,
  recordSessionMetaFromInbound,
  resetSessionConversationAccounting,
  resolveAndPersistSessionFile,
  type SessionEntry,
  SessionStore,
  updateLastRoute,
  updateSessionStore,
  updateSessionStoreKeys,
  upsertSessionStoreEntry,
} from "../config/sessions.js";
import { closeSessionsDb, dbUpsertEntry, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import { changeMachine } from "../machines/store.js";
import {
  readHarnessSessionMcpAccess,
  resetHarnessSessionCredentialsForTests,
} from "../mcp-server/harness-session/credential.js";
import { closePlayerOneDb } from "../player-one-db/database.js";
import {
  liveHarnessKeyFiles,
  rememberHarnessKeyFile,
  resetHarnessKeyFilesForTests,
} from "../vault/harness-key-file-registry.js";
import { upgradeLegacySessionVersion } from "./legacy-session-version.js";
import { settleOffPathEntryWrites } from "./off-path-entry-writes.js";
import { writeSessionTarget } from "./session-target-store.js";
import { createSessionTarget, readSessionTarget } from "./session-target.js";

const NATIVE_KEY = "agent:main:chat:native-1";
const SEEDED_CLAUDE_KEY = "agent:claude:acp:11111111-2222-3333-4444-555555555555";
const SEEDED_CODEX_KEY = "agent:codex:acp:11111111-2222-3333-4444-666666666666";
const ROBIN_ACP_KEY = "agent:robin:acp:11111111-2222-3333-4444-777777777777";
const AGY_ACP_KEY = "agent:agy-two:acp:11111111-2222-3333-4444-888888888888";

const BASE_CFG = {
  agents: {
    list: [{ id: "main", default: true }, { id: "claude" }, { id: "codex" }, { id: "robin" }, { id: "agy-two" }],
  },
} as PlayerOneConfig;

function mustTarget(input: Parameters<typeof createSessionTarget>[0]) {
  const result = createSessionTarget(input);
  if (!result.ok) {
    throw new Error(`Expected valid session target: ${result.code} (${result.error})`);
  }
  return result.target;
}

function makeAcpMeta(params: {
  sessionKey: string;
  harness: string;
  handlePrefix?: "arc:v1:" | "acpx:v1:";
  computer?: { name: string; nodeId: string; reach: "folder" | "computer"; home?: string };
}) {
  const raw = encodeHarnessHandle({
    name: params.sessionKey,
    agent: params.harness,
    cwd: params.computer ? "" : "/tmp/work",
    mode: "persistent",
    backendSessionId: "backend-1",
    ...(params.computer ? { computer: params.computer } : {}),
  });
  const runtimeSessionName = params.handlePrefix === "acpx:v1:" ? raw.replace(/^arc:v1:/, "acpx:v1:") : raw;
  return {
    backend: params.handlePrefix === "acpx:v1:" ? "acpx" : "arc",
    agent: params.harness,
    runtimeSessionName,
    mode: "persistent" as const,
    state: "idle" as const,
    lastActivityAt: 1_700_000_000_000,
  };
}

let tmpRoot = "";
let previousStateDir: string | undefined;
let storePath = "";

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "session-target-preserve-"));
  const stateDir = path.join(tmpRoot, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  setSessionsDbPathForTests(path.join(stateDir, "sessions.db"));
  closePlayerOneDb();
  clearSessionStoreCacheForTest();
  const sessionsDir = path.join(stateDir, "agents", "main", "sessions");
  fs.mkdirSync(sessionsDir, { recursive: true });
  storePath = path.join(sessionsDir, "sessions.json");
});

afterEach(async () => {
  await settleOffPathEntryWrites();
  resetHarnessSessionCredentialsForTests();
  resetHarnessKeyFilesForTests();
  closePlayerOneDb();
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  clearSessionStoreCacheForTest();
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe("multi-key store preservation for sessionTarget", () => {
  it("preserves bound sessionTarget against drops, overwrites, and mixed-case key pruning", async () => {
    const target = mustTarget({ sessionKey: NATIVE_KEY, kind: "native", recordedAt: 100 });
    await upsertSessionStoreEntry({
      storePath,
      sessionKey: NATIVE_KEY,
      entry: { sessionId: "s-1", updatedAt: 10, sessionTarget: target },
    });

    // Drop attempt in updateSessionStoreKeys must keep live sessionTarget.
    await updateSessionStoreKeys({
      storePath,
      caller: "test:drop",
      sessionKeys: [NATIVE_KEY],
      mutate: (store) => {
        const { sessionTarget: _dropped, ...withoutTarget } = store[NATIVE_KEY];
        store[NATIVE_KEY] = { ...withoutTarget, updatedAt: 20 };
      },
    });
    expect(getSessionEntry(storePath, NATIVE_KEY)).toMatchObject({ updatedAt: 20, sessionTarget: target });

    // Overwrite attempt in updateSessionStore (whole-map path) must keep live sessionTarget.
    const different = mustTarget({ sessionKey: NATIVE_KEY, kind: "native", recordedAt: 999 });
    await updateSessionStore(storePath, "test:overwrite", (store) => {
      store[NATIVE_KEY] = { ...store[NATIVE_KEY], updatedAt: 30, sessionTarget: different };
    });
    expect(getSessionEntry(storePath, NATIVE_KEY)?.sessionTarget).toEqual(target);

    // Mixed-case legacy key migration keeps sessionTarget on the canonical key.
    const mixedKey = "Agent:Main:Chat:Mixed-Case";
    const canonicalMixed = mixedKey.toLowerCase();
    const mixedTarget = mustTarget({ sessionKey: canonicalMixed, kind: "native", recordedAt: 200 });
    dbUpsertEntry(storePath, mixedKey, { sessionId: "s-mixed", updatedAt: 10, sessionTarget: mixedTarget });
    await updateSessionStoreKeys({
      storePath,
      caller: "test:migrate-case",
      sessionKeys: [mixedKey, canonicalMixed],
      mutate: (store) => {
        const existing = store[mixedKey];
        delete store[mixedKey];
        store[canonicalMixed] = { sessionId: existing.sessionId, updatedAt: 40 };
      },
    });
    expect(getSessionEntry(storePath, canonicalMixed)?.sessionTarget).toEqual(mixedTarget);
  });

  it("blocks stale absent-live resurrection on existing rows while allowing brand-new rows and deletes", async () => {
    const staleTarget = mustTarget({ sessionKey: NATIVE_KEY, kind: "native", recordedAt: 100 });
    await upsertSessionStoreEntry({
      storePath,
      sessionKey: NATIVE_KEY,
      entry: { sessionId: "legacy-1", updatedAt: 10 },
    });

    // Existing row has absent sessionTarget -> stale mutator must not resurrect one onto it.
    await updateSessionStoreKeys({
      storePath,
      caller: "test:stale-resurrect",
      sessionKeys: [NATIVE_KEY],
      mutate: (store) => {
        store[NATIVE_KEY] = { ...store[NATIVE_KEY], updatedAt: 20, sessionTarget: staleTarget };
      },
    });
    expect(getSessionEntry(storePath, NATIVE_KEY)).toMatchObject({ sessionId: "legacy-1", updatedAt: 20 });
    expect(getSessionEntry(storePath, NATIVE_KEY)?.sessionTarget).toBeUndefined();

    // Same in whole-map updateSessionStore.
    await updateSessionStore(storePath, "test:stale-resurrect-whole", (store) => {
      store[NATIVE_KEY] = { ...store[NATIVE_KEY], updatedAt: 25, sessionTarget: staleTarget };
    });
    expect(getSessionEntry(storePath, NATIVE_KEY)?.sessionTarget).toBeUndefined();

    // Brand-new row created in updateSessionStoreKeys keeps its initial fields; deletion stays deleted.
    const freshKey = "agent:main:chat:fresh-new";
    const freshTarget = mustTarget({ sessionKey: freshKey, kind: "native", recordedAt: 300 });
    await updateSessionStoreKeys({
      storePath,
      caller: "test:create-and-delete",
      sessionKeys: [NATIVE_KEY, freshKey],
      mutate: (store) => {
        delete store[NATIVE_KEY];
        store[freshKey] = { sessionId: "s-fresh", updatedAt: 30, sessionTarget: freshTarget };
      },
    });
    expect(getSessionEntry(storePath, NATIVE_KEY)).toBeUndefined();
    expect(getSessionEntry(storePath, freshKey)?.sessionTarget).toEqual(freshTarget);
  });
});

describe("ordinary lifecycle writes and generation protection for bound sessions", () => {
  it("preserves sessionTarget across inbound meta, last route, legacy version upgrade, compaction rotation, transcript bind, and ACP meta updates", async () => {
    const target = mustTarget({ sessionKey: NATIVE_KEY, kind: "native", recordedAt: 100 });
    await upsertSessionStoreEntry({
      storePath,
      sessionKey: NATIVE_KEY,
      entry: { sessionId: "gen-1", updatedAt: 10 },
    });
    const written = await writeSessionTarget({
      sessionKey: NATIVE_KEY,
      expectedSessionId: "gen-1",
      target,
      storePath,
    });
    expect(written).toEqual({ ok: true, target, created: true });

    // Legacy version upgrade off-path write preserves sessionTarget.
    const liveBeforeUpgrade = SessionStore.get(storePath, NATIVE_KEY)!;
    expect(upgradeLegacySessionVersion({ entry: liveBeforeUpgrade, storePath, sessionKey: NATIVE_KEY })).toBe(true);
    await settleOffPathEntryWrites();
    expect(SessionStore.get(storePath, NATIVE_KEY)?.sessionTarget).toEqual(target);
    expect(SessionStore.get(storePath, NATIVE_KEY)?.playerOneSessionVersion).toBe(1);

    // Inbound metadata and last route updates preserve sessionTarget.
    await recordSessionMetaFromInbound({
      storePath,
      sessionKey: NATIVE_KEY,
      ctx: { Surface: "webchat", ChatType: "direct", From: "operator" } as never,
    });
    await updateLastRoute({
      storePath,
      sessionKey: NATIVE_KEY,
      channel: "webchat",
      to: "operator",
    });
    expect(SessionStore.get(storePath, NATIVE_KEY)?.sessionTarget).toEqual(target);

    // Transcript binding preserves sessionTarget.
    const sessionStoreMap: Record<string, SessionEntry> = {
      [NATIVE_KEY]: SessionStore.get(storePath, NATIVE_KEY)!,
    };
    await resolveAndPersistSessionFile({
      sessionId: "gen-1",
      sessionKey: NATIVE_KEY,
      sessionStore: sessionStoreMap,
      storePath,
      sessionEntry: sessionStoreMap[NATIVE_KEY],
      agentId: "main",
      sessionsDir: path.dirname(storePath),
      expectedSessionId: "gen-1",
    });
    expect(SessionStore.get(storePath, NATIVE_KEY)?.sessionTarget).toEqual(target);

    // Compaction count increment rotating sessionId preserves sessionTarget, while blocking stale gen-1 writers.
    await incrementCompactionCount({
      sessionEntry: SessionStore.get(storePath, NATIVE_KEY)!,
      sessionStore: sessionStoreMap,
      sessionKey: NATIVE_KEY,
      storePath,
      newSessionId: "gen-2",
      tokensAfter: 1200,
    });
    expect(SessionStore.get(storePath, NATIVE_KEY)?.sessionId).toBe("gen-2");
    expect(SessionStore.get(storePath, NATIVE_KEY)?.sessionTarget).toEqual(target);

    const staleWrite = await writeSessionTarget({
      sessionKey: NATIVE_KEY,
      expectedSessionId: "gen-1",
      target: mustTarget({ sessionKey: NATIVE_KEY, kind: "native", recordedAt: 500 }),
      storePath,
    });
    expect(staleWrite).toMatchObject({ ok: false, code: "session_id_mismatch" });

    // In-place conversation accounting reset (recovery/rollover) preserves sessionTarget rather than dropping it globally.
    const accounted = resetSessionConversationAccounting(SessionStore.get(storePath, NATIVE_KEY)!);
    expect(accounted.sessionTarget).toEqual(target);
  });

  it("preserves harness sessionTarget across ACP metadata reopen/restart updates", async () => {
    const claudeStorePath = path.join(
      process.env.PLAYER_ONE_STATE_DIR!,
      "agents",
      "claude",
      "sessions",
      "sessions.json",
    );
    fs.mkdirSync(path.dirname(claudeStorePath), { recursive: true });
    const acpMeta = makeAcpMeta({ sessionKey: SEEDED_CLAUDE_KEY, harness: "claude", handlePrefix: "acpx:v1:" });
    const target = mustTarget({
      sessionKey: SEEDED_CLAUDE_KEY,
      kind: "harness",
      harness: "claude",
      place: { kind: "gateway" },
      recordedAt: 100,
    });
    await upsertSessionStoreEntry({
      storePath: claudeStorePath,
      sessionKey: SEEDED_CLAUDE_KEY,
      entry: { sessionId: "acp-gen-1", updatedAt: 10, acp: acpMeta, sessionTarget: target },
    });

    await upsertAcpSessionMeta({
      cfg: BASE_CFG,
      sessionKey: SEEDED_CLAUDE_KEY,
      mutate: (current) => (current ? { ...current, state: "running", lastActivityAt: 200 } : undefined),
    });

    const after = SessionStore.get(claudeStorePath, SEEDED_CLAUDE_KEY);
    expect(after?.acp?.state).toBe("running");
    expect(after?.sessionTarget).toEqual(target);
  });
});

describe("authority, legacy compatibility, and fail-closed corrupt target handling", () => {
  it("keeps legacy native, seeded claude/codex, and harness-agent sessions untouched when sessionTarget is absent", async () => {
    await setAgentHarness(defaultAgentHarnessRow("robin", "claude"));

    expect(
      isAuthorizedSessionAgent({
        cfg: BASE_CFG,
        sessionKey: NATIVE_KEY,
        entry: { sessionId: "s-native", updatedAt: 1 },
      }),
    ).toBe(true);
    expect(
      isAuthorizedAcpSession(SEEDED_CLAUDE_KEY, {
        sessionId: "s-claude",
        updatedAt: 1,
        acp: makeAcpMeta({ sessionKey: SEEDED_CLAUDE_KEY, harness: "claude", handlePrefix: "acpx:v1:" }),
      }),
    ).toBe(true);
    expect(
      isAuthorizedAcpSession(SEEDED_CODEX_KEY, {
        sessionId: "s-codex",
        updatedAt: 1,
        acp: makeAcpMeta({ sessionKey: SEEDED_CODEX_KEY, harness: "codex" }),
      }),
    ).toBe(true);
    expect(
      isAuthorizedAcpSession(ROBIN_ACP_KEY, {
        sessionId: "s-robin",
        updatedAt: 1,
        acp: makeAcpMeta({ sessionKey: ROBIN_ACP_KEY, harness: "claude" }),
      }),
    ).toBe(true);
  });

  it("retains all current authority checks (no new authority) while accepting matching bound targets", async () => {
    await setAgentHarness(defaultAgentHarnessRow("robin", "claude"));

    // Valid bound native target for an ordinary agent passes.
    const nativeTarget = mustTarget({ sessionKey: NATIVE_KEY, kind: "native", recordedAt: 10 });
    expect(
      isAuthorizedSessionAgent({
        cfg: BASE_CFG,
        sessionKey: NATIVE_KEY,
        entry: { sessionId: "s-1", updatedAt: 1, sessionTarget: nativeTarget },
      }),
    ).toBe(true);

    // Valid bound harness target for an ordinary agent (main) still fails existing ACP authority (no new authority).
    const mainAcpKey = "agent:main:acp:11111111-2222-3333-4444-999999999999";
    const mainHarnessTarget = mustTarget({
      sessionKey: mainAcpKey,
      kind: "harness",
      harness: "claude",
      place: { kind: "gateway" },
      recordedAt: 10,
    });
    expect(
      isAuthorizedAcpSession(mainAcpKey, {
        sessionId: "s-2",
        updatedAt: 1,
        acp: makeAcpMeta({ sessionKey: mainAcpKey, harness: "claude" }),
        sessionTarget: mainHarnessTarget,
      }),
    ).toBe(false);

    // Valid bound native target on a harness agent (robin) authorizes native Arc execution
    // (deliberate Commit 7 behavior), while an unrecorded ordinary key for robin stays refused.
    const robinNativeKey = "agent:robin:main";
    const robinNativeTarget = mustTarget({ sessionKey: robinNativeKey, kind: "native", recordedAt: 10 });
    expect(
      harnessSessionKeyAuthority({
        sessionKey: robinNativeKey,
        agentId: "robin",
        entry: { sessionId: "s-3", updatedAt: 1 },
      }),
    ).toBe("refused");
    expect(
      harnessSessionKeyAuthority({
        sessionKey: robinNativeKey,
        agentId: "robin",
        entry: { sessionId: "s-3", updatedAt: 1, sessionTarget: robinNativeTarget },
      }),
    ).toBe("not_a_harness_key");

    // Valid bound harness target for robin matching its harness passes.
    const robinHarnessTarget = mustTarget({
      sessionKey: ROBIN_ACP_KEY,
      kind: "harness",
      harness: "claude",
      place: { kind: "gateway" },
      recordedAt: 10,
    });
    expect(
      isAuthorizedAcpSession(ROBIN_ACP_KEY, {
        sessionId: "s-4",
        updatedAt: 1,
        acp: makeAcpMeta({ sessionKey: ROBIN_ACP_KEY, harness: "claude" }),
        sessionTarget: robinHarnessTarget,
      }),
    ).toBe(true);
  });

  it("fails closed on corrupt or mismatched sessionTarget without falling back, while keeping stored rows readable", async () => {
    await setAgentHarness(defaultAgentHarnessRow("robin", "claude"));

    const corruptEntry: SessionEntry = {
      sessionId: "s-corrupt",
      updatedAt: 1,
      sessionTarget: { version: 99, kind: "native" } as never,
    };
    await upsertSessionStoreEntry({ storePath, sessionKey: NATIVE_KEY, entry: corruptEntry });

    // Execution authority refuses corrupt native target.
    expect(
      isAuthorizedSessionAgent({
        cfg: BASE_CFG,
        sessionKey: NATIVE_KEY,
        entry: SessionStore.get(storePath, NATIVE_KEY),
      }),
    ).toBe(false);
    // Stored row remains readable for history/inspection.
    expect(SessionStore.get(storePath, NATIVE_KEY)?.sessionId).toBe("s-corrupt");
    expect(readSessionTarget({ sessionKey: NATIVE_KEY, entry: SessionStore.get(storePath, NATIVE_KEY) })).toMatchObject(
      { status: "invalid", code: "unsupported_version" },
    );

    // Non-ACP native key carrying a valid harness target is refused (no silent fallback to native Arc).
    const harnessOnNativeKey = mustTarget({
      sessionKey: NATIVE_KEY,
      kind: "harness",
      harness: "claude",
      place: { kind: "gateway" },
      recordedAt: 10,
    });
    expect(
      isAuthorizedSessionAgent({
        cfg: BASE_CFG,
        sessionKey: NATIVE_KEY,
        entry: { sessionId: "s-mismatch-kind", updatedAt: 1, sessionTarget: harnessOnNativeKey },
      }),
    ).toBe(false);

    // ACP session carrying a mismatched harness target (codex target vs claude ACP meta) fails closed.
    const codexTargetOnRobin = mustTarget({
      sessionKey: ROBIN_ACP_KEY,
      kind: "harness",
      harness: "codex",
      place: { kind: "gateway" },
      recordedAt: 10,
    });
    expect(
      isAuthorizedAcpSession(ROBIN_ACP_KEY, {
        sessionId: "s-acp-conflict",
        updatedAt: 1,
        acp: makeAcpMeta({ sessionKey: ROBIN_ACP_KEY, harness: "claude" }),
        sessionTarget: codexTargetOnRobin,
      }),
    ).toBe(false);

    // ACP session with handle computer node conflict fails closed.
    const node1Target = mustTarget({
      sessionKey: ROBIN_ACP_KEY,
      kind: "harness",
      harness: "claude",
      place: { kind: "sidekick", name: "pc-1", nodeId: "node-1" },
      recordedAt: 10,
    });
    expect(
      isAuthorizedAcpSession(ROBIN_ACP_KEY, {
        sessionId: "s-handle-conflict",
        updatedAt: 1,
        acp: makeAcpMeta({
          sessionKey: ROBIN_ACP_KEY,
          harness: "claude",
          computer: { name: "pc-2", nodeId: "node-2", reach: "folder" },
        }),
        sessionTarget: node1Target,
      }),
    ).toBe(false);
  });
});

describe("ACP resolve, handover, and chat-open compatibility", () => {
  it("fails closed in AcpSessionManager.resolveSession on corrupt or native targets while keeping legacy sessions ready", () => {
    const legacyEntry: SessionEntry = {
      sessionId: "s-legacy",
      updatedAt: 1,
      acp: makeAcpMeta({ sessionKey: SEEDED_CLAUDE_KEY, harness: "claude", handlePrefix: "acpx:v1:" }),
    };
    const corruptEntry: SessionEntry = {
      ...legacyEntry,
      sessionTarget: { version: 1, kind: "harness", harness: "codex" } as never,
    };

    const legacyManager = new AcpSessionManager({
      ...DEFAULT_DEPS,
      readSessionEntry: () => ({
        cfg: BASE_CFG,
        storePath,
        sessionKey: SEEDED_CLAUDE_KEY,
        storeSessionKey: SEEDED_CLAUDE_KEY,
        entry: legacyEntry,
        acp: legacyEntry.acp,
      }),
    });
    expect(legacyManager.resolveSession({ cfg: BASE_CFG, sessionKey: SEEDED_CLAUDE_KEY })).toMatchObject({
      kind: "ready",
      meta: legacyEntry.acp,
    });

    const corruptManager = new AcpSessionManager({
      ...DEFAULT_DEPS,
      readSessionEntry: () => ({
        cfg: BASE_CFG,
        storePath,
        sessionKey: SEEDED_CLAUDE_KEY,
        storeSessionKey: SEEDED_CLAUDE_KEY,
        entry: corruptEntry,
        acp: corruptEntry.acp,
      }),
    });
    const resolved = corruptManager.resolveSession({ cfg: BASE_CFG, sessionKey: SEEDED_CLAUDE_KEY });
    expect(resolved.kind).toBe("stale");
  });

  it("allows agent preference changes on a bound session while refusing corrupt or drifted target bindings in handover and open-chat", async () => {
    const provenance = { createdBy: "test", createdAt: 1, updatedBy: "test", updatedAt: 1 };
    await changeMachine("wsl-box", () => ({
      write: { name: "wsl-box", kind: "sidekick", nodeId: "node-wsl-1", setup: [], notes: "", provenance },
      result: undefined,
    }));
    await changeMachine("other-box", () => ({
      write: { name: "other-box", kind: "sidekick", nodeId: "node-wsl-2", setup: [], notes: "", provenance },
      result: undefined,
    }));
    await setAgentHarness({
      ...defaultAgentHarnessRow("agy-two", "antigravity"),
      machine: "wsl-box",
      signInHome: "agy-d2",
      model: "antigravity/gemini-3-pro",
      effort: "high",
      routingProfile: "custom-a",
    });

    const boundTarget = mustTarget({
      sessionKey: AGY_ACP_KEY,
      kind: "harness",
      harness: "antigravity",
      place: { kind: "sidekick", name: "wsl-box", nodeId: "node-wsl-1" },
      signIn: { home: "agy-d2" },
      recordedAt: 100,
    });
    const boundEntry: SessionEntry = {
      sessionId: "agy-s1",
      updatedAt: 1,
      acp: makeAcpMeta({
        sessionKey: AGY_ACP_KEY,
        harness: "antigravity",
        computer: { name: "wsl-box", nodeId: "node-wsl-1", reach: "folder", home: "agy-d2" },
      }),
      sessionTarget: boundTarget,
    };

    // Changing agent preferences (model, effort, routingProfile, models) must NOT revoke or break the bound session.
    await setAgentHarness({
      ...defaultAgentHarnessRow("agy-two", "antigravity"),
      machine: "wsl-box",
      signInHome: "agy-d2",
      model: "antigravity/claude-opus-5-5",
      effort: "medium",
      routingProfile: "custom-b",
      models: ["antigravity/claude-opus-5-5"],
    });
    expect(await readHarnessAgentRouting(AGY_ACP_KEY, { cfg: BASE_CFG, entry: boundEntry })).toEqual({
      routingProfile: "custom-b",
      machine: "wsl-box",
      signInHome: "agy-d2",
    });
    const startAfterPrefChange = await readHarnessSessionStart({
      cfg: BASE_CFG,
      sessionKey: AGY_ACP_KEY,
      cwd: undefined,
      entry: boundEntry,
    });
    expect(startAfterPrefChange.computer).toEqual({
      name: "wsl-box",
      nodeId: "node-wsl-1",
      reach: "folder",
      home: "agy-d2",
    });
    expect(
      await openHarnessAgentChat({
        cfg: BASE_CFG,
        sessionKey: AGY_ACP_KEY,
        readEntry: () => boundEntry,
        byPerson: true,
      }),
    ).toEqual({ kind: "ready" });

    // Corrupt target refuses handover and open-chat (never falls back to agent default).
    const corruptEntry: SessionEntry = {
      ...boundEntry,
      sessionTarget: { version: 1, kind: "harness", harness: "claude" } as never,
    };
    await expect(readHarnessAgentRouting(AGY_ACP_KEY, { cfg: BASE_CFG, entry: corruptEntry })).rejects.toThrow(
      /recorded run place can't be read/i,
    );
    await expect(
      readHarnessSessionStart({ cfg: BASE_CFG, sessionKey: AGY_ACP_KEY, cwd: undefined, entry: corruptEntry }),
    ).rejects.toThrow(/recorded run place can't be read/i);
    expect(
      await openHarnessAgentChat({
        cfg: BASE_CFG,
        sessionKey: AGY_ACP_KEY,
        readEntry: () => corruptEntry,
        byPerson: true,
      }),
    ).toMatchObject({ kind: "refused" });

    // Drifting the agent's sign-in home or machine must refuse in routing, start, and open-chat rather than silently moving the bound session.
    await setAgentHarness({
      ...defaultAgentHarnessRow("agy-two", "antigravity"),
      machine: "other-box",
      signInHome: "agy-d2",
    });
    await expect(readHarnessAgentRouting(AGY_ACP_KEY, { cfg: BASE_CFG, entry: boundEntry })).rejects.toThrow(
      /bound to paired computer/i,
    );
    await expect(
      readHarnessSessionStart({ cfg: BASE_CFG, sessionKey: AGY_ACP_KEY, cwd: undefined, entry: boundEntry }),
    ).rejects.toThrow(/bound to paired computer/i);
    expect(
      await openHarnessAgentChat({
        cfg: BASE_CFG,
        sessionKey: AGY_ACP_KEY,
        readEntry: () => boundEntry,
        byPerson: true,
      }),
    ).toMatchObject({ kind: "refused" });

    await setAgentHarness({
      ...defaultAgentHarnessRow("agy-two", "antigravity"),
      machine: "wsl-box",
      signInHome: "agy-d3",
    });
    await expect(readHarnessAgentRouting(AGY_ACP_KEY, { cfg: BASE_CFG, entry: boundEntry })).rejects.toThrow(
      /different sign-in home/i,
    );
    await expect(
      readHarnessSessionStart({ cfg: BASE_CFG, sessionKey: AGY_ACP_KEY, cwd: undefined, entry: boundEntry }),
    ).rejects.toThrow(/different sign-in home/i);
    expect(
      await openHarnessAgentChat({
        cfg: BASE_CFG,
        sessionKey: AGY_ACP_KEY,
        readEntry: () => boundEntry,
        byPerson: true,
      }),
    ).toMatchObject({ kind: "refused" });
  });

  function createCachedTeardownHarness(sessionKey: string) {
    const entries = new Map<string, SessionEntry>();
    entries.set(sessionKey, {
      sessionId: "acp-teardown-1",
      updatedAt: 1,
      spawnedBy: "agent:main:main",
    });

    const ensureSession = vi.fn(
      async (input: {
        sessionKey: string;
        agent: string;
        mode: "persistent" | "oneshot";
      }): Promise<AcpRuntimeHandle> => ({
        sessionKey: input.sessionKey,
        backend: "acpx",
        runtimeSessionName: `${input.sessionKey}:${input.mode}:runtime`,
      }),
    );
    const runTurn = vi.fn<AcpRuntime["runTurn"]>(async function* () {
      yield { type: "done" as const };
    });
    const cancel = vi.fn(async () => {});
    const close = vi.fn(async () => {});
    const setMode = vi.fn(async () => {});
    const setConfigOption = vi.fn(async () => {});
    const getStatus = vi.fn(async () => ({
      summary: "status=alive",
      details: { status: "alive" },
    }));
    const getCapabilities = vi.fn(
      async (): Promise<AcpRuntimeCapabilities> => ({
        controls: ["session/set_mode", "session/set_config_option", "session/status"],
      }),
    );
    const runtime: AcpRuntime = {
      ensureSession,
      runTurn,
      cancel,
      close,
      setMode,
      setConfigOption,
      getStatus,
      getCapabilities,
      connectsPlayerOneMcp: () => true,
      routesThroughEndpoint: () => true,
    };
    const endKey = vi.fn(async () => {});
    const ensureKey = vi.fn(async () => true);
    const deps: AcpSessionManagerDeps = {
      ...DEFAULT_DEPS,
      listAcpSessions: async () => [],
      readSessionEntry: ({ cfg, sessionKey: key }) => {
        const entry = entries.get(key);
        return entry
          ? {
              cfg: cfg ?? BASE_CFG,
              storePath,
              sessionKey: key,
              storeSessionKey: key,
              entry,
              acp: entry.acp,
            }
          : null;
      },
      upsertSessionMeta: async ({ sessionKey: key, mutate }) => {
        const current = entries.get(key);
        const nextMeta = mutate(current?.acp, current);
        if (nextMeta === undefined) {
          return current ?? null;
        }
        const nextEntry: SessionEntry = {
          sessionId: current?.sessionId ?? "acp-teardown-1",
          updatedAt: Date.now(),
          ...current,
          ...(nextMeta ? { acp: nextMeta } : {}),
        };
        if (nextMeta === null) {
          delete nextEntry.acp;
        }
        entries.set(key, nextEntry);
        return nextEntry;
      },
      requireRuntimeBackend: () => ({ id: "acpx", runtime }),
      isInArc: async () => false,
      loadArcWorkerSkill: async () => undefined,
      harnessEndpoint: {
        routingAccount: async () => "routes",
        wasRouted: async () => true,
        servedModels: async () => ({ main: "claude-opus-5-5", served: [] }),
        ensureKey,
        endKey,
      },
    };
    const acpCfg = {
      ...BASE_CFG,
      acp: { enabled: true, backend: "acpx", dispatch: { enabled: true } },
    } as PlayerOneConfig;
    const manager = new AcpSessionManager(deps);

    const registerFakeKeyFile = () => {
      const child = Object.assign(new EventEmitter(), {
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        kill: vi.fn(),
        stdin: {
          end: vi.fn(() => {
            child.exitCode = 0;
            child.emit("exit", 0, null);
          }),
        },
      });
      rememberHarnessKeyFile({
        sessionKey,
        harness: "claude",
        itemId: "item-1",
        env: "P1_KEY_FILE_TEST",
        label: "test-key",
        path: path.join(tmpRoot, "fake-key-file"),
        child: child as never,
      });
      return child;
    };

    return {
      acpCfg,
      entries,
      manager,
      runtime,
      ensureSession,
      runTurn,
      cancel,
      close,
      setMode,
      endKey,
      ensureKey,
      registerFakeKeyFile,
    };
  }

  async function settleMicrotasks() {
    for (let i = 0; i < 4; i += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  it("closes a cached runtime and releases its keys when the stored target becomes invalid", async () => {
    const { acpCfg, entries, manager, close, endKey, registerFakeKeyFile } =
      createCachedTeardownHarness(SEEDED_CLAUDE_KEY);
    await manager.initializeSession({
      cfg: acpCfg,
      sessionKey: SEEDED_CLAUDE_KEY,
      agent: "claude",
      mode: "persistent",
    });
    const keyChild = registerFakeKeyFile();
    expect(manager.getObservabilitySnapshot(acpCfg).runtimeCache.activeSessions).toBe(1);
    expect(readHarnessSessionMcpAccess(SEEDED_CLAUDE_KEY)?.token).toBeTruthy();
    expect(liveHarnessKeyFiles(SEEDED_CLAUDE_KEY)?.size).toBe(1);

    // Corrupt the stored target after the runtime is cached.
    entries.set(SEEDED_CLAUDE_KEY, {
      ...entries.get(SEEDED_CLAUDE_KEY)!,
      sessionTarget: { version: 99, kind: "harness" } as never,
    });

    const closed = await manager.closeSession({
      cfg: acpCfg,
      sessionKey: SEEDED_CLAUDE_KEY,
      reason: "session-delete",
      requireAcpSession: false,
      allowBackendUnavailable: true,
    });
    await settleMicrotasks();

    expect(closed).toEqual({
      runtimeClosed: true,
      runtimeNotice: undefined,
      metaCleared: false,
    });
    expect(close).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: "session-delete",
        handle: expect.objectContaining({ sessionKey: SEEDED_CLAUDE_KEY }),
      }),
    );
    expect(manager.getObservabilitySnapshot(acpCfg).runtimeCache.activeSessions).toBe(0);
    expect(readHarnessSessionMcpAccess(SEEDED_CLAUDE_KEY)).toBeUndefined();
    expect(liveHarnessKeyFiles(SEEDED_CLAUDE_KEY)).toBeUndefined();
    expect(keyChild.stdin.end).toHaveBeenCalledTimes(1);
    expect(endKey).toHaveBeenCalledWith(SEEDED_CLAUDE_KEY, "released");

    // When requireAcpSession is true (default), cached teardown still runs before reporting the target error.
    entries.set(SEEDED_CLAUDE_KEY, {
      sessionId: "acp-teardown-2",
      updatedAt: 2,
      spawnedBy: "agent:main:main",
    });
    await manager.initializeSession({
      cfg: acpCfg,
      sessionKey: SEEDED_CLAUDE_KEY,
      agent: "claude",
      mode: "persistent",
    });
    const keyChild2 = registerFakeKeyFile();
    entries.set(SEEDED_CLAUDE_KEY, {
      ...entries.get(SEEDED_CLAUDE_KEY)!,
      sessionTarget: { version: 99, kind: "harness" } as never,
    });

    await expect(
      manager.closeSession({
        cfg: acpCfg,
        sessionKey: SEEDED_CLAUDE_KEY,
        reason: "manual-close",
      }),
    ).rejects.toMatchObject({
      code: "ACP_SESSION_INIT_FAILED",
      message: expect.stringMatching(/recorded run place can't be read/i),
    });
    await settleMicrotasks();

    expect(close).toHaveBeenCalledTimes(2);
    expect(manager.getObservabilitySnapshot(acpCfg).runtimeCache.activeSessions).toBe(0);
    expect(readHarnessSessionMcpAccess(SEEDED_CLAUDE_KEY)).toBeUndefined();
    expect(liveHarnessKeyFiles(SEEDED_CLAUDE_KEY)).toBeUndefined();
    expect(keyChild2.stdin.end).toHaveBeenCalledTimes(1);
    expect(endKey).toHaveBeenCalledTimes(2);
  });

  it("cancels a cached or running session without throwing when the stored target becomes invalid", async () => {
    const { acpCfg, entries, manager, ensureSession, runTurn, cancel } = createCachedTeardownHarness(SEEDED_CLAUDE_KEY);
    await manager.initializeSession({
      cfg: acpCfg,
      sessionKey: SEEDED_CLAUDE_KEY,
      agent: "claude",
      mode: "persistent",
    });
    expect(ensureSession).toHaveBeenCalledTimes(1);

    // 1) Cached runtime without an active turn in activeTurnBySession: cancel must not throw or re-ensure.
    entries.set(SEEDED_CLAUDE_KEY, {
      ...entries.get(SEEDED_CLAUDE_KEY)!,
      sessionTarget: { version: 99, kind: "harness" } as never,
    });

    await expect(
      manager.cancelSession({
        cfg: acpCfg,
        sessionKey: SEEDED_CLAUDE_KEY,
        reason: "session-delete",
      }),
    ).resolves.toBeUndefined();

    expect(cancel).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: "session-delete",
        handle: expect.objectContaining({ sessionKey: SEEDED_CLAUDE_KEY }),
      }),
    );
    expect(ensureSession).toHaveBeenCalledTimes(1);

    // 2) Active turn in flight when stored target becomes invalid: cancel aborts and cancels it cleanly.
    const { sessionTarget: _cleared, ...restoredEntry } = entries.get(SEEDED_CLAUDE_KEY)!;
    entries.set(SEEDED_CLAUDE_KEY, restoredEntry);
    let enteredTurn = false;
    let turnAborted = false;
    runTurn.mockImplementationOnce(async function* (input) {
      enteredTurn = true;
      await new Promise<void>((resolve) => {
        if (input.signal?.aborted) {
          turnAborted = true;
          resolve();
          return;
        }
        input.signal?.addEventListener(
          "abort",
          () => {
            turnAborted = true;
            resolve();
          },
          { once: true },
        );
      });
      yield { type: "done" as const, stopReason: "cancel" };
    });

    const turnPromise = manager.runTurn({
      cfg: acpCfg,
      sessionKey: SEEDED_CLAUDE_KEY,
      text: "long running work",
      mode: "prompt",
      requestId: "req-cancel-invalid",
    });
    await vi.waitFor(() => {
      expect(enteredTurn).toBe(true);
    });

    entries.set(SEEDED_CLAUDE_KEY, {
      ...entries.get(SEEDED_CLAUDE_KEY)!,
      sessionTarget: { version: 99, kind: "harness" } as never,
    });

    await expect(
      manager.cancelSession({
        cfg: acpCfg,
        sessionKey: SEEDED_CLAUDE_KEY,
        reason: "manual-cancel",
      }),
    ).resolves.toBeUndefined();
    await turnPromise;

    expect(turnAborted).toBe(true);
    expect(cancel).toHaveBeenCalledTimes(2);
    expect(cancel).toHaveBeenLastCalledWith(
      expect.objectContaining({
        reason: "manual-cancel",
        handle: expect.objectContaining({ sessionKey: SEEDED_CLAUDE_KEY }),
      }),
    );
  });

  it("cancels and closes a cached runtime when a native target is stored on that key", async () => {
    const { acpCfg, entries, manager, ensureSession, cancel, close, endKey, registerFakeKeyFile } =
      createCachedTeardownHarness(NATIVE_KEY);
    await manager.initializeSession({
      cfg: acpCfg,
      sessionKey: NATIVE_KEY,
      agent: "claude",
      mode: "persistent",
    });
    const keyChild = registerFakeKeyFile();

    const nativeTarget = mustTarget({
      sessionKey: NATIVE_KEY,
      kind: "native",
      recordedAt: 200,
    });
    entries.set(NATIVE_KEY, {
      sessionId: "native-row-1",
      updatedAt: 2,
      sessionTarget: nativeTarget,
    });

    await expect(
      manager.cancelSession({
        cfg: acpCfg,
        sessionKey: NATIVE_KEY,
        reason: "session-delete",
      }),
    ).resolves.toBeUndefined();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(ensureSession).toHaveBeenCalledTimes(1);

    const closed = await manager.closeSession({
      cfg: acpCfg,
      sessionKey: NATIVE_KEY,
      reason: "session-delete",
      requireAcpSession: false,
      allowBackendUnavailable: true,
    });
    await settleMicrotasks();

    expect(closed).toEqual({
      runtimeClosed: true,
      runtimeNotice: undefined,
      metaCleared: false,
    });
    expect(close).toHaveBeenCalledTimes(1);
    expect(manager.getObservabilitySnapshot(acpCfg).runtimeCache.activeSessions).toBe(0);
    expect(readHarnessSessionMcpAccess(NATIVE_KEY)).toBeUndefined();
    expect(liveHarnessKeyFiles(NATIVE_KEY)).toBeUndefined();
    expect(keyChild.stdin.end).toHaveBeenCalledTimes(1);
    expect(endKey).toHaveBeenCalledWith(NATIVE_KEY, "released");

    // When requireAcpSession is true (default), cached teardown still runs before reporting the native target error.
    entries.set(NATIVE_KEY, {
      sessionId: "acp-teardown-native-2",
      updatedAt: 3,
      spawnedBy: "agent:main:main",
    });
    await manager.initializeSession({
      cfg: acpCfg,
      sessionKey: NATIVE_KEY,
      agent: "claude",
      mode: "persistent",
    });
    const keyChild2 = registerFakeKeyFile();
    entries.set(NATIVE_KEY, {
      sessionId: "native-row-2",
      updatedAt: 4,
      sessionTarget: nativeTarget,
    });

    await expect(
      manager.closeSession({
        cfg: acpCfg,
        sessionKey: NATIVE_KEY,
        reason: "manual-close",
      }),
    ).rejects.toMatchObject({
      code: "ACP_SESSION_INIT_FAILED",
      message: expect.stringMatching(/bound to native Arc execution/i),
    });
    await settleMicrotasks();

    expect(close).toHaveBeenCalledTimes(2);
    expect(manager.getObservabilitySnapshot(acpCfg).runtimeCache.activeSessions).toBe(0);
    expect(readHarnessSessionMcpAccess(NATIVE_KEY)).toBeUndefined();
    expect(liveHarnessKeyFiles(NATIVE_KEY)).toBeUndefined();
    expect(keyChild2.stdin.end).toHaveBeenCalledTimes(1);
    expect(endKey).toHaveBeenCalledTimes(2);
  });

  it("still refuses start, prompt, and mode changes when the stored target is invalid or native even with a cached runtime", async () => {
    for (const badCase of [
      {
        label: "invalid",
        sessionKey: SEEDED_CLAUDE_KEY,
        makeBadEntry: (current: SessionEntry): SessionEntry => ({
          ...current,
          sessionTarget: { version: 99, kind: "harness" } as never,
        }),
        kind: "stale",
        pattern: /recorded run place can't be read/i,
      },
      {
        label: "native",
        sessionKey: NATIVE_KEY,
        makeBadEntry: (current: SessionEntry): SessionEntry => ({
          sessionId: current.sessionId,
          updatedAt: current.updatedAt + 1,
          sessionTarget: mustTarget({ sessionKey: NATIVE_KEY, kind: "native", recordedAt: 300 }),
        }),
        kind: "native",
        pattern: /bound to native Arc execution/i,
      },
    ]) {
      const { acpCfg, entries, manager, ensureSession, runTurn, setMode } = createCachedTeardownHarness(
        badCase.sessionKey,
      );
      await manager.initializeSession({
        cfg: acpCfg,
        sessionKey: badCase.sessionKey,
        agent: "claude",
        mode: "persistent",
      });
      ensureSession.mockClear();
      runTurn.mockClear();
      setMode.mockClear();

      entries.set(badCase.sessionKey, badCase.makeBadEntry(entries.get(badCase.sessionKey)!));

      const resolved = manager.resolveSession({ cfg: acpCfg, sessionKey: badCase.sessionKey });
      expect(resolved.kind, badCase.label).toBe(badCase.kind);

      await expect(
        manager.runTurn({
          cfg: acpCfg,
          sessionKey: badCase.sessionKey,
          text: "should refuse",
          mode: "prompt",
          requestId: `req-refuse-${badCase.label}`,
        }),
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof AcpRuntimeError && err.code === "ACP_SESSION_INIT_FAILED" && badCase.pattern.test(err.message),
      );
      expect(runTurn).not.toHaveBeenCalled();

      await expect(
        manager.setSessionRuntimeMode({
          cfg: acpCfg,
          sessionKey: badCase.sessionKey,
          runtimeMode: "plan",
        }),
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof AcpRuntimeError && err.code === "ACP_SESSION_INIT_FAILED" && badCase.pattern.test(err.message),
      );
      expect(setMode).not.toHaveBeenCalled();

      await expect(
        manager.initializeSession({
          cfg: acpCfg,
          sessionKey: badCase.sessionKey,
          agent: "claude",
          mode: "persistent",
        }),
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof AcpRuntimeError && err.code === "ACP_SESSION_INIT_FAILED" && badCase.pattern.test(err.message),
      );
      expect(ensureSession).not.toHaveBeenCalled();

      // Clean up cached runtime before next loop iteration.
      await manager.closeSession({
        cfg: acpCfg,
        sessionKey: badCase.sessionKey,
        reason: "test-cleanup",
        requireAcpSession: false,
      });
    }
  });

  it("redacts raw node and sign-in profile ids from caller-facing errors on a damaged stored target", async () => {
    await setAgentHarness({
      ...defaultAgentHarnessRow("agy-two", "antigravity"),
      machine: "work-box",
      signInHome: "agy-d1",
    });
    const rawNodeId = "node-secret-99";
    const rawOtherNodeId = "node-other-88";
    const rawProfileId = `sidekick:${rawOtherNodeId}:google-antigravity`;
    const damagedEntry: SessionEntry = {
      sessionId: "s-damaged-ids",
      updatedAt: 200,
      acp: {
        backend: "acpx",
        agent: "antigravity",
        runtimeSessionName: "rt-damaged",
        mode: "persistent",
        state: "idle",
        lastActivityAt: 200,
      },
      sessionTarget: {
        version: 1,
        kind: "harness",
        sessionKey: AGY_ACP_KEY,
        agentId: "agy-two",
        harness: "antigravity",
        place: { kind: "sidekick", name: "work-box", nodeId: rawNodeId },
        signIn: { provider: "google-antigravity", profileId: rawProfileId },
        recordedAt: 200,
      } as never,
    };

    const expected = "This chat's recorded run place can't be read; open a new chat.";

    const openRes = await openHarnessAgentChat({
      cfg: BASE_CFG,
      sessionKey: AGY_ACP_KEY,
      readEntry: () => damagedEntry,
      byPerson: true,
    });
    expect(openRes).toEqual({ kind: "refused", message: expected });
    expect(openRes.kind === "refused" ? openRes.message : "").not.toContain(rawNodeId);
    expect(openRes.kind === "refused" ? openRes.message : "").not.toContain(rawOtherNodeId);

    const mgr = new AcpSessionManager({
      ...DEFAULT_DEPS,
      readSessionEntry: () => ({
        storePath,
        cfg: BASE_CFG,
        sessionKey: AGY_ACP_KEY,
        storeSessionKey: AGY_ACP_KEY,
        entry: damagedEntry,
        acp: damagedEntry.acp,
      }),
    });
    const resolved = mgr.resolveSession({ cfg: BASE_CFG, sessionKey: AGY_ACP_KEY });
    expect(resolved.kind).toBe("stale");
    if (resolved.kind === "stale") {
      expect(resolved.error.message).toBe(expected);
      expect(resolved.error.message).not.toContain(rawNodeId);
      expect(resolved.error.message).not.toContain(rawOtherNodeId);
    }

    await expect(readHarnessAgentRouting(AGY_ACP_KEY, { cfg: BASE_CFG, entry: damagedEntry })).rejects.toThrow(
      expected,
    );
    try {
      await readHarnessAgentRouting(AGY_ACP_KEY, { cfg: BASE_CFG, entry: damagedEntry });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      expect(msg).not.toContain(rawNodeId);
      expect(msg).not.toContain(rawOtherNodeId);
    }
  });

  describe("an older chat, with no stored place, keeps to the computer and sign-in home its handle names", () => {
    const LAST_RAN = { name: "wsl-box", nodeId: "node-wsl-1", reach: "folder" as const };

    async function agentRunsIn(
      machine: string,
      signInHome: string | null,
      harness: "antigravity" | "claude" = "antigravity",
    ) {
      const provenance = { createdBy: "test", createdAt: 1, updatedBy: "test", updatedAt: 1 };
      for (const [name, nodeId] of [
        ["wsl-box", "node-wsl-1"],
        ["other-box", "node-wsl-2"],
      ] as const) {
        await changeMachine(name, () => ({
          write: { name, kind: "sidekick", nodeId, setup: [], notes: "", provenance },
          result: undefined,
        }));
      }
      await setAgentHarness({ ...defaultAgentHarnessRow("agy-two", harness), machine, signInHome });
    }

    function olderEntry(home?: string): SessionEntry {
      return {
        sessionId: "agy-older",
        updatedAt: 1,
        acp: makeAcpMeta({
          sessionKey: AGY_ACP_KEY,
          harness: "antigravity",
          computer: { ...LAST_RAN, ...(home ? { home } : {}) },
        }),
      };
    }

    const open = (entry: SessionEntry, byPerson = true) =>
      openHarnessAgentChat({ cfg: BASE_CFG, sessionKey: AGY_ACP_KEY, readEntry: () => entry, byPerson });
    const start = (entry: SessionEntry) =>
      readHarnessSessionStart({ cfg: BASE_CFG, sessionKey: AGY_ACP_KEY, cwd: undefined, entry });

    it.each([
      { label: "another home", ranIn: "agy-d2", machine: "wsl-box", home: "agy-d3", what: "sign-in home" },
      { label: "a home set since", ranIn: undefined, machine: "wsl-box", home: "agy-d3", what: "sign-in home" },
      { label: "its home taken away", ranIn: "agy-d2", machine: "wsl-box", home: null, what: "sign-in home" },
      { label: "another computer", ranIn: "agy-d2", machine: "other-box", home: "agy-d2", what: "computer" },
    ])("refuses at every door, before anything opens: $label", async ({ ranIn, machine, home, what }) => {
      await agentRunsIn(machine, home);
      const entry = olderEntry(ranIn);
      const before = structuredClone(entry);
      const message = `This chat last ran in a different ${what} than its agent uses now, and going on could charge another account, so it was not opened. Start a new chat, or set the agent's ${what} back.`;

      expect(await open(entry)).toEqual({ kind: "refused", message });
      await expect(readHarnessAgentRouting(AGY_ACP_KEY, { cfg: BASE_CFG, entry })).rejects.toThrow(message);
      await expect(start(entry)).rejects.toThrow(message);

      const { acpCfg, entries, manager, ensureSession, runTurn } = createCachedTeardownHarness(AGY_ACP_KEY);
      entries.set(AGY_ACP_KEY, entry);
      await expect(
        manager.runTurn({
          cfg: acpCfg,
          sessionKey: AGY_ACP_KEY,
          text: "go on",
          mode: "prompt",
          requestId: "req-older-chat",
        }),
      ).rejects.toThrow(message);
      expect(ensureSession).not.toHaveBeenCalled();
      expect(runTurn).not.toHaveBeenCalled();
      expect(entry).toEqual(before);
      expect(entries.get(AGY_ACP_KEY)?.sessionTarget).toBeUndefined();
    });

    it.each([{ home: "agy-d2" }, { home: undefined }])(
      "opens as before where the agent still runs there (home: $home)",
      async ({ home }) => {
        await agentRunsIn("wsl-box", home ?? null);
        const entry = olderEntry(home);
        expect(await open(entry)).toEqual({ kind: "ready" });
        expect((await start(entry)).computer).toEqual({ ...LAST_RAN, ...(home ? { home } : {}) });
      },
    );

    it.each([
      { machine: "wsl-box", home: "agy-d3" },
      { machine: "other-box", home: "agy-d2" },
    ])("names no computer or home to anyone but the operator ($machine, $home)", async ({ machine, home }) => {
      await agentRunsIn(machine, home);
      const opened = await open(olderEntry("agy-d2"), false);
      expect(opened.kind).toBe("refused");
      const message = opened.kind === "refused" ? opened.message : "";
      expect(message).toContain("Start a new chat");
      for (const name of ["wsl-box", "other-box", "node-wsl-1", "node-wsl-2", "agy-d2", "agy-d3"]) {
        expect(message).not.toContain(name);
      }
    });

    it("leaves an older Claude Code chat as before when its agent's computer changed", async () => {
      await agentRunsIn("other-box", null, "claude");
      const entry: SessionEntry = {
        ...olderEntry(),
        acp: makeAcpMeta({ sessionKey: AGY_ACP_KEY, harness: "claude", computer: LAST_RAN }),
      };
      expect(await open(entry)).toEqual({ kind: "ready" });
      expect((await start(entry)).computer).toMatchObject({ name: "other-box", nodeId: "node-wsl-2" });
    });

    it("opens as before when its handle can't be read", async () => {
      await agentRunsIn("wsl-box", "agy-d3");
      const older = olderEntry("agy-d2");
      const entry: SessionEntry = { ...older, acp: { ...older.acp!, runtimeSessionName: "arc:v1:not-a-handle" } };
      expect(await open(entry)).toEqual({ kind: "ready" });
      expect((await start(entry)).computer).toEqual({ ...LAST_RAN, home: "agy-d3" });
    });
  });
});
