import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setProcessPlayerOneAuthServiceForTest } from "../gateway/player-one-auth-process.js";
import type { PlayerOneAuthService } from "../gateway/player-one-auth-service.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
import { MOVE_CODE_PREFIX, type ImportStatusResponse } from "./full-contracts.js";
import { registerBackupGatewayMethods, type GatewayApi } from "./gateway.js";
import type { EntityDiff } from "./import-types.js";
import { SECRET_SENTINEL } from "./redact.js";
import { createImport, updateImportStatus } from "./registry.js";
import {
  MAX_KEPT_ITEMS_STORED,
  appendUnwrittenLeftOut,
  emptyFullRestoreLeftOut,
  hasFullRestoreLeftOut,
  resolveFullRestoreLeftOut,
} from "./restore-kept-items.js";
import { patchRestoreState, redactImportStatusForPlatformCaller } from "./restore-state.js";

const NO_LIVE = {
  isEngramWorkspace: () => false,
  liveWorkspaceName: () => null,
  hasApplier: () => true,
};

function diffItem(overrides: Partial<EntityDiff> & Pick<EntityDiff, "type" | "id" | "name">): EntityDiff {
  return { action: "collision", ...overrides };
}

describe("resolveFullRestoreLeftOut", () => {
  it("groups Engram and its workspace together as 'Engram' and 'its workspace' regardless of plan order", () => {
    const result = resolveFullRestoreLeftOut({
      entities: [
        { sourceKey: "workspace:src-engram-ws", targetId: "tgt-engram-ws", operation: "keep" },
        { sourceKey: "agent:main", targetId: "main", operation: "overwrite" },
        { sourceKey: "agent:engram", targetId: "engram", operation: "keep" },
        { sourceKey: "instance:instance", targetId: "instance", operation: "create" },
      ],
      diff: [
        diffItem({ type: "workspace", id: "src-engram-ws", name: "engram" }),
        diffItem({ type: "agent", id: "engram", name: "Engram from source" }),
      ],
      lookups: {
        ...NO_LIVE,
        isEngramWorkspace: (id) => id === "tgt-engram-ws",
      },
    });
    expect(result).toEqual({
      engram: { names: ["Engram", "its workspace"], total: 2 },
      collidingChats: { names: [], total: 0 },
      alreadyHere: { names: [], total: 0 },
      missingDep: { names: [], total: 0 },
      other: { items: [], total: 0 },
    });
    expect(hasFullRestoreLeftOut(result)).toBe(true);
    expect(hasFullRestoreLeftOut(emptyFullRestoreLeftOut())).toBe(false);
  });

  it("names Engram alone or Engram's workspace alone cleanly", () => {
    expect(
      resolveFullRestoreLeftOut({
        entities: [{ sourceKey: "agent:engram", targetId: "engram", operation: "keep" }],
        diff: [diffItem({ type: "agent", id: "engram", name: "engram" })],
        lookups: NO_LIVE,
      }).engram,
    ).toEqual({ names: ["Engram"], total: 1 });

    expect(
      resolveFullRestoreLeftOut({
        entities: [{ sourceKey: "workspace:src-engram-ws", targetId: "tgt-engram-ws", operation: "keep" }],
        diff: [diffItem({ type: "workspace", id: "src-engram-ws", name: "src-engram-ws" })],
        lookups: { ...NO_LIVE, isEngramWorkspace: (id) => id === "tgt-engram-ws" },
      }).engram,
    ).toEqual({ names: ["Engram's workspace"], total: 1 });
  });

  it("keeps colliding chats apart from other kept items and uses backup chat titles, never raw session keys", () => {
    const withTitle = resolveFullRestoreLeftOut({
      entities: [
        { sourceKey: "agent:engram", targetId: "engram", operation: "keep" },
        { sourceKey: "workspace:src-engram-ws", targetId: "tgt-engram-ws", operation: "keep" },
        { sourceKey: "chat:agent:main:aa:welcome", targetId: "agent:main:aa:welcome", operation: "keep" },
        { sourceKey: "workspace:ws-shared", targetId: "ws-shared", operation: "keep" },
      ],
      diff: [
        diffItem({ type: "agent", id: "engram", name: "Engram" }),
        diffItem({ type: "workspace", id: "src-engram-ws", name: "engram" }),
        diffItem({
          type: "chat",
          id: "agent:main:aa:welcome",
          name: "Welcome chat",
          chatTitle: "Welcome chat",
        }),
        diffItem({ type: "workspace", id: "ws-shared", name: "Shared workspace" }),
      ],
      lookups: { ...NO_LIVE, isEngramWorkspace: (id) => id === "tgt-engram-ws" },
    });
    expect(withTitle.engram).toEqual({ names: ["Engram", "its workspace"], total: 2 });
    expect(withTitle.collidingChats).toEqual({ names: ["Welcome chat"], total: 1 });
    expect(withTitle.alreadyHere).toEqual({ names: ["Shared workspace"], total: 1 });

    const untitled = resolveFullRestoreLeftOut({
      entities: [
        { sourceKey: "chat:agent:main:aa:onboarding", targetId: "agent:main:aa:onboarding", operation: "keep" },
      ],
      diff: [
        diffItem({ type: "chat", id: "agent:main:aa:onboarding", name: "agent:main:aa:onboarding", chatTitle: null }),
      ],
      lookups: NO_LIVE,
    });
    expect(untitled.collidingChats).toEqual({ names: ["a chat"], total: 1 });
    expect(untitled.alreadyHere).toEqual({ names: [], total: 0 });
  });

  it("never classifies skip under alreadyHere and accounts for every kind in one backup", () => {
    // 10 non-instance items in the backup:
    //   2 restored (main, studio)
    //   2 engram (agent:engram, workspace:src-engram-ws)
    //   1 alreadyHere (colliding chat)
    //   1 missingDep (job skipped for missing dependency)
    //   4 other: unwritable agent id, preview itemProblem with reason, entity with no applier, applier wrote=false
    const entities = [
      { sourceKey: "agent:main", targetId: "main", operation: "overwrite" },
      { sourceKey: "workspace:studio", targetId: "studio", operation: "create" },
      { sourceKey: "agent:engram", targetId: "engram", operation: "keep" },
      { sourceKey: "workspace:src-engram-ws", targetId: "tgt-engram-ws", operation: "keep" },
      { sourceKey: "chat:agent:main:main", targetId: "agent:main:main", operation: "keep" },
      { sourceKey: "job:nightly", targetId: "nightly", operation: "skip" },
      { sourceKey: "agent:Bad/Id", targetId: "Bad/Id", operation: "skip" },
      { sourceKey: "legacyThing:old-1", targetId: "old-1", operation: "create" },
      { sourceKey: "systemNote:orphan-note", targetId: "orphan-note", operation: "create" },
      { sourceKey: "instance:instance", targetId: "instance", operation: "create" },
    ];
    const diff: EntityDiff[] = [
      diffItem({ type: "agent", id: "main", name: "Main" }),
      diffItem({ type: "workspace", id: "studio", name: "Studio", action: "new" }),
      diffItem({ type: "agent", id: "engram", name: "Engram" }),
      diffItem({ type: "workspace", id: "src-engram-ws", name: "engram" }),
      diffItem({ type: "chat", id: "agent:main:main", name: "Asking chat", chatTitle: "Asking chat" }),
      diffItem({ type: "job", id: "nightly", name: "Nightly sync", action: "missing_dep", missing: ["agent:gone"] }),
      diffItem({ type: "agent", id: "Bad/Id", name: "Bad Agent", action: "new" }),
      diffItem({ type: "legacyThing" as EntityDiff["type"], id: "old-1", name: "Legacy item", action: "new" }),
      diffItem({ type: "systemNote", id: "orphan-note", name: "Orphan skill note", action: "new" }),
    ];
    const itemProblems = [
      {
        type: "skill" as const,
        id: "broken-skill",
        name: "Broken skill",
        problem: "missing_file" as const,
      },
      {
        type: "instance" as const,
        id: "instance",
        name: "This instance",
        problem: "checksum_mismatch" as const,
      },
    ];

    const planned = resolveFullRestoreLeftOut({
      entities,
      diff,
      itemProblems,
      lookups: {
        ...NO_LIVE,
        isEngramWorkspace: (id) => id === "tgt-engram-ws",
        hasApplier: (type) => type !== "legacyThing",
      },
    });
    const afterApply = appendUnwrittenLeftOut(planned, ["systemNote:orphan-note"], diff, NO_LIVE);

    expect(afterApply).toEqual({
      engram: { names: ["Engram", "its workspace"], total: 2 },
      collidingChats: { names: ["Asking chat"], total: 1 },
      alreadyHere: { names: [], total: 0 },
      missingDep: { names: ["Nightly sync"], total: 1 },
      other: {
        items: [
          { name: "Bad Agent" },
          { name: "Legacy item" },
          { name: "Broken skill", problem: "missing_file" },
          { name: "Orphan skill note" },
        ],
        total: 4,
      },
    });
    const restoredCount = 2;
    const inBackup = 10;
    const accounted =
      restoredCount +
      afterApply.engram.total +
      (afterApply.collidingChats?.total ?? 0) +
      afterApply.alreadyHere.total +
      afterApply.missingDep.total +
      afterApply.other.total;
    expect(accounted).toBe(inBackup);
  });

  it("never falls back to raw ids for non-chat entities and ignores the instance entity", () => {
    const result = resolveFullRestoreLeftOut({
      entities: [
        { sourceKey: "workspace:ws-uuid-123", targetId: "ws-uuid-123", operation: "keep" },
        { sourceKey: "agent:bad-id!", targetId: "bad-id!", operation: "skip" },
        { sourceKey: "instance:instance", targetId: "instance", operation: "keep" },
      ],
      diff: [
        diffItem({ type: "workspace", id: "ws-uuid-123", name: "ws-uuid-123" }),
        diffItem({ type: "agent", id: "bad-id!", name: "   " }),
      ],
      lookups: NO_LIVE,
    });
    expect(result).toEqual({
      engram: { names: [], total: 0 },
      collidingChats: { names: [], total: 0 },
      alreadyHere: { names: ["a workspace"], total: 1 },
      missingDep: { names: [], total: 0 },
      other: { items: [{ name: "an agent" }], total: 1 },
    });
  });

  it("scrubs move codes, file tokens and control characters from archive names and caps stored entries per group", () => {
    const moveCode = `${MOVE_CODE_PREFIX}secretcode999`;
    const entities = [
      { sourceKey: "chat:agent:main:secret", targetId: "agent:main:secret", operation: "keep" },
      ...Array.from({ length: MAX_KEPT_ITEMS_STORED + 9 }, (_, i) => ({
        sourceKey: `chat:agent:main:c-${i}`,
        targetId: `agent:main:c-${i}`,
        operation: "keep",
      })),
    ];
    const diff = [
      diffItem({
        type: "chat",
        id: "agent:main:secret",
        name: `Code ${moveCode}\u202E /__files__/tok123`,
        chatTitle: `Code ${moveCode}\u202E /__files__/tok123`,
      }),
      ...Array.from({ length: MAX_KEPT_ITEMS_STORED + 9 }, (_, i) =>
        diffItem({ type: "chat", id: `agent:main:c-${i}`, name: `Chat ${i}`, chatTitle: `Chat ${i}` }),
      ),
    ];
    const result = resolveFullRestoreLeftOut({ entities, diff, lookups: NO_LIVE });
    expect(result.collidingChats?.total).toBe(MAX_KEPT_ITEMS_STORED + 10);
    expect(result.collidingChats?.names).toHaveLength(MAX_KEPT_ITEMS_STORED);
    expect(result.collidingChats?.names[0]).toBe(`Code ${SECRET_SENTINEL} /__files__/${SECRET_SENTINEL}`);
  });
});

