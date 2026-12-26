/**
 * providers.connect and the operator's switches, and Player One AI (A-1201-11, plan section 6): a connect that adds
 * an account hands it to the own-account hook, a reconnect does not, and a removal that fails never fails the connect;
 * switching an own account or its provider back on hands it over too.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeProvidersStore, setProvidersDbPathForTests, upsertProvider } from "../../agents/providers/store.js";
import type { GatewayClient } from "./types.js";

const state = vi.hoisted(() => ({
  profiles: {} as Record<string, unknown>,
  operatorDisabled: undefined as Record<string, { setAt: number }> | undefined,
  upsert: vi.fn(async (_params: unknown) => ({ profiles: {} })),
  remove: vi.fn(async (_profileId: string): Promise<unknown> => ({ status: "no-plans" })),
}));

vi.mock("../../agents/auth-profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles.js")>()),
  upsertAuthProfileWithLock: state.upsert,
}));
vi.mock("../../agents/auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles/store.js")>()),
  loadAuthProfileStore: () => ({ version: 1, profiles: state.profiles, operatorDisabled: state.operatorDisabled }),
}));
vi.mock("../../agents/auth-profiles/operator-disable.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles/operator-disable.js")>()),
  clearOperatorDisable: vi.fn(async ({ profileId }: { profileId: string }) => {
    delete state.operatorDisabled?.[profileId];
    return true;
  }),
}));
vi.mock("../../agents/providers/player-one-plans-own-account.js", () => ({
  removePlayerOnePlansForOwnAccount: state.remove,
}));
vi.mock("../../vault/provider-credentials.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../vault/provider-credentials.js")>()),
  linkProviderVaultCredential: vi.fn(async () => ({
    ref: { source: "vault", provider: "player-one", id: "item" },
    sourceId: "src",
  })),
}));
vi.mock("../../agents/providers/events.js", () => ({ emitCatalogChanged: vi.fn() }));

const { providersHandlers } = await import("./providers.js");

const OPERATOR_CLIENT = {
  connect: {
    role: "operator",
    scopes: ["operator.admin", "operator.write", "operator.read"],
    client: {
      id: "player-one-control-ui",
      displayName: "Player One",
      version: "1",
      platform: "test",
      mode: "ui",
    },
  },
} as unknown as GatewayClient;

async function connect() {
  const respond = vi.fn();
  await providersHandlers["providers.connect"]({
    params: {
      provider: { id: "openai", type: "openai", enabled: true },
      credentialRef: { source: "vault", provider: "player-one", id: "captured-item" },
    },
    respond: respond as never,
    context: {} as never,
    client: null,
    req: { type: "req", id: "1", method: "providers.connect" },
    isWebchatConnect: () => false,
  });
  return respond.mock.calls[0] as [boolean, unknown?, { message?: string }?];
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("providers.connect removes Player One AI for a new own account", () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "providers-connect-own-"));
    setProvidersDbPathForTests(path.join(root, "providers.db"));
    state.profiles = { "player-one-provider:plan-trial": { type: "api_key", provider: "player-one-provider" } };
    state.upsert.mockClear();
    state.operatorDisabled = undefined;
    state.remove.mockReset().mockResolvedValue({ status: "no-plans" });
  });
  afterEach(() => {
    closeProvidersStore();
    setProvidersDbPathForTests(null);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("hands a new account to the hook", async () => {
    expect((await connect())[0]).toBe(true);
    await settle();
    expect(state.remove).toHaveBeenCalledWith("openai:default");
  });

  it("does not for a reconnect of an account already there", async () => {
    state.profiles["openai:default"] = {
      type: "api_key",
      provider: "openai",
      keyRef: { source: "vault", provider: "player-one", id: "item-openai" },
    };
    expect((await connect())[0]).toBe(true);
    await settle();
    expect(state.remove).not.toHaveBeenCalled();
  });

  it("answers the connect ok when the removal fails", async () => {
    state.remove.mockRejectedValue(new Error("vault locked"));
    const [ok, payload] = await connect();
    expect(ok).toBe(true);
    expect(payload).toMatchObject({ ok: true, profileId: "openai:default" });
    await settle();
    expect(state.remove).toHaveBeenCalledTimes(1);
  });

  it("hands an own account to the hook when the operator switches it back on", async () => {
    state.profiles["openai:default"] = {
      type: "api_key",
      provider: "openai",
      keyRef: { source: "vault", provider: "player-one", id: "item-openai" },
    };
    state.operatorDisabled = { "openai:default": { setAt: 1 } };
    const respond = vi.fn();
    await providersHandlers["providers.clearAccountDisabled"]({
      params: { profileId: "openai:default" },
      respond: respond as never,
      context: {} as never,
      client: OPERATOR_CLIENT,
      req: { type: "req", id: "1", method: "providers.clearAccountDisabled" },
      isWebchatConnect: () => false,
    });
    expect(respond.mock.calls[0]?.[0]).toBe(true);
    await settle();
    expect(state.remove).toHaveBeenCalledExactlyOnceWith("openai:default");
  });

  it("hands a switched-off provider's own accounts to the hook when the operator switches it back on", async () => {
    state.profiles["openai:default"] = {
      type: "api_key",
      provider: "openai",
      keyRef: { source: "vault", provider: "player-one", id: "item-openai" },
    };
    upsertProvider({ id: "openai", type: "openai", enabled: false, discovery: false }, "connect");
    const setEnabled = async (enabled: boolean) => {
      const respond = vi.fn();
      await providersHandlers["providers.setEnabled"]({
        params: { id: "openai", enabled },
        respond: respond as never,
        context: {} as never,
        client: OPERATOR_CLIENT,
        req: { type: "req", id: "1", method: "providers.setEnabled" },
        isWebchatConnect: () => false,
      });
      return respond.mock.calls[0]?.[0];
    };
    expect(await setEnabled(true)).toBe(true);
    await settle();
    expect(state.remove).toHaveBeenCalledExactlyOnceWith("openai:default");

    // Already on: switching it on again is not a new start; switching it off never is.
    state.remove.mockClear();
    expect(await setEnabled(true)).toBe(true);
    expect(await setEnabled(false)).toBe(true);
    await settle();
    expect(state.remove).not.toHaveBeenCalled();
  });

  it("hands a disabled provider's own accounts to the hook when providers.set re-enables it", async () => {
    state.profiles["openai:default"] = {
      type: "api_key",
      provider: "openai",
      keyRef: { source: "vault", provider: "player-one", id: "item-openai" },
    };
    upsertProvider({ id: "openai", type: "openai", enabled: false, discovery: false }, "connect");
    const setProvider = async (enabled: boolean) => {
      const respond = vi.fn();
      await providersHandlers["providers.set"]({
        params: { provider: { id: "openai", type: "openai", enabled, discovery: false } },
        respond: respond as never,
        context: {} as never,
        client: OPERATOR_CLIENT,
        req: { type: "req", id: "1", method: "providers.set" },
        isWebchatConnect: () => false,
      });
      return respond.mock.calls[0]?.[0];
    };
    expect(await setProvider(true)).toBe(true);
    await settle();
    expect(state.remove).toHaveBeenCalledExactlyOnceWith("openai:default");

    // Already enabled: saving via providers.set does not fire the hook again.
    state.remove.mockClear();
    expect(await setProvider(true)).toBe(true);
    await settle();
    expect(state.remove).not.toHaveBeenCalled();
  });
});
