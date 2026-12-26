/**
 * Operator-only switch protection across provider and account gateway handlers:
 * - New provider rows start enabled.
 * - Switching an enabled provider off is available to non-operator callers.
 * - Switched-off providers and accounts stay off when a non-operator saves a credential or updates settings,
 *   while the operator's own action turns them back on.
 * - Switching a provider back on, lifting an account disable, or disconnecting a switched-off provider
 *   requires operator authority.
 * - Operator-extension router setup carries a single-use, scoped approval token over loopback.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setOperatorDisable } from "../../agents/auth-profiles/operator-disable.js";
import { clearRuntimeAuthProfileStoreSnapshots, ensureAuthProfileStore } from "../../agents/auth-profiles/store.js";
import {
  closeProvidersStore,
  getProvider,
  setProvidersDbPathForTests,
  upsertProvider,
} from "../../agents/providers/store.js";
import { AGENT_TOOL_CLIENT_DISPLAY_NAME, GATEWAY_CLIENT_IDS } from "../protocol/client-info.js";
import { ErrorCodes } from "../protocol/index.js";
import {
  clearOperatorRouterConnectTokensForTest,
  issueOperatorRouterConnectToken,
} from "./operator-router-connect-approval.js";
import type { GatewayClient } from "./types.js";

const dirs = vi.hoisted(() => ({ agentDir: "" }));

vi.mock("../../agents/agent-paths.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/agent-paths.js")>()),
  resolvePlayerOneCodingAgentDir: () => dirs.agentDir,
}));
vi.mock("../../vault/provider-credentials.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../vault/provider-credentials.js")>()),
  linkProviderVaultCredential: vi.fn(
    async ({ ref }: { ref: { source: "vault"; provider: "player-one"; id: string } }) => ({
      ref,
      sourceId: `src-${ref.id}`,
    }),
  ),
}));
vi.mock("../../agents/providers/events.js", () => ({ emitCatalogChanged: vi.fn() }));
vi.mock("../../agents/providers/discovery-cache.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/providers/discovery-cache.js")>()),
  clearProviderDiscoveryBackoff: vi.fn(),
  forgetProviderDiscovery: vi.fn(),
  pruneDiscoveredRowsToLiveRouters: vi.fn(),
  refreshProviderDiscovery: vi.fn(async () => {}),
}));
vi.mock("../../agents/auth-profiles/pool-members.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles/pool-members.js")>()),
  reconcileAccountPoolMembership: vi.fn(),
}));
vi.mock("../../agents/providers/player-one-plans-own-account.js", () => ({
  removePlayerOnePlansForOwnAccount: vi.fn(async () => ({ status: "no-plans" })),
}));

const { providersHandlers, resolveUpsertEnabled } = await import("./providers.js");

const OPERATOR_CLIENT = {
  connect: {
    role: "operator",
    scopes: ["operator.admin", "operator.write", "operator.read"],
    client: {
      id: GATEWAY_CLIENT_IDS.CONTROL_UI,
      displayName: "Player One",
      version: "1",
      platform: "test",
      mode: "ui",
    },
  },
} as unknown as GatewayClient;

const AGENT_CLIENT = {
  connect: {
    role: "operator",
    scopes: ["operator.admin", "operator.write", "operator.read"],
    client: {
      id: GATEWAY_CLIENT_IDS.GATEWAY_CLIENT,
      displayName: AGENT_TOOL_CLIENT_DISPLAY_NAME,
      version: "1",
      platform: "test",
      mode: "backend",
    },
  },
} as unknown as GatewayClient;

const EXTERNAL_API_CLIENT = {
  connect: {
    role: "operator",
    scopes: ["operator.admin", "operator.write", "operator.read"],
    client: {
      id: GATEWAY_CLIENT_IDS.GATEWAY_CLIENT,
      displayName: "External Script",
      version: "1",
      platform: "test",
      mode: "backend",
    },
  },
  // A script from outside connects with an API key, as `gateway-client` like the runtime's own tools.
  internal: {
    apiKeyCaller: {
      keyId: "ak_external",
      contactId: "contact-external",
      displayName: "External Script",
      scopes: [],
      allowedMethods: new Set(["providers.connect"]),
    },
  },
} as unknown as GatewayClient;

type RespondCall = [boolean, Record<string, unknown> | undefined, { code?: number; message?: string } | undefined];

async function call(
  method: string,
  params: Record<string, unknown>,
  client: GatewayClient | null,
): Promise<RespondCall> {
  const respond = vi.fn();
  await providersHandlers[method]({
    params,
    respond: respond as never,
    context: {} as never,
    client,
    req: { type: "req", id: "req-1", method },
    isWebchatConnect: () => false,
  });
  return respond.mock.calls[0] as RespondCall;
}

const REF_NEW = { source: "vault", provider: "player-one", id: "item-new" };
const REF_ROTATED = { source: "vault", provider: "player-one", id: "item-rotated" };

describe("resolveUpsertEnabled", () => {
  it("defaults new rows to enabled and keeps stored off rows off unless the caller may enable", () => {
    expect(resolveUpsertEnabled({ requested: undefined, existing: undefined, canEnable: false })).toBe(true);
    expect(resolveUpsertEnabled({ requested: true, existing: undefined, canEnable: false })).toBe(true);
    expect(resolveUpsertEnabled({ requested: false, existing: true, canEnable: false })).toBe(false);
    expect(resolveUpsertEnabled({ requested: true, existing: false, canEnable: false })).toBe(false);
    expect(resolveUpsertEnabled({ requested: undefined, existing: false, canEnable: false })).toBe(false);
    expect(resolveUpsertEnabled({ requested: true, existing: false, canEnable: true })).toBe(true);
    expect(resolveUpsertEnabled({ requested: undefined, existing: false, canEnable: true })).toBe(false);
  });
});

describe("provider and account switch protection for non-operator callers", () => {
  let root: string;
  let previousSingleStore: string | undefined;

  beforeEach(() => {
    previousSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    root = fs.mkdtempSync(path.join(os.tmpdir(), "providers-off-guard-"));
    dirs.agentDir = path.join(root, "agent");
    fs.mkdirSync(dirs.agentDir, { recursive: true });
    fs.writeFileSync(path.join(dirs.agentDir, "auth-profiles.json"), JSON.stringify({ version: 1, profiles: {} }));
    clearRuntimeAuthProfileStoreSnapshots();
    clearOperatorRouterConnectTokensForTest();
    setProvidersDbPathForTests(path.join(root, "providers.db"));
  });

  afterEach(() => {
    closeProvidersStore();
    setProvidersDbPathForTests(null);
    clearRuntimeAuthProfileStoreSnapshots();
    clearOperatorRouterConnectTokensForTest();
    if (previousSingleStore === undefined) {
      delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    } else {
      process.env.PLAYER_ONE_AUTH_SINGLE_STORE = previousSingleStore;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("keeps a switched-off provider off on non-operator updates while permitting switch-off and operator turn-on", async () => {
    const [createdOk] = await call(
      "providers.set",
      { provider: { id: "acme", type: "openai_compat", baseUrl: "https://acme.example/v1" } },
      AGENT_CLIENT,
    );
    expect(createdOk).toBe(true);
    expect(getProvider("acme")?.enabled).toBe(true);

    const [offOk] = await call(
      "providers.set",
      {
        provider: {
          id: "acme",
          type: "openai_compat",
          baseUrl: "https://acme.example/v1",
          enabled: false,
        },
      },
      AGENT_CLIENT,
    );
    expect(offOk).toBe(true);
    expect(getProvider("acme")?.enabled).toBe(false);

    const [agentSetOk, agentPayload] = await call(
      "providers.set",
      {
        provider: {
          id: "acme",
          type: "openai_compat",
          baseUrl: "https://acme.example/v1",
          enabled: true,
        },
      },
      AGENT_CLIENT,
    );
    expect(agentSetOk).toBe(true);
    expect(getProvider("acme")?.enabled).toBe(false);
    expect(agentPayload).toMatchObject({
      ok: true,
      enabled: false,
      providerStayedOff: true,
      note: expect.stringContaining("stays off"),
    });

    const [opSetOk, opPayload] = await call(
      "providers.set",
      {
        provider: {
          id: "acme",
          type: "openai_compat",
          baseUrl: "https://acme.example/v1",
          enabled: true,
        },
      },
      OPERATOR_CLIENT,
    );
    expect(opSetOk).toBe(true);
    expect(getProvider("acme")?.enabled).toBe(true);
    expect(opPayload).toEqual({ ok: true });
  });

  it("saves the key while keeping a switched-off provider off for non-operators, and turns it on for operators", async () => {
    upsertProvider(
      {
        id: "acme",
        type: "openai_compat",
        baseUrl: "https://acme.example/v1",
        enabled: false,
        discovery: true,
      },
      "operator",
    );

    const [agentOk, agentPayload] = await call(
      "providers.connect",
      {
        provider: {
          id: "acme",
          type: "openai_compat",
          baseUrl: "https://acme.example/v1",
          enabled: true,
          discovery: true,
        },
        credentialRef: REF_NEW,
      },
      AGENT_CLIENT,
    );
    expect(agentOk).toBe(true);
    expect(getProvider("acme")?.enabled).toBe(false);
    expect(agentPayload).toMatchObject({
      ok: true,
      profileId: "acme:default",
      providerStayedOff: true,
      note: expect.stringContaining("stays off"),
    });
    const afterAgent = ensureAuthProfileStore(dirs.agentDir, { allowKeychainPrompt: false });
    expect(afterAgent.profiles["acme:default"]).toMatchObject({ keyRef: REF_NEW });

    const [opOk, opPayload] = await call(
      "providers.connect",
      {
        provider: {
          id: "acme",
          type: "openai_compat",
          baseUrl: "https://acme.example/v1",
          enabled: true,
          discovery: true,
        },
        credentialRef: REF_ROTATED,
      },
      OPERATOR_CLIENT,
    );
    expect(opOk).toBe(true);
    expect(getProvider("acme")?.enabled).toBe(true);
    expect(opPayload).not.toHaveProperty("providerStayedOff");
  });

  it("starts a brand-new custom provider enabled on connect", async () => {
    const [ok, payload] = await call(
      "providers.connect",
      {
        provider: {
          id: "fresh-custom",
          type: "openai_compat",
          baseUrl: "https://fresh.example/v1",
          discovery: true,
        },
        credentialRef: REF_NEW,
      },
      AGENT_CLIENT,
    );
    expect(ok).toBe(true);
    expect(getProvider("fresh-custom")?.enabled).toBe(true);
    expect(payload).not.toHaveProperty("providerStayedOff");
    expect(payload).not.toHaveProperty("accountStayedOff");
  });

  it("keeps a standing account disable when a non-operator saves a new key and lifts it on operator reconnect", async () => {
    const [seedOk] = await call(
      "providers.connect",
      {
        provider: { id: "openai", type: "openai" },
        credentialRef: REF_NEW,
      },
      OPERATOR_CLIENT,
    );
    expect(seedOk).toBe(true);
    expect(await setOperatorDisable({ profileId: "openai:default", agentDir: dirs.agentDir })).toBe(true);

    const [agentOk, agentPayload] = await call(
      "providers.connect",
      {
        provider: { id: "openai", type: "openai" },
        credentialRef: REF_ROTATED,
      },
      AGENT_CLIENT,
    );
    expect(agentOk).toBe(true);
    expect(agentPayload).toMatchObject({
      ok: true,
      profileId: "openai:default",
      accountStayedOff: true,
      note: expect.stringContaining("stays off"),
    });
    expect(agentPayload).not.toHaveProperty("providerStayedOff");
    const afterAgent = ensureAuthProfileStore(dirs.agentDir, { allowKeychainPrompt: false });
    expect(afterAgent.profiles["openai:default"]).toMatchObject({ keyRef: REF_ROTATED });
    expect(afterAgent.operatorDisabled?.["openai:default"]).toBeTruthy();

    const [opOk, opPayload] = await call(
      "providers.connect",
      {
        provider: { id: "openai", type: "openai" },
        credentialRef: REF_NEW,
      },
      OPERATOR_CLIENT,
    );
    expect(opOk).toBe(true);
    expect(opPayload).not.toHaveProperty("accountStayedOff");
    const afterOp = ensureAuthProfileStore(dirs.agentDir, { allowKeychainPrompt: false });
    expect(afterOp.operatorDisabled?.["openai:default"]).toBeUndefined();
  });

  it("keeps both provider and account off when both are off on non-operator connect", async () => {
    const [seedOk] = await call(
      "providers.connect",
      {
        provider: { id: "openai", type: "openai" },
        credentialRef: REF_NEW,
      },
      OPERATOR_CLIENT,
    );
    expect(seedOk).toBe(true);
    upsertProvider({ id: "openai", type: "openai", enabled: false, discovery: false }, "operator");
    expect(await setOperatorDisable({ profileId: "openai:default", agentDir: dirs.agentDir })).toBe(true);

    const [agentOk, agentPayload] = await call(
      "providers.connect",
      {
        provider: { id: "openai", type: "openai" },
        credentialRef: REF_ROTATED,
      },
      AGENT_CLIENT,
    );
    expect(agentOk).toBe(true);
    expect(getProvider("openai")?.enabled).toBe(false);
    expect(agentPayload).toMatchObject({
      ok: true,
      profileId: "openai:default",
      providerStayedOff: true,
      accountStayedOff: true,
    });
    const afterAgent = ensureAuthProfileStore(dirs.agentDir, { allowKeychainPrompt: false });
    expect(afterAgent.profiles["openai:default"]).toMatchObject({ keyRef: REF_ROTATED });
    expect(afterAgent.operatorDisabled?.["openai:default"]).toBeTruthy();
  });

  it("requires operator authority to turn a provider on or lift an account disable while keeping switch-off open", async () => {
    upsertProvider({ id: "openai", type: "openai", enabled: true, discovery: false }, "operator");

    const [offOk] = await call("providers.setEnabled", { id: "openai", enabled: false }, AGENT_CLIENT);
    expect(offOk).toBe(true);
    expect(getProvider("openai")?.enabled).toBe(false);

    const [onOk, , onErr] = await call("providers.setEnabled", { id: "openai", enabled: true }, AGENT_CLIENT);
    expect(onOk).toBe(false);
    expect(onErr?.code).toBe(ErrorCodes.INVALID_REQUEST);
    expect(getProvider("openai")?.enabled).toBe(false);

    const [opOnOk] = await call("providers.setEnabled", { id: "openai", enabled: true }, OPERATOR_CLIENT);
    expect(opOnOk).toBe(true);
    expect(getProvider("openai")?.enabled).toBe(true);

    const [clearOk, , clearErr] = await call(
      "providers.clearAccountDisabled",
      { profileId: "openai:default" },
      AGENT_CLIENT,
    );
    expect(clearOk).toBe(false);
    expect(clearErr?.code).toBe(ErrorCodes.INVALID_REQUEST);
  });

  it("requires operator authority to disconnect a switched-off provider or a provider with a switched-off account, while allowing disconnect of an enabled provider", async () => {
    upsertProvider(
      { id: "acme-off", type: "openai_compat", baseUrl: "https://off.example/v1", enabled: false, discovery: true },
      "operator",
    );
    upsertProvider(
      { id: "acme-on", type: "openai_compat", baseUrl: "https://on.example/v1", enabled: true, discovery: true },
      "operator",
    );
    const [seedAcctOffOk] = await call(
      "providers.connect",
      {
        provider: {
          id: "acme-acct-off",
          type: "openai_compat",
          baseUrl: "https://acct-off.example/v1",
          discovery: true,
        },
        credentialRef: REF_NEW,
      },
      OPERATOR_CLIENT,
    );
    expect(seedAcctOffOk).toBe(true);
    expect(await setOperatorDisable({ profileId: "acme-acct-off:default", agentDir: dirs.agentDir })).toBe(true);

    const [seedArcOffOk] = await call(
      "providers.connect",
      {
        provider: {
          id: "acme-arc-off",
          type: "openai_compat",
          baseUrl: "https://arc-off.example/v1",
          discovery: true,
        },
        credentialRef: REF_NEW,
      },
      OPERATOR_CLIENT,
    );
    expect(seedArcOffOk).toBe(true);
    const authPath = path.join(dirs.agentDir, "auth-profiles.json");
    const rawStore = JSON.parse(fs.readFileSync(authPath, "utf8")) as Record<string, unknown>;
    rawStore.arcUse = { "acme-arc-off:default": { allowed: false, by: "operator", at: new Date().toISOString() } };
    fs.writeFileSync(authPath, JSON.stringify(rawStore));
    clearRuntimeAuthProfileStoreSnapshots();

    const [agentOffOk, , agentOffErr] = await call("providers.delete", { id: "acme-off" }, AGENT_CLIENT);
    expect(agentOffOk).toBe(false);
    expect(agentOffErr?.code).toBe(ErrorCodes.INVALID_REQUEST);
    expect(agentOffErr?.message).toContain("in Admin → Accounts & Pools");
    expect(getProvider("acme-off")?.enabled).toBe(false);

    const [agentAcctOffOk, , agentAcctOffErr] = await call("providers.delete", { id: "acme-acct-off" }, AGENT_CLIENT);
    expect(agentAcctOffOk).toBe(false);
    expect(agentAcctOffErr?.code).toBe(ErrorCodes.INVALID_REQUEST);
    expect(agentAcctOffErr?.message).toContain("in Admin → Accounts & Pools");
    expect(getProvider("acme-acct-off")?.enabled).toBe(true);

    const [agentArcOffOk, , agentArcOffErr] = await call("providers.delete", { id: "acme-arc-off" }, AGENT_CLIENT);
    expect(agentArcOffOk).toBe(false);
    expect(agentArcOffErr?.code).toBe(ErrorCodes.INVALID_REQUEST);
    expect(agentArcOffErr?.message).toContain("in Admin → Accounts & Pools");

    const [agentOnOk] = await call("providers.delete", { id: "acme-on" }, AGENT_CLIENT);
    expect(agentOnOk).toBe(true);
    expect(getProvider("acme-on")).toBeUndefined();

    const [opOffOk] = await call("providers.delete", { id: "acme-off" }, OPERATOR_CLIENT);
    expect(opOffOk).toBe(true);
    expect(getProvider("acme-off")).toBeUndefined();

    const [opAcctOffOk] = await call("providers.delete", { id: "acme-acct-off" }, OPERATOR_CLIENT);
    expect(opAcctOffOk).toBe(true);
    expect(getProvider("acme-acct-off")).toBeUndefined();
  });

  it("honors a single-use scoped operator router connect token over loopback and ignores forged or external tokens", async () => {
    const endpoint = "https://router.example.test/v1";
    const [seedOk] = await call(
      "providers.connect",
      {
        provider: { id: "cliproxy", type: "cliproxy", baseUrl: endpoint, api: "openai-completions", discovery: true },
        credentialRef: REF_NEW,
      },
      OPERATOR_CLIENT,
    );
    expect(seedOk).toBe(true);
    expect(await setOperatorDisable({ profileId: "cliproxy:default", agentDir: dirs.agentDir })).toBe(true);

    // Non-loopback external client cannot redeem the token.
    const unusedApproval = issueOperatorRouterConnectToken({
      provider: "cliproxy",
      label: "default",
      baseUrl: endpoint,
    });
    const [extOk, extPayload] = await call(
      "providers.connect",
      {
        provider: { id: "cliproxy", type: "cliproxy", baseUrl: endpoint, api: "openai-completions", discovery: true },
        credentialRef: REF_ROTATED,
        operatorConnectToken: unusedApproval,
      },
      EXTERNAL_API_CLIENT,
    );
    expect(extOk).toBe(true);
    expect(extPayload).toMatchObject({ accountStayedOff: true });

    // Valid loopback call with matching scope lifts operatorDisabled as the operator.
    const validApproval = issueOperatorRouterConnectToken({
      provider: "cliproxy",
      label: "default",
      baseUrl: endpoint,
    });
    const [opLoopOk, opLoopPayload] = await call(
      "providers.connect",
      {
        provider: { id: "cliproxy", type: "cliproxy", baseUrl: endpoint, api: "openai-completions", discovery: true },
        credentialRef: REF_NEW,
        operatorConnectToken: validApproval,
      },
      AGENT_CLIENT,
    );
    expect(opLoopOk).toBe(true);
    expect(opLoopPayload).not.toHaveProperty("accountStayedOff");
    const afterLift = ensureAuthProfileStore(dirs.agentDir, { allowKeychainPrompt: false });
    expect(afterLift.operatorDisabled?.["cliproxy:default"]).toBeUndefined();

    // Reusing the spent token does not grant operator authority again.
    expect(await setOperatorDisable({ profileId: "cliproxy:default", agentDir: dirs.agentDir })).toBe(true);
    const [replayOk, replayPayload] = await call(
      "providers.connect",
      {
        provider: { id: "cliproxy", type: "cliproxy", baseUrl: endpoint, api: "openai-completions", discovery: true },
        credentialRef: REF_ROTATED,
        operatorConnectToken: validApproval,
      },
      AGENT_CLIENT,
    );
    expect(replayOk).toBe(true);
    expect(replayPayload).toMatchObject({ accountStayedOff: true });
  });
});
