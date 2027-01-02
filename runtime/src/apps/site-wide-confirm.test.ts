import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { askOperatorForAppSiteWide } from "../agents/tools/apps-site-wide-card.js";
import { holdRunTurnOrigin, readTurnOrigin, resetRunTurnOriginsForTest } from "../agents/turn-origin.js";
import { GATEWAY_CLIENT_IDS } from "../gateway/protocol/client-info.js";
import type { GatewayClient } from "../gateway/server-methods/types.js";
import { uiPrefsHandlers } from "../gateway/server-methods/ui-prefs.js";
import { appConnectionMark } from "../gateway/server/ws-connection/app-credential-connect.js";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import { migratePlayerOneDb } from "../player-one-db/schema.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import { onUiPrefsUpdated } from "../ui-prefs/events.js";
import { createAppCredentialStore, type AppConnectionMark } from "./app-credential.js";
import {
  APP_SITE_WIDE_NOT_CONFIRMED_CODE,
  APPS_SESSION_MINT_METHOD,
  createAppSessionHandlers,
} from "./app-session-rpc.js";
import { APP_SITE_WIDE_CONFIRMED_EVT, APP_SITE_WIDE_MINT_EVT } from "./apps-log.js";
import { PROJECT_A, PROJECT_B, tempAppRoots, writeAppFolder } from "./apps.test-helpers.js";
import { onAppsChanged } from "./events.js";
import { findSiteWideAppItem } from "./pages.js";
import {
  APP_METHOD_REFUSED_CODE,
  APP_OUTSIDE_PROJECT_CODE,
  appHearsPayload,
  appMethodRefusal,
  appProjectScope,
  type AppProjectLookup,
} from "./permissions/index.js";
import { readAppPages, updateAppPages } from "./placements.js";
import { createAppsService } from "./service.js";
import {
  APP_SITE_WIDE_PREFS_KEY,
  clearAppSiteWideConfirm,
  getAppSiteWideConfirm,
  hasAppSiteWideConfirm,
  parseAppSiteWide,
  recordAppSiteWideConfirm,
  siteWideConfirmReason,
} from "./site-wide-confirm.js";
import { APPS_SITE_WIDE_CONFIRM_METHOD, createAppSiteWideHandlers } from "./site-wide-rpc.js";
import type { AppEntry, AppPage, AppRef } from "./types.js";

const LIVE: AppRef = { source: "arc", name: "arc-live" };
const PROJ_APP: AppRef = { source: "project", projectId: PROJECT_A, name: "tracker" };

const A_KEY = "agent:main:dashboard:aaaa";
const B_KEY = "agent:main:dashboard:bbbb";

const operatorClient = (deviceId = "device-op-1"): GatewayClient =>
  ({
    connect: {
      minProtocol: 1,
      maxProtocol: 1,
      role: "operator",
      scopes: ["operator.admin"],
      client: { id: GATEWAY_CLIENT_IDS.CONTROL_UI, mode: "ui", version: "1", platform: "web" },
      device: { id: deviceId, publicKey: "k", signature: "s", signedAt: 1, nonce: "n" },
    },
  }) as GatewayClient;

const agentToolClient: GatewayClient = {
  connect: {
    minProtocol: 1,
    maxProtocol: 1,
    role: "operator",
    scopes: ["operator.admin"],
    client: { id: GATEWAY_CLIENT_IDS.GATEWAY_CLIENT, mode: "backend", displayName: "agent-tool", version: "1" },
    device: { id: "device-loopback", publicKey: "k", signature: "s", signedAt: 1, nonce: "n" },
  },
} as GatewayClient;

const appClient = (mark: AppConnectionMark): GatewayClient =>
  ({
    connect: {
      minProtocol: 1,
      maxProtocol: 1,
      role: "operator",
      scopes: ["operator.admin"],
      client: { id: GATEWAY_CLIENT_IDS.APP, mode: "app", version: "1", platform: "web" },
    },
    internal: { app: mark },
  }) as unknown as GatewayClient;

