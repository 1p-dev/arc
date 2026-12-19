import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { encodeHarnessHandle } from "../acp/harness-client/handle.js";
import { defaultAgentHarnessRow, setAgentHarness } from "../agents/agent-harness/store.js";
import { buildFullSessionRow } from "../agents/tools/sessions-list-row.js";
import { clearConfigCache, type PlayerOneConfig } from "../config/config.js";
import {
  clearSessionStoreCacheForTest,
  resolveStorePath,
  SessionStore,
  type SessionEntry,
} from "../config/sessions.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { createSessionTarget } from "../sessions/session-target.js";
import { sessionsHandlers } from "./server-methods/sessions.js";
import type { GatewayClient } from "./server-methods/types.js";
import { sessionIndexEntryFromRow } from "./session-index-rebuild.js";
import { buildGatewaySessionRow, listSessionsPageCooperatively, loadGatewaySessionRow } from "./session-utils.js";

function mustTarget(input: Parameters<typeof createSessionTarget>[0]) {
  const res = createSessionTarget(input);
  if (!res.ok) {
    throw new Error(`Expected valid session target: ${res.code} (${res.error})`);
  }
  return res.target;
}

const TEST_CFG: PlayerOneConfig = {
  agents: {
    list: [{ id: "main", default: true }, { id: "coder" }],
  },
};

let tmpRoot = "";
let previousStateDir: string | undefined;
let previousConfigPath: string | undefined;

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "session-utils-target-"));
  const stateDir = path.join(tmpRoot, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  previousConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(stateDir, "1p.json");
  clearConfigCache();
  setPlayerOneDbPathForTests(path.join(stateDir, "1p.db"));
  setSessionsDbPathForTests(path.join(stateDir, "sessions.db"));
  closePlayerOneDb();
  clearSessionStoreCacheForTest();
});