describe("redactImportStatusForPlatformCaller and backup.import.status", () => {
  let tmp: string;
  let savedStateDir: string | undefined;
  let savedHome: string | undefined;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "backup-import-status-sw-"));
    savedStateDir = process.env.PLAYER_ONE_STATE_DIR;
    savedHome = process.env.PLAYER_ONE_HOME;
    process.env.PLAYER_ONE_STATE_DIR = join(tmp, "state");
    process.env.PLAYER_ONE_HOME = join(tmp, "home");
    setOrchestrationDbPathForTests(join(tmp, "orchestration.db"));
    setPlayerOneDbPathForTests(join(tmp, "1p.db"));
  });

  afterEach(() => {
    setProcessPlayerOneAuthServiceForTest(undefined);
    closeOrchestrationDb();
    closePlayerOneDb();
    setOrchestrationDbPathForTests(null);
    setPlayerOneDbPathForTests(null);
    if (savedStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = savedStateDir;
    }
    if (savedHome === undefined) {
      delete process.env.PLAYER_ONE_HOME;
    } else {
      process.env.PLAYER_ONE_HOME = savedHome;
    }
    rmSync(tmp, { recursive: true, force: true });
  });

  it("redacts restore-added display-name fields for a platform caller while keeping them for a signed-in admin", async () => {
    setProcessPlayerOneAuthServiceForTest({
      getUserByDeviceId: (deviceId: string) =>
        deviceId === "admin-browser"
          ? {
              id: "admin-1",
              username: "admin",
              role: "admin",
              createdAt: "2026-01-01T00:00:00.000Z",
              isSeedUser: true,
            }
          : null,
    } as unknown as PlayerOneAuthService);

    const handlers = new Map<string, Parameters<GatewayApi["registerGatewayMethod"]>[1]>();
    const api: GatewayApi = {
      registerGatewayMethod(name, handler) {
        handlers.set(name, handler);
      },
    };
    registerBackupGatewayMethods(api, { platformVersion: "4.1.1" });
    const handler = handlers.get("backup.import.status");
    if (!handler) {
      throw new Error("backup.import.status handler not registered");
    }

    const id = "impstatussw1";
    createImport(id, "operator");
    updateImportStatus(id, "applied", {
      error: "Go live could not switch on everything: scheduled task \u201CMorning summary\u201D: store busy",
    });
    patchRestoreState(id, {
      phase: "done",
      hold: {
        importId: id,
        createdAt: "2026-12-25T10:00:00.000Z",
        releasedAt: "2026-12-25T10:05:00.000Z",
        items: [
          { kind: "scheduledTask", id: "t1", name: "Morning summary" },
          { kind: "flowTrigger", flowId: "ws::daily", name: "Daily flow", subscriptionIds: ["sched"] },
          { kind: "webhook", id: "w1", name: "GitHub deploys" },
          { kind: "phoneLine", id: "line-1", name: "Support line" },
          { kind: "hostedApp", id: "app-1", name: "Shop" },
          { kind: "installedCode", store: "plugins", name: "acme" },
          { kind: "secretProvider", name: "vault-cli" },
        ],
        failed: ["scheduled task \u201CMorning summary\u201D: store busy"],
      },
      notRestored: {
        engram: { names: ["Engram", "its workspace"], total: 2 },
        collidingChats: { names: ["Private Planning Chat"], total: 1 },
        alreadyHere: { names: ["Team Workspace"], total: 1 },
        missingDep: { names: ["Weekly digest"], total: 1 },
        other: { items: [{ name: "Broken skill", problem: "missing_file" }], total: 1 },
      },
    });

    type GatewayClient = NonNullable<Parameters<Parameters<GatewayApi["registerGatewayMethod"]>[1]>[0]["client"]>;
    const invokeStatus = async (client?: GatewayClient) => {
      const received: {
        answered: boolean;
        ok: boolean;
        payload?: unknown;
        error?: { code: string; message: string };
      } = { answered: false, ok: false };
      await handler({
        params: { importId: id },
        client,
        respond: (ok, payload, error) => {
          received.answered = true;
          received.ok = ok;
          received.payload = payload;
          received.error = error;
        },
      });
      expect(received.answered).toBe(true);
      return received;
    };

    const adminClient: GatewayClient = {
      connect: { scopes: ["operator.admin"], device: { id: "admin-browser" } },
    };
    const operatorResponse = await invokeStatus(adminClient);
    expect(operatorResponse.ok).toBe(true);
    const operatorPayload = operatorResponse.payload as ImportStatusResponse;

    const softwarePayload = redactImportStatusForPlatformCaller(operatorPayload);
    expect(softwarePayload.notRestored).toBeUndefined();
    expect(softwarePayload.hold?.failed).toBeUndefined();
    expect(softwarePayload.hold?.items).toEqual([
      { kind: "scheduledTask", id: "t1" },
      { kind: "flowTrigger", flowId: "ws::daily", subscriptionIds: ["sched"] },
      { kind: "webhook", id: "w1" },
      { kind: "phoneLine", id: "line-1" },
      { kind: "hostedApp", id: "app-1" },
      { kind: "installedCode", store: "plugins", name: "acme" },
      { kind: "secretProvider", name: "vault-cli" },
    ]);
    expect(softwarePayload.error).toBe("Go live could not switch on everything.");

    expect(operatorPayload.notRestored?.collidingChats).toEqual({ names: ["Private Planning Chat"], total: 1 });
    expect(operatorPayload.hold?.failed).toEqual(["scheduled task \u201CMorning summary\u201D: store busy"]);
    expect(operatorPayload.hold?.items[0]).toEqual({ kind: "scheduledTask", id: "t1", name: "Morning summary" });
    expect(operatorPayload.error).toContain("Morning summary");

    const platformResponse = await invokeStatus({
      ...adminClient,
      internal: {
        platformCaller: {
          actor: "product:fold",
          expiresAtMs: () => Date.now() + 60_000,
          checkMethod: async () => ({ ok: true as const }),
          end: () => {},
        },
      },
    });
    if (platformResponse.ok) {
      expect(platformResponse.payload).toEqual(softwarePayload);
    } else {
      expect(platformResponse.payload).toBeUndefined();
      expect(platformResponse.error?.code).toBe("browser_operator_required");
    }
  });
});
