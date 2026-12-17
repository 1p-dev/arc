import { describe, expect, it, vi } from "vitest";
import { resolveRequiredOperatorScopeForMethod, WRITE_SCOPE } from "../gateway/method-scopes.js";
import type { GatewayClient } from "../gateway/server-methods/types.js";
import { appConnectionMark } from "../gateway/server/ws-connection/app-credential-connect.js";
import { APP_CREDENTIAL_TTL_MS, createAppCredentialStore } from "./app-credential.js";
import {
  APP_INVALID_PROJECT_CODE,
  APPS_SESSION_CONTEXT_METHOD,
  APPS_SESSION_METHODS,
  APPS_SESSION_MINT_METHOD,
  APPS_SESSION_RENEW_METHOD,
  createAppSessionHandlers,
} from "./app-session-rpc.js";
import { PROJECT_A } from "./apps.test-helpers.js";
import { appActsAsOwner, appSenderFields } from "./permissions/index.js";
import type { AppEntry, AppRef } from "./types.js";

const LIVE: AppRef = { source: "arc", name: "arc-live" };

const goodEntry = (ref: AppRef): AppEntry => ({
  ref,
  key: `arc/${ref.name}`,
  ok: true,
  trust: "arc",
  manifest: { name: ref.name, title: "Arc live", description: "The arc, live.", places: ["page"] },
});

function connection(
  overrides: Partial<GatewayClient> & { id?: string; mode?: string; displayName?: string; deviceId?: string } = {},
): GatewayClient {
  const { id = "player-one-control-ui", mode = "ui", displayName, deviceId = "device-1", ...rest } = overrides;
  return {
    connect: {
      minProtocol: 1,
      maxProtocol: 1,
      role: "operator",
      scopes: ["operator.admin"],
      client: { id, mode, version: "1", platform: "web", ...(displayName ? { displayName } : {}) },
      ...(deviceId ? { device: { id: deviceId, publicKey: "k", signature: "s", signedAt: 1, nonce: "n" } } : {}),
    },
    ...rest,
  } as GatewayClient;
}

function setup(apps: Record<string, AppEntry | null> = { "arc-live": goodEntry(LIVE) }) {
  let at = 10_000;
  const sessions = createAppCredentialStore({ now: () => at, startSweep: () => () => undefined });
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const getApp = vi.fn(async (ref: AppRef) => apps[ref.name] ?? null);
  const handlers = createAppSessionHandlers({ sessions: () => sessions, getApp, log });
  async function call(method: string, params: unknown, client: GatewayClient | null = connection()) {
    let result: { ok: boolean; payload?: unknown; error?: { message?: string; details?: unknown } } | undefined;
    await handlers[method]?.({
      params,
      client,
      respond: (ok: boolean, payload?: unknown, error?: { message?: string; details?: unknown }) => {
        result = { ok, payload, error };
      },
    } as never);
    return result!;
  }
  return { sessions, call, apps, getApp, log, advance: (ms: number) => (at += ms) };
}

