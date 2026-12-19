import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AcpSessionManager } from "../acp/control-plane/manager.core.js";
import { readHarnessAgentRouting, readHarnessSessionStart } from "../acp/control-plane/manager.hand-over.js";
import { encodeHarnessHandle } from "../acp/harness-client/handle.js";
import { upsertAcpSessionMeta } from "../acp/runtime/session-meta.js";
import { openHarnessAgentChat } from "../agents/agent-harness/open-chat.js";
import { defaultAgentHarnessRow, setAgentHarness } from "../agents/agent-harness/store.js";
import { harnessSessionKeyAuthority, isAuthorizedAcpSession } from "../agents/harness-permissions/session.js";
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
import { closePlayerOneDb } from "../player-one-db/database.js";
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

    // Valid bound native target on a harness-only agent (robin) still fails existing harness-agent authority.
    const robinNativeKey = "agent:robin:main";
    const robinNativeTarget = mustTarget({ sessionKey: robinNativeKey, kind: "native", recordedAt: 10 });
    expect(
      harnessSessionKeyAuthority({
        sessionKey: robinNativeKey,
        agentId: "robin",
        entry: { sessionId: "s-3", updatedAt: 1, sessionTarget: robinNativeTarget },
      }),
    ).toBe("refused");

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
      ...({} as never),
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
      ...({} as never),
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
      /stored session target.*is invalid/i,
    );
    await expect(
      readHarnessSessionStart({ cfg: BASE_CFG, sessionKey: AGY_ACP_KEY, cwd: undefined, entry: corruptEntry }),
    ).rejects.toThrow(/stored session target.*is invalid/i);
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
});
