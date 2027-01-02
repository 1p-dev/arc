import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Value } from "@sinclair/typebox/value";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ONBOARDING_SESSION_KEY } from "../platform/onboarding-constants.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { patchUiPrefs, readUiPrefs } from "../ui-prefs/store.js";
import { ADMIN_SCOPE, READ_SCOPE } from "./method-scopes.js";
import { setProcessPlayerOneAuthServiceForTest } from "./player-one-auth-process.js";
import type { PlayerOneAuthService, PlayerOneAuthUser } from "./player-one-auth-service.js";
import { SnapshotSchema } from "./protocol/schema/snapshot.js";
import type { GatewayClient } from "./server-methods/types.js";
import { isStarRequestOwner, recordStarRequestAnswer, STAR_REQUEST_PREFS_KEY } from "./star-request.js";

const CHAT_KEY = "agent:main:webchat:6f0c2d5e";
const OWNER_USER: PlayerOneAuthUser = {
  id: "seed-user",
  username: "owner",
  role: "admin",
  isSeedUser: true,
  createdAt: "2026-12-01T10:00:00.000Z",
};
const SECOND_USER: PlayerOneAuthUser = {
  id: "user-2",
  username: "teammate",
  role: "user",
  isSeedUser: false,
  createdAt: "2026-12-02T10:00:00.000Z",
};
const CO_ADMIN: PlayerOneAuthUser = {
  id: "admin-2",
  username: "coadmin",
  role: "admin",
  isSeedUser: false,
  createdAt: "2026-12-03T10:00:00.000Z",
};

let directory = "";

function makeClient(opts: {
  connId: string;
  deviceId?: string;
  clientId?: string;
  role?: "operator" | "node";
  scopes?: string[];
  internal?: GatewayClient["internal"];
}): GatewayClient {
  return {
    connId: opts.connId,
    connect: {
      role: opts.role ?? "operator",
      scopes: opts.scopes ?? [ADMIN_SCOPE],
      client: { id: opts.clientId ?? "player-one-control-ui", version: "1.0.0", platform: "web", mode: "ui" },
      ...(opts.deviceId
        ? { device: { id: opts.deviceId, publicKey: "pk", signature: "sig", signedAt: 1, nonce: "n" } }
        : {}),
    } as GatewayClient["connect"],
    ...(opts.internal ? { internal: opts.internal } : {}),
  };
}