describe("apps.session.mint and apps.session.renew", () => {
  it("are the two the operator's page calls, both WRITE, and the app host's no-op beside them", () => {
    const { sessions } = setup();
    expect(
      Object.keys(createAppSessionHandlers({ sessions: () => sessions, getApp: async () => null })).toSorted(),
    ).toEqual([...APPS_SESSION_METHODS, APPS_SESSION_CONTEXT_METHOD].toSorted());
    for (const method of [...APPS_SESSION_METHODS, APPS_SESSION_CONTEXT_METHOD]) {
      expect(resolveRequiredOperatorScopeForMethod(method), method).toBe(WRITE_SCOPE);
    }
  });

  it("answers the project the connection holds to apps.session.context, and nothing for any other caller", async () => {
    const { sessions } = setup();
    const handlers = createAppSessionHandlers({ sessions: () => sessions, getApp: async () => null });
    const answer = async (client: unknown) => {
      let result: unknown;
      await handlers[APPS_SESSION_CONTEXT_METHOD]?.({
        params: {},
        client,
        respond: (ok: boolean, payload?: unknown) => {
          result = { ok, payload };
        },
      } as never);
      return result;
    };
    const mark = { source: "arc", name: "arc-live", scopeProjectId: "p-open", credential: "appcred_x" };
    expect(await answer({ internal: { app: mark } })).toEqual({ ok: true, payload: { ok: true, projectId: "p-open" } });
    expect(await answer({ internal: { app: { ...mark, currentProjectId: "p-now" } } })).toEqual({
      ok: true,
      payload: { ok: true, projectId: "p-now" },
    });
    expect(await answer({})).toEqual({ ok: true, payload: { ok: true, projectId: null } });
  });

  it("mints a credential for an app the registry holds, with its instance and frame address", async () => {
    const { call, sessions } = setup();
    const result = await call(APPS_SESSION_MINT_METHOD, { source: "arc", name: "arc-live" });
    expect(result.ok).toBe(true);
    const payload = result.payload as {
      ok: true;
      credential: string;
      instanceId: string;
      src: string;
      expiresAt: number;
    };
    expect(payload).toMatchObject({
      ok: true,
      src: `/__files__/${payload.instanceId}/`,
      expiresAt: 10_000 + APP_CREDENTIAL_TTL_MS,
    });
    expect(sessions.get(payload.credential)).toMatchObject({
      ref: LIVE,
      title: "Arc live",
      instanceId: payload.instanceId,
      mintedByDeviceId: "device-1",
    });
  });

  // The #208 delta look, R7-1: an app never gets more than the device that opened it. An app on this installation acts
  // as the owner only when the device that minted its credential itself carries owner authority.
  it("lets an app act as the owner only when the device that minted it carries owner authority", async () => {
    const { call, sessions } = setup();
    const byOwner = (await call(APPS_SESSION_MINT_METHOD, { source: "arc", name: "arc-live" })).payload as {
      credential: string;
    };
    const ownerRecord = sessions.get(byOwner.credential);
    expect(ownerRecord?.mintedByOwner).toBe(true);
    expect(ownerRecord && appActsAsOwner(appConnectionMark(ownerRecord))).toBe(true);

    const writeOnly = connection({ deviceId: "device-write" });
    writeOnly.connect.scopes = ["operator.read", "operator.write"];
    const byWriter = (await call(APPS_SESSION_MINT_METHOD, { source: "arc", name: "arc-live" }, writeOnly)).payload as {
      credential: string;
    };
    const writerRecord = sessions.get(byWriter.credential);
    expect(writerRecord?.mintedByOwner).toBeUndefined();
    const writerMark = writerRecord ? appConnectionMark(writerRecord) : undefined;
    expect(writerMark && appActsAsOwner(writerMark)).toBe(false);
    // So its turns are an outside app's: not the owner's, no command, origin api.
    const fields = appSenderFields({ internal: { app: writerMark } });
    expect(fields.ownerConnection).toEqual({ fromApp: true });
    expect(fields.turnProvenance).toMatchObject({ origin: "api" });
    expect(fields.textMayCommand).toBe(false);
  });

  // A-1126-04: a project's app is this installation's own and opens as Arc's do, with no approval step (Frank's ruling,
  // the plan repo D-1125-app-reach-in-org-view), held to its own project.
  it("opens a project's app with no approval step, its credential held to its own project", async () => {
    const { sessions, getApp } = setup();
    // A well-formed project id: readProjectId takes the UUID shape only.
    const ref = { source: "project", projectId: PROJECT_A, name: "arc-live" };
    const handlers = createAppSessionHandlers({
      sessions: () => sessions,
      getApp,
      projectExists: (id) => id === PROJECT_A,
    });
    let result: { ok: boolean; payload?: unknown } | undefined;
    await handlers[APPS_SESSION_MINT_METHOD]?.({
      params: ref,
      client: connection(),
      respond: (ok: boolean, payload?: unknown) => {
        result = { ok, payload };
      },
    } as never);
    expect(result?.payload).toMatchObject({ ok: true });
    expect(getApp).toHaveBeenCalledWith({ source: "project", projectId: PROJECT_A, name: "arc-live" });
    const minted = result?.payload as { credential?: string } | undefined;
    const record = sessions.get(minted?.credential ?? "");
    expect(record?.ref).toEqual({ source: "project", projectId: PROJECT_A, name: "arc-live" });
    expect(record?.scopeProjectId).toBe(PROJECT_A);
  });

  it("refuses a project's app whose project this runtime does not hold, without minting", async () => {
    const { sessions, getApp } = setup();
    const handlers = createAppSessionHandlers({ sessions: () => sessions, getApp, projectExists: () => false });
    let result: { ok: boolean; error?: { details?: unknown } } | undefined;
    await handlers[APPS_SESSION_MINT_METHOD]?.({
      params: { source: "project", projectId: PROJECT_A, name: "arc-live" },
      client: connection(),
      respond: (ok: boolean, _payload?: unknown, error?: { details?: unknown }) => {
        result = { ok, error };
      },
    } as never);
    expect(result?.ok).toBe(false);
    expect(result?.error?.details).toMatchObject({ code: APP_INVALID_PROJECT_CODE });
    expect(getApp).not.toHaveBeenCalled();
    expect(sessions.size()).toBe(0);
  });

  it("answers an app it does not hold, or one that does not read, without minting", async () => {
    const { call, sessions } = setup({
      "arc-live": goodEntry(LIVE),
      broken: {
        ref: { source: "arc", name: "broken" },
        key: "arc/broken",
        ok: false,
        problems: ["/title: is required"],
      },
    });
    expect((await call(APPS_SESSION_MINT_METHOD, { source: "arc", name: "nope" })).payload).toMatchObject({
      ok: false,
      code: "not_found",
    });
    expect((await call(APPS_SESSION_MINT_METHOD, { source: "arc", name: "broken" })).payload).toMatchObject({
      ok: false,
      code: "invalid_app",
    });
    expect(sessions.size()).toBe(0);
  });

  it("refuses malformed refs before asking the registry: traversal, separators, a project app with no project", async () => {
    const { call, getApp } = setup();
    for (const params of [
      { source: "arc", name: "../secret" },
      { source: "arc", name: "%2e%2e" },
      { source: "arc", name: "arc-live/x" },
      { source: "arc", name: "Arc-Live" },
      { source: "project", name: "arc-live" },
      { source: "elsewhere", name: "arc-live" },
      null,
    ]) {
      const result = await call(APPS_SESSION_MINT_METHOD, params);
      expect(result.ok, JSON.stringify(params)).toBe(false);
    }
    expect(getApp).not.toHaveBeenCalled();
  });

  it("is the operator's own page only: an agent's tool, the backend client, an app's own connection and no connection are refused", async () => {
    const { call, sessions } = setup();
    const minted = sessions.mint({ ref: LIVE, title: "Arc live", mintedByDeviceId: "device-1" });
    const callers: Array<[string, GatewayClient | null]> = [
      ["agent tool", connection({ id: "gateway-client", mode: "backend", displayName: "agent" })],
      ["backend client", connection({ id: "gateway-client", mode: "backend" })],
      [
        "app",
        connection({
          internal: {
            app: {
              source: "arc",
              name: "arc-live",
              scopeProjectId: "00000000-0000-0000-0000-000000000000",
              credential: minted.credential, // secret-scan-ok -- the wire field, not a value
            },
          },
        }),
      ],
      ["no connection", null],
    ];
    for (const [who, client] of callers) {
      for (const [method, params] of [
        [APPS_SESSION_MINT_METHOD, { source: "arc", name: "arc-live" }],
        [APPS_SESSION_RENEW_METHOD, { credential: minted.credential }], // secret-scan-ok -- the wire field, not a value
      ] as const) {
        const result = await call(method, params, client);
        expect(result.ok, `${who} ${method}`).toBe(false);
        expect(result.error?.details, `${who} ${method}`).toEqual({ reason: "operator_only" });
      }
    }
    expect(sessions.size()).toBe(1);
  });

  // The review of #206 (25 Nov 2026, P3 1): only the operator's own page opens an app. The gate refuses both methods
  // to every app (`APP_SESSION_METHODS`), and the handler refuses an app's connection on its own too: it has no device.
  it("refuses an app's own connection, even one an owner's device opened", async () => {
    const { call, sessions } = setup();
    const parent = sessions.mint({ ref: LIVE, title: "Arc live", mintedByDeviceId: "device-1", mintedByOwner: true });
    const app = connection({
      id: "player-one-app",
      mode: "app",
      deviceId: "",
      internal: { app: appConnectionMark(parent) },
    });
    const before = sessions.size();
    const mint = await call(APPS_SESSION_MINT_METHOD, { source: "arc", name: "arc-live" }, app);
    expect(mint.ok).toBe(false);
    expect(mint.error?.details).toEqual({ reason: "operator_only" });
    expect(sessions.size()).toBe(before);
    const renew = { credential: parent.credential }; // secret-scan-ok -- the wire field, not a value
    expect((await call(APPS_SESSION_RENEW_METHOD, renew, app)).payload).toMatchObject({ ok: false });
  });

  it("needs the minting page's device: a connection with no device can neither mint nor renew, so renew always checks it", async () => {
    const { call, sessions } = setup();
    const deviceless = connection({ deviceId: "" });
    const mint = await call(APPS_SESSION_MINT_METHOD, { source: "arc", name: "arc-live" }, deviceless);
    expect(mint.ok).toBe(false);
    expect(mint.error?.details).toEqual({ reason: "operator_only" });
    expect(sessions.size()).toBe(0);
    // A credential with no minting device (made straight in the store) is renewed by nobody, deviceless or not.
    const orphan = sessions.mint({ ref: LIVE, title: "Arc live" });
    const renewOrphan = { credential: orphan.credential }; // secret-scan-ok -- the wire field, not a value
    for (const who of [deviceless, connection()]) {
      expect((await call(APPS_SESSION_RENEW_METHOD, renewOrphan, who)).payload).toMatchObject({
        ok: false,
        code: "ended",
      });
    }
  });

  it("renews a live credential the same device minted, by a whole lifetime", async () => {
    const { call, advance } = setup();
    const minted = (await call(APPS_SESSION_MINT_METHOD, { source: "arc", name: "arc-live" })).payload as {
      credential: string;
    };
    advance(APP_CREDENTIAL_TTL_MS - 5);
    const renewed = await call(APPS_SESSION_RENEW_METHOD, { credential: minted.credential }); // secret-scan-ok -- the wire field, not a value
    expect(renewed.payload).toEqual({
      ok: true,
      expiresAt: 10_000 + APP_CREDENTIAL_TTL_MS - 5 + APP_CREDENTIAL_TTL_MS,
    });
  });

  it("does not renew an expired credential, another device's, or one whose app has gone, which ends it", async () => {
    const { call, sessions, advance, apps } = setup();
    const mint = async () =>
      ((await call(APPS_SESSION_MINT_METHOD, { source: "arc", name: "arc-live" })).payload as { credential: string })
        .credential;

    const expired = await mint();
    advance(APP_CREDENTIAL_TTL_MS);
    expect((await call(APPS_SESSION_RENEW_METHOD, { credential: expired })).payload).toMatchObject({
      ok: false,
      code: "ended",
    });

    const theirs = await mint();
    const other = await call(APPS_SESSION_RENEW_METHOD, { credential: theirs }, connection({ deviceId: "device-2" }));
    expect(other.payload).toMatchObject({ ok: false, code: "ended" });
    expect(sessions.isLive(theirs)).toBe(true);

    apps["arc-live"] = null;
    expect((await call(APPS_SESSION_RENEW_METHOD, { credential: theirs })).payload).toMatchObject({
      ok: false,
      code: "ended",
    });
    expect(sessions.isLive(theirs)).toBe(false);

    const renewUnknown = { credential: "appcred_nope" }; // secret-scan-ok -- a made-up credential
    expect((await call(APPS_SESSION_RENEW_METHOD, renewUnknown)).payload).toMatchObject({
      ok: false,
      code: "ended",
    });
    expect((await call(APPS_SESSION_RENEW_METHOD, {})).ok).toBe(false);
  });
});