describe("one-time site-wide confirmation store, RPC, agent card, and live revocation", () => {
  let dir: string;
  let db: DatabaseSync;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "apps-site-wide-"));
    const { DatabaseSync } = requireNodeSqlite();
    db = new DatabaseSync(join(dir, "1p.db"));
    migratePlayerOneDb(db);
  });

  afterEach(() => {
    resetRunTurnOriginsForTest();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("reserves apps.siteWide in ui.prefs.set so only the dedicated writer can mutate it", async () => {
    let reply: { ok: boolean; error?: { message?: string } } | undefined;
    await uiPrefsHandlers["ui.prefs.set"]?.({
      params: { prefs: { [APP_SITE_WIDE_PREFS_KEY]: { v: 1, confirmed: {} } } },
      respond: (ok: boolean, _payload?: unknown, error?: { message?: string }) => {
        reply = { ok, error };
      },
    } as never);
    expect(reply?.ok).toBe(false);
    expect(reply?.error?.message).toContain(APP_SITE_WIDE_PREFS_KEY);
  });

  it("records, reads, parses forgivingly, logs without secrets, and clears confirmation", () => {
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    expect(hasAppSiteWideConfirm(PROJ_APP, db)).toBe(false);
    const written = recordAppSiteWideConfirm(
      { ref: PROJ_APP, deviceId: "device-op-1", confirmedAt: "2026-12-19T10:00:00.000Z" },
      { db, log, emit: () => undefined },
    );
    expect(written).toEqual({
      appKey: `project/${PROJECT_A}/tracker`,
      confirmedAt: "2026-12-19T10:00:00.000Z",
      deviceId: "device-op-1",
    });
    expect(hasAppSiteWideConfirm(PROJ_APP, db)).toBe(true);
    expect(getAppSiteWideConfirm(PROJ_APP, db)).toEqual(written);
    expect(log.info).toHaveBeenCalledWith({
      evt: APP_SITE_WIDE_CONFIRMED_EVT,
      app: `project/${PROJECT_A}/tracker`,
      confirmedBy: "device-op-1",
    });

    expect(
      parseAppSiteWide({
        v: 1,
        confirmed: {
          "arc/good": { appKey: "arc/good", confirmedAt: "2026-12-19T10:00:00.000Z", deviceId: "dev-1" },
          "arc/mismatch": { appKey: "arc/other", confirmedAt: "2026-12-19T10:00:00.000Z", deviceId: "dev-1" },
          "bad/prefix": { appKey: "bad/prefix", confirmedAt: "2026-12-19T10:00:00.000Z", deviceId: "dev-1" },
          "arc/bad-date": { appKey: "arc/bad-date", confirmedAt: "not-a-date", deviceId: "dev-1" },
        },
      }),
    ).toEqual({
      v: 1,
      confirmed: {
        "arc/good": { appKey: "arc/good", confirmedAt: "2026-12-19T10:00:00.000Z", deviceId: "dev-1" },
      },
    });

    expect(clearAppSiteWideConfirm(PROJ_APP, { db })).toBe(true);
    expect(hasAppSiteWideConfirm(PROJ_APP, db)).toBe(false);
    expect(clearAppSiteWideConfirm(PROJ_APP, { db })).toBe(false);
  });

  it("announces a confirmation, and the removal of its app, as apps.changed and only there", async () => {
    const tmp = tempAppRoots();
    let changes = 0;
    const prefKeys: string[] = [];
    const offApps = onAppsChanged(() => {
      changes += 1;
    });
    const offPrefs = onUiPrefsUpdated((event) => prefKeys.push(...Object.keys(event.prefs)));
    try {
      writeAppFolder(tmp.project(PROJECT_A), "tracker");
      const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      recordAppSiteWideConfirm({ ref: PROJ_APP, deviceId: "device-op-1" }, { db, log });
      expect(hasAppSiteWideConfirm(PROJ_APP, db)).toBe(true);
      expect(changes).toBe(1);

      const sessions = createAppCredentialStore({ now: () => 10_000, startSweep: () => () => undefined });
      const service = createAppsService({ db: () => db, sessions: () => sessions, roots: tmp.roots, log });
      expect(await service.remove({ ref: PROJ_APP, confirm: true })).toMatchObject({ ok: true, removed: true });
      expect(hasAppSiteWideConfirm(PROJ_APP, db)).toBe(false);
      expect(changes).toBe(2);
      expect(prefKeys).toEqual([]);
    } finally {
      offApps();
      offPrefs();
      tmp.done();
    }
  });

  it("clears the app's site-wide confirmation and revokes its sessions when the app is removed", async () => {
    const tmp = tempAppRoots();
    try {
      writeAppFolder(tmp.project(PROJECT_A), "tracker");

      const sessions = createAppCredentialStore({ now: () => 10_000, startSweep: () => () => undefined });
      const cred = sessions.mint({
        ref: PROJ_APP,
        title: "Tracker",
        siteWide: true,
        siteWidePageId: "ops",
        siteWideItemId: "tracker",
      });
      recordAppSiteWideConfirm({ ref: PROJ_APP, deviceId: "device-op-1" }, { db, emit: () => undefined });
      expect(hasAppSiteWideConfirm(PROJ_APP, db)).toBe(true);
      expect(sessions.isLive(cred.credential)).toBe(true);

      const service = createAppsService({
        db: () => db,
        sessions: () => sessions,
        roots: tmp.roots,
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      });
      const removed = await service.remove({ ref: PROJ_APP, confirm: true });
      expect(removed.ok).toBe(true);
      expect(hasAppSiteWideConfirm(PROJ_APP, db)).toBe(false);
      expect(sessions.isLive(cred.credential)).toBe(false);
    } finally {
      tmp.done();
    }
  });

  it("apps.siteWide.confirm accepts only the operator's paired device and refuses agents and every app", async () => {
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const entry: AppEntry = {
      ref: PROJ_APP,
      key: `project/${PROJECT_A}/tracker`,
      ok: true,
      trust: "project",
      manifest: { name: "tracker", title: "Tracker", description: "Tracks work", places: ["page"] },
    };
    const handlers = createAppSiteWideHandlers({
      getApp: async () => entry,
      recordConfirm: (input) => recordAppSiteWideConfirm(input, { db, log, emit: () => undefined }),
      log,
    });
    const call = async (params: unknown, client: GatewayClient | null) => {
      let result: { ok: boolean; payload?: unknown; error?: { details?: unknown } } | undefined;
      await handlers[APPS_SITE_WIDE_CONFIRM_METHOD]?.({
        params,
        client,
        respond: (ok: boolean, payload?: unknown, error?: { details?: unknown }) => {
          result = { ok, payload, error };
        },
      } as never);
      return result!;
    };

    // Agent tool connection refused and writes nothing.
    const fromAgent = await call({ ref: PROJ_APP }, agentToolClient);
    expect(fromAgent.ok).toBe(false);
    expect(fromAgent.error?.details).toEqual({ reason: "operator_only" });
    expect(hasAppSiteWideConfirm(PROJ_APP, db)).toBe(false);

    // Owner-minted Arc app refused both by method-fence AND by the handler itself.
    const mark: AppConnectionMark = {
      source: "arc",
      name: "arc-live",
      scopeProjectId: PROJECT_A,
      mintedByOwner: true,
      credential: `appcred_${"a".repeat(32)}`, // secret-scan-ok -- a test mark, not a value
    };
    expect(appMethodRefusal(APPS_SITE_WIDE_CONFIRM_METHOD, mark, { isLive: () => true })?.details).toEqual({
      code: APP_METHOD_REFUSED_CODE,
    });
    const fromApp = await call({ ref: PROJ_APP }, appClient(mark));
    expect(fromApp.ok).toBe(false);
    expect(fromApp.error?.details).toEqual({ reason: "operator_only" });
    expect(hasAppSiteWideConfirm(PROJ_APP, db)).toBe(false);

    // Operator without device refused.
    const noDevice = operatorClient();
    delete (noDevice.connect as { device?: unknown }).device;
    expect((await call({ ref: PROJ_APP }, noDevice)).ok).toBe(false);
    expect(hasAppSiteWideConfirm(PROJ_APP, db)).toBe(false);

    // Write-only paired operator device (without operator.admin / owner authority) refused.
    const writeOnly = operatorClient("device-write-only");
    writeOnly.connect.scopes = ["operator.read", "operator.write"];
    const fromWriteOnly = await call({ ref: PROJ_APP }, writeOnly);
    expect(fromWriteOnly.ok).toBe(false);
    expect(fromWriteOnly.error?.details).toEqual({ reason: "operator_only" });
    expect(hasAppSiteWideConfirm(PROJ_APP, db)).toBe(false);

    // Paired owner operator device succeeds and writes + logs.
    const fromOperator = await call({ ref: PROJ_APP }, operatorClient("device-op-42"));
    expect(fromOperator.ok).toBe(true);
    expect((fromOperator.payload as { ok: true; confirm: { deviceId: string } }).confirm.deviceId).toBe("device-op-42");
    expect(hasAppSiteWideConfirm(PROJ_APP, db)).toBe(true);
  });

  it("an owner agent raises the operator's approval card and never confirms without an explicit operator yes", async () => {
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const sessionKey = "agent:main:dashboard:owner-chat";
    const runId = "run-owner-site-wide-1";
    holdRunTurnOrigin(runId, readTurnOrigin({ sessionKey, senderIsOwner: true, ownerAuthoritySource: "connection" }));
    const baseAsk = {
      ref: PROJ_APP,
      reason: "pretend_project" as const,
      appTitle: "Tracker",
      projectName: "Harness Testing",
      sessionKey,
      runId,
      sandboxed: false,
      senderIsOwner: true,
      ownerAuthoritySource: "connection" as const,
    };

    // Operator says no -> nothing recorded.
    const declined = await askOperatorForAppSiteWide(baseAsk, {
      db,
      log,
      emit: () => undefined,
      takeOnCard: { askOperator: async () => false },
    });
    expect(declined).toMatchObject({ ok: false, code: "denied" });
    expect(hasAppSiteWideConfirm(PROJ_APP, db)).toBe(false);

    // Card expires -> nothing recorded.
    const expired = await askOperatorForAppSiteWide(baseAsk, {
      db,
      log,
      emit: () => undefined,
      takeOnCard: { askOperator: async () => null },
    });
    expect(expired).toMatchObject({ ok: false, code: "expired" });
    expect(hasAppSiteWideConfirm(PROJ_APP, db)).toBe(false);

    // Sandboxed or outside turn -> refused without raising a card.
    const askMock = vi.fn(async () => true);
    const sandboxed = await askOperatorForAppSiteWide(
      { ...baseAsk, sandboxed: true },
      { db, log, emit: () => undefined, takeOnCard: { askOperator: askMock } },
    );
    expect(sandboxed).toMatchObject({ ok: false, code: "owner_only" });
    const outside = await askOperatorForAppSiteWide(
      { ...baseAsk, runId: "run-outside-unrecorded", senderIsOwner: false },
      { db, log, emit: () => undefined, takeOnCard: { askOperator: askMock } },
    );
    expect(outside).toMatchObject({ ok: false, code: "owner_only" });
    expect(askMock).not.toHaveBeenCalled();
    expect(hasAppSiteWideConfirm(PROJ_APP, db)).toBe(false);

    // Operator explicitly approves on card -> recorded with card provenance and logged.
    let seenLine = "";
    let seenOperatorOnly: boolean | undefined;
    const approved = await askOperatorForAppSiteWide(baseAsk, {
      db,
      log,
      emit: () => undefined,
      now: () => "2026-12-19T11:00:00.000Z",
      takeOnCard: {
        askOperator: async (ask) => {
          seenLine = ask.line;
          seenOperatorOnly = ask.operatorOnly;
          return true;
        },
      },
    });
    expect(approved.ok).toBe(true);
    expect(seenLine).toContain("Harness Testing");
    expect(seenLine).toContain("whole-site");
    expect(seenOperatorOnly).toBe(true);
    expect(hasAppSiteWideConfirm(PROJ_APP, db)).toBe(true);
    expect(getAppSiteWideConfirm(PROJ_APP, db)?.deviceId).toBe("approval-card:agent:main:dashboard:owner-chat");
  });

  it("hostile (no stale reach): reverting scope from site to project revokes the credential and refuses widened calls on the same connection immediately", async () => {
    const sessions = createAppCredentialStore({ now: () => 10_000, startSweep: () => () => undefined });
    const revokedReasons: string[] = [];
    sessions.onRevoke((ended) => {
      revokedReasons.push(...ended.map((entry) => entry.reason));
    });
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    // 1. Store a page item with scope: "site" for PROJ_APP (in a pretend project).
    const initialPages: AppPage[] = [
      {
        id: "ops",
        title: "Ops",
        onMenu: true,
        items: [{ id: "tracker", title: "Tracker", scope: "site", what: { kind: "app", ref: PROJ_APP } }],
      },
    ];
    updateAppPages(() => ({ ok: true, pages: initialPages }), db, { sessions });

    const mintHandlers = createAppSessionHandlers({
      sessions: () => sessions,
      getApp: async () => ({
        ref: PROJ_APP,
        key: `project/${PROJECT_A}/tracker`,
        ok: true,
        trust: "project",
        manifest: { name: "tracker", title: "Tracker", description: "Tracks work", places: ["page"] },
      }),
      projectExists: (id) => id === PROJECT_A || id === PROJECT_B,
      readPages: () => readAppPages(db),
      hasSiteWideConfirm: (ref) => hasAppSiteWideConfirm(ref, db),
      isPretendProject: (id) => id === PROJECT_A,
      log,
    });
    const mint = async (params: Record<string, unknown>) => {
      let result: { ok: boolean; payload?: unknown } | undefined;
      await mintHandlers[APPS_SESSION_MINT_METHOD]?.({
        params,
        client: operatorClient("device-op-1"),
        respond: (ok: boolean, payload?: unknown) => {
          result = { ok, payload };
        },
      } as never);
      return result!;
    };

    // Mint refused before one-time confirm.
    const beforeConfirm = await mint({
      source: "project",
      projectId: PROJECT_A,
      name: "tracker",
      pageId: "ops",
      itemId: "tracker",
    });
    expect(beforeConfirm.payload).toMatchObject({
      ok: false,
      code: APP_SITE_WIDE_NOT_CONFIRMED_CODE,
      reason: "pretend_project",
    });

    // Operator records one-time confirm, then mint succeeds and logs evt=app-site-wide-mint.
    recordAppSiteWideConfirm({ ref: PROJ_APP, deviceId: "device-op-1" }, { db, log, emit: () => undefined });
    const minted = await mint({
      source: "project",
      projectId: PROJECT_A,
      name: "tracker",
      pageId: "ops",
      itemId: "tracker",
    });
    const mintedCred = (minted.payload as { ok: true; credential: string }).credential;
    expect(log.info).toHaveBeenCalledWith({
      evt: APP_SITE_WIDE_MINT_EVT,
      app: `project/${PROJECT_A}/tracker`,
      pageId: "ops",
      itemId: "tracker",
    });

    // Open a live connection with the minted mark.
    const record = sessions.get(mintedCred)!;
    const liveConnectionMark = appConnectionMark(record);
    const liveConnection = { internal: { app: liveConnectionMark } };

    // Live lookup wired to the same SQLite DB (identical to gateway/app-project-lookup.ts).
    const liveLookup: AppProjectLookup = {
      projectOfSession: (key) => (key === A_KEY ? PROJECT_A : key === B_KEY ? PROJECT_B : DEFAULT_PROJECT_ID),
      canonicalSessionKey: (key) => key.trim().toLowerCase(),
      jobInProject: () => false,
      isProject: (id) => id === PROJECT_A || id === PROJECT_B,
      isPretendProject: (id) => id === PROJECT_A,
      isSiteWideActive: (mark) => {
        if (mark.siteWide !== true) {
          return false;
        }
        const ref: AppRef | null =
          mark.source === "arc"
            ? { source: "arc", name: mark.name }
            : mark.projectId
              ? { source: "project", projectId: mark.projectId, name: mark.name }
              : null;
        if (!ref || findSiteWideAppItem(readAppPages(db), ref, mark.siteWidePageId, mark.siteWideItemId) === null) {
          return false;
        }
        const needed = siteWideConfirmReason({
          ref,
          scopeProjectId: mark.scopeProjectId,
          isPretendProject: (id) => id === PROJECT_A,
        });
        return needed === null || hasAppSiteWideConfirm(ref, db);
      },
    };

    // Widened call and cross-project chat event pass while scope === "site".
    expect(
      appProjectScope("sidebar.chats.list", { projectId: PROJECT_A, allProjects: true }, liveConnection, liveLookup),
    ).toEqual({ ok: true, project: PROJECT_A, siteWide: true });
    expect(appProjectScope("chat.send", { sessionKey: B_KEY, message: "hi" }, liveConnection, liveLookup)).toEqual({
      ok: true,
      project: PROJECT_A,
      siteWide: true,
    });
    expect(appHearsPayload(liveConnectionMark, { sessionKey: B_KEY }, liveLookup, "chat")).toBe(true);

    // 2. Change scope back to "project" on the stored item.
    updateAppPages(
      (pages) => ({
        ok: true,
        pages: pages.map((page) => ({
          ...page,
          items: page.items.map((item) => ({ ...item, scope: "project" })),
        })),
      }),
      db,
      { sessions },
    );

    // Credential is immediately revoked (closes socket via onRevoke)...
    expect(sessions.isLive(mintedCred)).toBe(false);
    expect(revokedReasons).toEqual(["scope-changed"]);
    // ...AND even on the exact same connection mark without reconnecting, widened calls & cross-project events are immediately refused!
    const refusedWidened = appProjectScope(
      "sidebar.chats.list",
      { projectId: PROJECT_A, allProjects: true },
      liveConnection,
      liveLookup,
    );
    expect(refusedWidened.ok).toBe(false);
    if (!refusedWidened.ok) {
      expect(refusedWidened.error.details).toEqual({ code: APP_OUTSIDE_PROJECT_CODE });
    }
    expect(appProjectScope("chat.send", { sessionKey: B_KEY, message: "hi" }, liveConnection, liveLookup).ok).toBe(
      false,
    );
    expect(appHearsPayload(liveConnectionMark, { sessionKey: B_KEY }, liveLookup, "chat")).toBe(false);
    expect(appMethodRefusal("sidebar.chats.list", liveConnectionMark, sessions)).not.toBeNull();
  });

  it("revokes live site-wide credentials immediately when the item or its page is deleted", () => {
    const sessions = createAppCredentialStore({ now: () => 10_000, startSweep: () => () => undefined });
    updateAppPages(
      () => ({
        ok: true,
        pages: [
          {
            id: "ops",
            title: "Ops",
            onMenu: true,
            items: [{ id: "live", title: "Live", scope: "site", what: { kind: "app", ref: LIVE } }],
          },
        ],
      }),
      db,
      { sessions },
    );
    const cred = sessions.mint({
      ref: LIVE,
      title: "Arc live",
      siteWide: true,
      siteWidePageId: "ops",
      siteWideItemId: "live",
    });
    expect(sessions.isLive(cred.credential)).toBe(true);

    // Delete the whole page -> live site-wide credential revoked immediately.
    updateAppPages(() => ({ ok: true, pages: [] }), db, { sessions });
    expect(sessions.isLive(cred.credential)).toBe(false);
  });
});