function installRoster(users: PlayerOneAuthUser[], deviceToUserId: Record<string, string>) {
  setProcessPlayerOneAuthServiceForTest({
    listUsers: () => users,
    getUser: (id: string) => users.find((user) => user.id === id) ?? null,
    getUserByDeviceId: (deviceId: string) => {
      const id = deviceToUserId[deviceId];
      return id ? (users.find((user) => user.id === id) ?? null) : null;
    },
  } as unknown as PlayerOneAuthService);
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "player-one-star-request-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  vi.stubEnv("PLAYER_ONE_DEPLOY", "compose");
  installRoster([OWNER_USER, SECOND_USER, CO_ADMIN], {
    "dev-owner": OWNER_USER.id,
    "dev-owner-phone": OWNER_USER.id,
    "dev-user": SECOND_USER.id,
    "dev-coadmin": CO_ADMIN.id,
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  setProcessPlayerOneAuthServiceForTest(undefined);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("SnapshotSchema starRequestEligible", () => {
  const baseSnapshot = {
    presence: [],
    health: {},
    stateVersion: { presence: 1, health: 1 },
    uptimeMs: 100,
  };

  it("accepts boolean starRequestEligible and rejects non-boolean values", () => {
    expect(Value.Check(SnapshotSchema, baseSnapshot)).toBe(true);
    expect(Value.Check(SnapshotSchema, { ...baseSnapshot, starRequestEligible: true })).toBe(true);
    expect(Value.Check(SnapshotSchema, { ...baseSnapshot, starRequestEligible: false })).toBe(true);
    expect(Value.Check(SnapshotSchema, { ...baseSnapshot, starRequestEligible: "yes" })).toBe(false);
  });
});

describe("isStarRequestOwner", () => {
  it("allows only the first owner on a self-hosted compose install across their devices", () => {
    expect(isStarRequestOwner(makeClient({ connId: "c1", deviceId: "dev-owner" }))).toBe(true);
    expect(isStarRequestOwner(makeClient({ connId: "c2", deviceId: "dev-owner-phone" }))).toBe(true);
    expect(isStarRequestOwner(makeClient({ connId: "c3", deviceId: "dev-user" }))).toBe(false);
    expect(isStarRequestOwner(makeClient({ connId: "c4", deviceId: "dev-coadmin" }))).toBe(false);
    expect(isStarRequestOwner(makeClient({ connId: "c5" }))).toBe(false);
  });

  it("allows a sole admin when no seed user exists, and refuses ambiguous multi-admin rosters", () => {
    const soleAdmin: PlayerOneAuthUser = { ...CO_ADMIN, id: "sole-admin" };
    installRoster([soleAdmin, SECOND_USER], { "dev-sole": soleAdmin.id, "dev-user": SECOND_USER.id });
    expect(isStarRequestOwner(makeClient({ connId: "c1", deviceId: "dev-sole" }))).toBe(true);
    expect(isStarRequestOwner(makeClient({ connId: "c2", deviceId: "dev-user" }))).toBe(false);

    const otherAdmin: PlayerOneAuthUser = { ...CO_ADMIN, id: "other-admin" };
    installRoster([soleAdmin, otherAdmin], { "dev-sole": soleAdmin.id, "dev-other": otherAdmin.id });
    expect(isStarRequestOwner(makeClient({ connId: "c1", deviceId: "dev-sole" }))).toBe(false);
    expect(isStarRequestOwner(makeClient({ connId: "c2", deviceId: "dev-other" }))).toBe(false);
  });

  it("refuses hosted installs, non-admin scopes, nodes, apps, and software callers", () => {
    const owner = makeClient({ connId: "c1", deviceId: "dev-owner" });
    vi.stubEnv("PLAYER_ONE_DEPLOY", "");
    expect(isStarRequestOwner(owner)).toBe(false);

    vi.stubEnv("PLAYER_ONE_DEPLOY", "compose");
    expect(isStarRequestOwner(makeClient({ connId: "c2", deviceId: "dev-owner", scopes: [READ_SCOPE] }))).toBe(false);
    expect(isStarRequestOwner(makeClient({ connId: "c3", deviceId: "dev-owner", role: "node" }))).toBe(false);
    expect(
      isStarRequestOwner(
        makeClient({
          connId: "c4",
          deviceId: "dev-owner",
          internal: { app: { source: "arc", name: "app", title: "App", mintedByOwner: true } as never },
        }),
      ),
    ).toBe(false);
    expect(
      isStarRequestOwner(
        makeClient({
          connId: "c5",
          deviceId: "dev-owner",
          internal: { platformCaller: { actor: "svc" } as never },
        }),
      ),
    ).toBe(false);
    expect(
      isStarRequestOwner(
        makeClient({
          connId: "c6",
          deviceId: "dev-owner",
          internal: { localRuntimeCapability: { id: "cap" } as never },
        }),
      ),
    ).toBe(false);
  });

  it("allows a direct UI operator on an install without user accounts, while refusing gateway-client and apps", () => {
    installRoster([], {});
    expect(isStarRequestOwner(makeClient({ connId: "c1" }))).toBe(true);
    expect(isStarRequestOwner(makeClient({ connId: "c2", clientId: "gateway-client" }))).toBe(false);
    expect(
      isStarRequestOwner(
        makeClient({
          connId: "c3",
          internal: { app: { source: "arc", name: "app", title: "App", mintedByOwner: true } as never },
        }),
      ),
    ).toBe(false);
  });
});

describe("recordStarRequestAnswer", () => {
  it("counts three finished owner answers, stops at three, and keeps the mark across DB reopen", async () => {
    const owner = makeClient({ connId: "conn-owner", deviceId: "dev-owner" });
    const clients = [owner];

    expect(await recordStarRequestAnswer({ sessionKey: CHAT_KEY, initiatorConnId: "conn-owner" }, clients)).toBe(true);
    expect(readUiPrefs()[STAR_REQUEST_PREFS_KEY]).toEqual({ done: 1 });

    expect(await recordStarRequestAnswer({ sessionKey: CHAT_KEY, initiatorConnId: "conn-owner" }, clients)).toBe(true);
    expect(readUiPrefs()[STAR_REQUEST_PREFS_KEY]).toEqual({ done: 2 });

    expect(await recordStarRequestAnswer({ sessionKey: CHAT_KEY, initiatorConnId: "conn-owner" }, clients)).toBe(true);
    expect(readUiPrefs()[STAR_REQUEST_PREFS_KEY]).toEqual({ done: 3 });

    expect(await recordStarRequestAnswer({ sessionKey: CHAT_KEY, initiatorConnId: "conn-owner" }, clients)).toBe(false);
    expect(readUiPrefs()[STAR_REQUEST_PREFS_KEY]).toEqual({ done: 3 });

    patchUiPrefs({ [STAR_REQUEST_PREFS_KEY]: { dismissed: true } });
    expect(await recordStarRequestAnswer({ sessionKey: CHAT_KEY, initiatorConnId: "conn-owner" }, clients)).toBe(false);

    closePlayerOneDb();
    expect(readUiPrefs()[STAR_REQUEST_PREFS_KEY]).toEqual({ dismissed: true });
  });

  it("counts two concurrent finished answers twice and caps cleanly at three", async () => {
    const owner = makeClient({ connId: "conn-owner", deviceId: "dev-owner" });
    const clients = [owner];

    const firstPair = await Promise.all([
      recordStarRequestAnswer({ sessionKey: CHAT_KEY, initiatorConnId: "conn-owner" }, clients),
      recordStarRequestAnswer({ sessionKey: CHAT_KEY, initiatorConnId: "conn-owner" }, clients),
    ]);
    expect(firstPair).toEqual([true, true]);
    expect(readUiPrefs()[STAR_REQUEST_PREFS_KEY]).toEqual({ done: 2 });

    const secondPair = await Promise.all([
      recordStarRequestAnswer({ sessionKey: CHAT_KEY, initiatorConnId: "conn-owner" }, clients),
      recordStarRequestAnswer({ sessionKey: CHAT_KEY, initiatorConnId: "conn-owner" }, clients),
    ]);
    expect(secondPair.filter(Boolean)).toHaveLength(1);
    expect(readUiPrefs()[STAR_REQUEST_PREFS_KEY]).toEqual({ done: 3 });
  });

  it("never counts Welcome, shared A2A, scheduled, flow, subagent, aborted, disconnected, non-owner, or hosted replies", async () => {
    const owner = makeClient({ connId: "conn-owner", deviceId: "dev-owner" });
    const secondUser = makeClient({ connId: "conn-user", deviceId: "dev-user" });
    const coAdmin = makeClient({ connId: "conn-coadmin", deviceId: "dev-coadmin" });
    const clients = [owner, secondUser, coAdmin];

    const ignored = [
      { sessionKey: ONBOARDING_SESSION_KEY, initiatorConnId: "conn-owner" },
      { sessionKey: "agent:main:a2a:peer-1", initiatorConnId: "conn-owner" },
      { sessionKey: "agent:main:cron:nightly:run:1", initiatorConnId: "conn-owner" },
      { sessionKey: "agent:main:flowdown:invoice:run-1", initiatorConnId: "conn-owner" },
      { sessionKey: "agent:main:subagent:worker-1", initiatorConnId: "conn-owner" },
      { sessionKey: CHAT_KEY, initiatorConnId: "conn-owner", aborted: true },
      { sessionKey: CHAT_KEY },
      { sessionKey: CHAT_KEY, initiatorConnId: "conn-gone" },
      { sessionKey: CHAT_KEY, initiatorConnId: "conn-user" },
      { sessionKey: CHAT_KEY, initiatorConnId: "conn-coadmin" },
    ];
    for (const reply of ignored) {
      expect(await recordStarRequestAnswer(reply, clients)).toBe(false);
    }

    vi.stubEnv("PLAYER_ONE_DEPLOY", "");
    expect(await recordStarRequestAnswer({ sessionKey: CHAT_KEY, initiatorConnId: "conn-owner" }, clients)).toBe(false);
    expect(readUiPrefs()[STAR_REQUEST_PREFS_KEY]).toBeUndefined();
  });
});