afterEach(() => {
  closePlayerOneDb();
  closeSessionsDb();
  setPlayerOneDbPathForTests(null);
  setSessionsDbPathForTests(null);
  clearSessionStoreCacheForTest();
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  if (previousConfigPath === undefined) {
    delete process.env.PLAYER_ONE_CONFIG_PATH;
  } else {
    process.env.PLAYER_ONE_CONFIG_PATH = previousConfigPath;
  }
  clearConfigCache();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function rowFor(key: string, entry: Partial<SessionEntry>) {
  return buildGatewaySessionRow({
    cfg: TEST_CFG,
    storePath: path.join(tmpRoot, "sessions.json"),
    store: {},
    key,
    entry: { sessionId: "s-1", updatedAt: 100, ...entry } as SessionEntry,
    includeRelationships: false,
    includeTranscriptUsageFallback: false,
  });
}

describe("GatewaySessionRow.sessionTarget display-safe projection", () => {
  it("omits sessionTarget when absent and never recomputes it from the agent harness row", async () => {
    await setAgentHarness(defaultAgentHarnessRow("coder", "claude"));
    const key = "agent:coder:acp:11111111-2222-3333-4444-000000000001";
    const row = rowFor(key, {});
    expect(row.sessionTarget).toBeUndefined();
    expect("sessionTarget" in row).toBe(false);
  });

  it("projects stored native target cleanly", () => {
    const key = "agent:main:chat:native-1";
    const row = rowFor(key, {
      sessionTarget: mustTarget({ sessionKey: key, kind: "native", recordedAt: 100 }),
    });
    expect(row.sessionTarget).toEqual({ kind: "native", harness: "arc" });
  });

  it("projects gateway harness target cleanly", () => {
    const key = "agent:coder:acp:11111111-2222-3333-4444-000000000002";
    const row = rowFor(key, {
      sessionTarget: mustTarget({
        sessionKey: key,
        kind: "harness",
        harness: "claude",
        place: { kind: "gateway" },
        recordedAt: 100,
      }),
    });
    expect(row.sessionTarget).toEqual({
      kind: "harness",
      harness: "claude",
      place: "gateway",
    });
  });

  it("projects paired-computer harness target without signInHome and omits secrets/profileId/recordedAt", () => {
    const key = "agent:coder:acp:11111111-2222-3333-4444-000000000003";
    const row = rowFor(key, {
      sessionTarget: mustTarget({
        sessionKey: key,
        kind: "harness",
        harness: "antigravity",
        place: { kind: "sidekick", name: "work-box", nodeId: "node-work" },
        signIn: {},
        recordedAt: 100,
      }),
    });
    expect(row.sessionTarget).toEqual({
      kind: "harness",
      harness: "antigravity",
      place: "sidekick",
      computer: { name: "work-box", nodeId: "node-work" },
    });
    expect("signInHome" in (row.sessionTarget ?? {})).toBe(false);
    expect("profileId" in (row.sessionTarget ?? {})).toBe(false);
    expect("recordedAt" in (row.sessionTarget ?? {})).toBe(false);
  });

  it("projects paired-computer harness target with signInHome", () => {
    const key = "agent:coder:acp:11111111-2222-3333-4444-000000000004";
    const row = rowFor(key, {
      sessionTarget: mustTarget({
        sessionKey: key,
        kind: "harness",
        harness: "antigravity",
        place: { kind: "sidekick", name: "work-box", nodeId: "node-work" },
        signIn: { home: "work-home" },
        recordedAt: 100,
      }),
    });
    expect(row.sessionTarget).toEqual({
      kind: "harness",
      harness: "antigravity",
      place: "sidekick",
      computer: { name: "work-box", nodeId: "node-work" },
      signInHome: "work-home",
    });
  });

  it("shows unreadable (never native or absent) for corrupt, mismatched, or conflicting stored targets", () => {
    const key = "agent:coder:acp:11111111-2222-3333-4444-000000000005";
    const malformed = rowFor(key, { sessionTarget: { kind: "harness", secret: "nope" } as never });
    expect(malformed.sessionTarget).toEqual({ kind: "unreadable" });

    const wrongKeyTarget = mustTarget({
      sessionKey: "agent:coder:acp:11111111-2222-3333-4444-000000000099",
      kind: "harness",
      harness: "claude",
      place: { kind: "gateway" },
      recordedAt: 100,
    });
    expect(rowFor(key, { sessionTarget: wrongKeyTarget }).sessionTarget).toEqual({ kind: "unreadable" });

    const conflictingAcp = rowFor(key, {
      sessionTarget: mustTarget({
        sessionKey: key,
        kind: "harness",
        harness: "claude",
        place: { kind: "gateway" },
        recordedAt: 100,
      }),
      acp: {
        backend: "arc",
        agent: "codex",
        runtimeSessionName: encodeHarnessHandle({
          name: key,
          agent: "codex",
          cwd: "/tmp/work",
          mode: "persistent",
          backendSessionId: "b-1",
        }),
        mode: "persistent",
        state: "idle",
        lastActivityAt: 100,
      },
    });
    expect(conflictingAcp.sessionTarget).toEqual({ kind: "unreadable" });
  });

  it("surfaces sessionTarget consistently in sessions.list, single-row key lookup, and loadGatewaySessionRow", async () => {
    const key = "agent:coder:acp:11111111-2222-3333-4444-000000000006";
    const storePath = resolveStorePath(TEST_CFG.session?.store, { agentId: "coder" });
    await SessionStore.mutate(storePath, key, () => ({
      sessionId: "s-row-6",
      updatedAt: 500,
      sessionTarget: mustTarget({
        sessionKey: key,
        kind: "harness",
        harness: "antigravity",
        place: { kind: "sidekick", name: "work-box", nodeId: "node-work" },
        signIn: { home: "work-home" },
        recordedAt: 500,
      }),
    }));

    const expectedView = {
      kind: "harness",
      harness: "antigravity",
      place: "sidekick",
      computer: { name: "work-box", nodeId: "node-work" },
      signInHome: "work-home",
    };

    const listed = await listSessionsPageCooperatively({ cfg: TEST_CFG, opts: { limit: 10 } });
    expect(listed.sessions.find((r) => r.key === key)?.sessionTarget).toEqual(expectedView);

    const pointListed = await listSessionsPageCooperatively({ cfg: TEST_CFG, opts: { key } });
    expect(pointListed.sessions[0]?.sessionTarget).toEqual(expectedView);

    const singleRow = loadGatewaySessionRow(key, {
      includeRelationships: false,
      includeTranscriptUsageFallback: false,
    });
    expect(singleRow?.sessionTarget).toEqual(expectedView);
  });
});

describe("machine visibility boundary for sessionTarget across consumers", () => {
  it("withholds sessionTarget on sessions.list from non-owner apps and API-key callers while operator clients receive it", async () => {
    const key = "agent:coder:acp:11111111-2222-3333-4444-000000000007";
    const storePath = resolveStorePath(TEST_CFG.session?.store, { agentId: "coder" });
    await SessionStore.mutate(storePath, key, () => ({
      sessionId: "s-row-7",
      updatedAt: 700,
      sessionTarget: mustTarget({
        sessionKey: key,
        kind: "harness",
        harness: "antigravity",
        place: { kind: "sidekick", name: "work-box", nodeId: "node-work" },
        signIn: { home: "work-home" },
        recordedAt: 700,
      }),
    }));

    const callSessionsList = async (client: GatewayClient | null) => {
      let captured: { ok: boolean; payload?: unknown } = { ok: false };
      await sessionsHandlers["sessions.list"]({
        req: { type: "req", id: "req-1", method: "sessions.list", params: { key } },
        params: { key },
        client,
        isWebchatConnect: () => false,
        respond: (ok, payload) => {
          captured = { ok, payload };
        },
        context: {} as never,
      });
      return captured;
    };

    const operatorClient = {
      connect: { role: "operator", scopes: ["operator.read"] },
    } as unknown as GatewayClient;
    const operatorRes = await callSessionsList(operatorClient);
    expect(operatorRes.ok).toBe(true);
    const operatorRows = (operatorRes.payload as { sessions: Array<Record<string, unknown>> }).sessions;
    expect(operatorRows[0]?.sessionTarget).toEqual({
      kind: "harness",
      harness: "antigravity",
      place: "sidekick",
      computer: { name: "work-box", nodeId: "node-work" },
      signInHome: "work-home",
    });

    const nonOwnerAppClient = {
      connect: { role: "operator", scopes: ["operator.read"] },
      internal: {
        app: {
          source: "downloaded",
          name: "third-party",
          mintedByOwner: false,
        },
      },
    } as unknown as GatewayClient;
    const appRes = await callSessionsList(nonOwnerAppClient);
    expect(appRes.ok).toBe(true);
    const appRows = (appRes.payload as { sessions: Array<Record<string, unknown>> }).sessions;
    expect(appRows[0]?.sessionTarget).toBeUndefined();
    expect("sessionTarget" in (appRows[0] ?? {})).toBe(false);

    const apiKeyClient = {
      connect: { role: "operator", scopes: ["operator.read"] },
      internal: {
        apiKeyCaller: {
          keyId: "ak_test",
          contactId: "c-1",
          displayName: "test-key",
          scopes: ["mcp.read"],
          allowedMethods: new Set(["sessions.list"]),
        },
      },
    } as unknown as GatewayClient;
    const apiRes = await callSessionsList(apiKeyClient);
    expect(apiRes.ok).toBe(true);
    const apiRows = (apiRes.payload as { sessions: Array<Record<string, unknown>> }).sessions;
    expect(apiRows[0]?.sessionTarget).toBeUndefined();
    expect("sessionTarget" in (apiRows[0] ?? {})).toBe(false);
  });

  it("does not forward sessionTarget through sessions_list agent tool rows or session index rebuild", () => {
    const key = "agent:coder:acp:11111111-2222-3333-4444-000000000008";
    const gatewayRow = rowFor(key, {
      sessionTarget: mustTarget({
        sessionKey: key,
        kind: "harness",
        harness: "antigravity",
        place: { kind: "sidekick", name: "work-box", nodeId: "node-work" },
        signIn: { home: "work-home" },
        recordedAt: 800,
      }),
    });

    const toolRow = buildFullSessionRow({
      entry: gatewayRow as never,
      key,
      displayKey: key,
      kind: "other",
      main: { alias: "main", mainKey: "main", mainSessionKey: "agent:main:main" },
      publicChat: false,
      includeDerivedTitles: false,
      visitorText: (value) => (typeof value === "string" ? value : undefined),
    });
    expect("sessionTarget" in toolRow).toBe(false);

    const indexEntry = sessionIndexEntryFromRow(gatewayRow);
    expect(indexEntry).not.toBeNull();
    expect("sessionTarget" in (indexEntry ?? {})).toBe(false);
  });

  it("omits raw sessionTarget from sessions.patch, sessions.create, sessions.reset, and sessions.repoint answers while keeping it stored", async () => {
    const stateDir = process.env.PLAYER_ONE_STATE_DIR!;
    fs.writeFileSync(
      path.join(stateDir, "1p.json"),
      JSON.stringify({ agents: { list: [{ id: "main", default: true }, { id: "coder" }] } }),
      "utf8",
    );
    clearConfigCache();
    const harnessKey = "agent:coder:acp:11111111-2222-3333-4444-000000000009";
    const harnessStorePath = resolveStorePath(TEST_CFG.session?.store, { agentId: "coder" });
    await setAgentHarness({
      ...defaultAgentHarnessRow("coder", "antigravity"),
      machine: "work-box",
      signInHome: "work-home",
    });
    const harnessTarget = mustTarget({
      sessionKey: harnessKey,
      kind: "harness",
      harness: "antigravity",
      place: { kind: "sidekick", name: "work-box", nodeId: "node-work" },
      signIn: { home: "work-home" },
      recordedAt: 900,
    });
    await SessionStore.mutate(harnessStorePath, harnessKey, () => ({
      sessionId: "s-raw-9",
      updatedAt: 900,
      acp: {
        backend: "arc",
        agent: "antigravity",
        runtimeSessionName: encodeHarnessHandle({
          name: harnessKey,
          agent: "antigravity",
          cwd: "",
          mode: "persistent",
          backendSessionId: "b-raw-9",
          computer: { name: "work-box", nodeId: "node-work", reach: "folder", home: "work-home" },
        }),
        mode: "persistent",
        state: "idle",
        lastActivityAt: 900,
      },
      sessionTarget: harnessTarget,
    }));

    const operatorClient = {
      connect: { role: "operator", scopes: ["operator.admin", "operator.write", "operator.read"] },
    } as unknown as GatewayClient;
    const stubContext = {
      loadGatewayModelCatalog: async () => [],
      broadcastToConnIds: () => {},
      getSessionEventSubscriberConnIds: () => new Set<string>(),
      logGateway: { info: () => {}, warn: () => {}, error: () => {} },
    } as never;

    const callMethod = async (
      method: "sessions.patch" | "sessions.create" | "sessions.reset" | "sessions.repoint",
      params: Record<string, unknown>,
    ) => {
      let captured: { ok: boolean; payload?: unknown; error?: unknown } = { ok: false };
      await sessionsHandlers[method]({
        req: { type: "req", id: `req-${method}`, method, params },
        params,
        client: operatorClient,
        isWebchatConnect: () => false,
        respond: (ok, payload, error) => {
          captured = { ok, payload, error };
        },
        context: stubContext,
      });
      return captured;
    };

    // sessions.patch (paired-computer harness session with nodeId and signIn.profileId)
    const patchRes = await callMethod("sessions.patch", { key: harnessKey, label: "patched-label" });
    expect(patchRes).toMatchObject({ ok: true });
    const patchEntry = (patchRes.payload as { entry: Record<string, unknown> }).entry;
    expect("sessionTarget" in patchEntry).toBe(false);
    expect(SessionStore.get(harnessStorePath, harnessKey)?.sessionTarget).toEqual(harnessTarget);

    // sessions.reset (paired-computer harness session)
    const resetRes = await callMethod("sessions.reset", { key: harnessKey, reason: "reset" });
    expect(resetRes).toMatchObject({ ok: true });
    const resetEntry = (resetRes.payload as { entry: Record<string, unknown> }).entry;
    expect("sessionTarget" in resetEntry).toBe(false);
    expect(SessionStore.get(harnessStorePath, harnessKey)?.sessionTarget).toEqual(harnessTarget);

    // sessions.create (existing key, no failIfExists) and sessions.repoint on a native session with stored target
    const nativeKey = "agent:main:chat:repoint-raw-target";
    const mainStorePath = resolveStorePath(TEST_CFG.session?.store, { agentId: "main" });
    const nativeTarget = mustTarget({ sessionKey: nativeKey, kind: "native", recordedAt: 950 });
    await SessionStore.mutate(mainStorePath, nativeKey, () => ({
      sessionId: "s-native-old",
      updatedAt: 950,
      sessionTarget: nativeTarget,
    }));

    const createRes = await callMethod("sessions.create", { key: nativeKey, agentId: "main" });
    expect(createRes).toMatchObject({ ok: true });
    const createEntry = (createRes.payload as { entry: Record<string, unknown> }).entry;
    expect("sessionTarget" in createEntry).toBe(false);
    expect(SessionStore.get(mainStorePath, nativeKey)?.sessionTarget).toEqual(nativeTarget);

    const repointRes = await callMethod("sessions.repoint", {
      key: nativeKey,
      sessionId: "s-native-new",
      skipExistenceCheck: true,
    });
    expect(repointRes).toMatchObject({ ok: true });
    const repointEntry = (repointRes.payload as { entry: Record<string, unknown> }).entry;
    expect("sessionTarget" in repointEntry).toBe(false);
    expect(SessionStore.get(mainStorePath, nativeKey)?.sessionTarget).toEqual(nativeTarget);
  });
});
