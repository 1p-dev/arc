/**
 * T-1209 item 4 & T-1207-provider-delete-leaves-model-rows:
 * Operator-initiated provider disconnects (`providers.delete` and last-account `onboard.auth.remove`)
 * remove the deleted provider's bare `<provider>/*` routing rows (`default`, `rules`, `lists`),
 * `not_in_catalog` flags, and `routing_model_switches` / `routing_kind_order` rows, while keeping
 * every other provider's rows (including unconnected rows the operator never deleted) untouched.
 *
 * Imports only pre-existing gateway/store symbols so reverting `providers.ts` or `onboard.ts` to
 * main proves a non-vacuous behavioral red.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearConfigCache } from "../../config/config.js";
import { ADMIN_SCOPE } from "../../gateway/method-scopes.js";
import { GATEWAY_CLIENT_IDS } from "../../gateway/protocol/client-info.js";
import type { GatewayClient } from "../../gateway/server-methods/types.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "../auth-profiles/store.js";
import { closeProvidersStore, setProvidersDbPathForTests, upsertProvider } from "../providers/store.js";
import { DEFAULT_ACCOUNT_POOL_ID, readAccountPool, writeAccountPool, writeAgentPool } from "./pools-store.js";
import {
  closeRoutingStore,
  flagModelUnavailable,
  readKindOrder,
  readModelSwitches,
  readRoutingTable,
  readUnavailableModels,
  setModelSwitch,
  setRoutingDbPathForTests,
  writeKindOrder,
  writeRoutingTable,
} from "./store.js";

vi.mock("../../gateway/server-methods/disconnect-references.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../gateway/server-methods/disconnect-references.js")>()),
  disconnectGate: vi.fn(async () => ({ go: true })),
}));
vi.mock("../../vault/provider-credentials.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../vault/provider-credentials.js")>()),
  deleteProviderVaultCredentials: vi.fn(async () => []),
}));
vi.mock("../auth-profiles/auth-config-patch.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth-profiles/auth-config-patch.js")>()),
  flushAuthCaches: vi.fn(),
}));
vi.mock("../model-provider-cache.js", () => ({
  flushModelProviderCaches: vi.fn(() => ({ cleared: [], failed: [] })),
}));
vi.mock("../../plugins/provider-runtime.runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/provider-runtime.runtime.js")>()),
  resolveProviderDeviceSignInWithPlugin: vi.fn(async () => undefined),
}));
vi.mock("../../infra/provider-usage.load.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/provider-usage.load.js")>()),
  peekProviderUsageSnapshots: () => [],
}));

const { disconnectGate } = await import("../../gateway/server-methods/disconnect-references.js");
const { onboardHandlers } = await import("../../gateway/server-methods/onboard.js");
const { providersHandlers } = await import("../../gateway/server-methods/providers.js");

let stateDir = "";
let agentDir = "";
let prevStateDir: string | undefined;
let prevSingleStore: string | undefined;
let prevAgentDir: string | undefined;

function writeAuthProfiles(profiles: Record<string, unknown>) {
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(path.join(agentDir, "auth-profiles.json"), JSON.stringify({ version: 1, profiles }), "utf8");
  clearRuntimeAuthProfileStoreSnapshots();
}

function makeOperatorClient(): GatewayClient {
  return {
    connect: {
      role: "operator",
      scopes: [ADMIN_SCOPE],
      client: { id: GATEWAY_CLIENT_IDS.WEBCHAT_UI, displayName: "Arc Web UI" },
    },
  } as unknown as GatewayClient;
}

beforeEach(() => {
  prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
  prevSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
  prevAgentDir = process.env.PLAYER_ONE_AGENT_DIR;

  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "t1209-removed-provider-"));
  agentDir = path.join(stateDir, "agents", "default", "agent");
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
  process.env.PLAYER_ONE_AGENT_DIR = agentDir;

  closeProvidersStore();
  closeRoutingStore();
  setProvidersDbPathForTests(path.join(stateDir, "providers.db"));
  setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
});

afterEach(() => {
  closeProvidersStore();
  closeRoutingStore();
  setProvidersDbPathForTests(null);
  setRoutingDbPathForTests(null);
  clearRuntimeAuthProfileStoreSnapshots();
  if (prevStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
  }
  if (prevSingleStore === undefined) {
    delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
  } else {
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = prevSingleStore;
  }
  if (prevAgentDir === undefined) {
    delete process.env.PLAYER_ONE_AGENT_DIR;
  } else {
    process.env.PLAYER_ONE_AGENT_DIR = prevAgentDir;
  }
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("operator disconnects trigger provider routing cleanup (T-1209 item 4)", () => {
  it("providers.delete removes the deleted provider's routing rows, switches and kind order while keeping unconnected providers", async () => {
    upsertProvider(
      {
        id: "cliproxy",
        type: "cliproxy",
        baseUrl: "https://router.example.test/v1",
        api: "openai-completions",
        enabled: true,
        discovery: true,
      },
      "operator",
    );
    writeAuthProfiles({
      "cliproxy:default": { type: "api_key", provider: "cliproxy", key: "k" }, // secret-scan-ok
    });
    writeRoutingTable({
      default: { models: ["cliproxy/claude-sonnet-5-5", "openai-codex/gpt-6-sol"] },
      rules: [
        {
          id: "r1",
          when: [{ provider: "agent", value: "main" }],
          use: { models: ["cliproxy/claude-opus-5-5", "anthropic/claude-sonnet-5-5"] },
        },
      ],
    });
    flagModelUnavailable({
      modelKey: "cliproxy/claude-sonnet-5-5",
      reason: "not_in_catalog",
      catalogSignature: "sig1",
    });
    setModelSwitch("chat", "cliproxy/claude-sonnet-5-5", "never");
    setModelSwitch("image-generation", "cliproxy/gpt-image-2", "off");
    setModelSwitch("chat", "openai-codex/gpt-6-sol", "always");
    await writeKindOrder("image-generation", ["cliproxy/gpt-image-2", "openai/gpt-image-2"]);

    const respond = vi.fn();
    await providersHandlers["providers.delete"]({
      params: { id: "cliproxy" },
      respond: respond as never,
      context: {} as never,
      client: makeOperatorClient(),
      req: { type: "req", id: "1", method: "providers.delete" },
      isWebchatConnect: () => false,
    });
    expect(respond.mock.calls[0]?.[2]).toBeUndefined();
    expect(respond.mock.calls[0]?.[0]).toBe(true);

    const table = readRoutingTable();
    expect(table.default).toEqual({ models: ["openai-codex/gpt-6-sol"] });
    expect(table.rules?.[0]?.use).toEqual({ models: ["anthropic/claude-sonnet-5-5"] });
    expect(readUnavailableModels()).toEqual([]);
    expect(readModelSwitches("chat")).toEqual({ allowed: ["openai-codex/gpt-6-sol"], blocked: [], off: [] });
    expect(readModelSwitches("image-generation")).toEqual({ allowed: [], blocked: [], off: [] });
    expect(readKindOrder("image-generation")).toEqual(["openai/gpt-image-2"]);
  });

  it("providers.delete of a router refuses and names a bound pool holding only the router's accounts, removing nothing", async () => {
    upsertProvider(
      {
        id: "cliproxy",
        type: "cliproxy",
        baseUrl: "https://router.example.test/v1",
        api: "openai-completions",
        enabled: true,
        discovery: true,
      },
      "operator",
    );
    writeAuthProfiles({
      "cliproxy:default": { type: "api_key", provider: "cliproxy", key: "k" }, // secret-scan-ok
      "anthropic:via:cliproxy:a2": {
        type: "api_key",
        provider: "anthropic",
        key: "k", // secret-scan-ok
        via: { adapter: "cliproxy", connectionProfileId: "cliproxy:default", prefix: "a2", ref: "r", label: "A2" },
      },
      "openai:a": { type: "api_key", provider: "openai", key: "k3" }, // secret-scan-ok
    });
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["openai:a"],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "g1",
      name: "G1",
      isDefault: false,
      accountOrder: ["anthropic:via:cliproxy:a2"],
      strategy: { kind: "inherit" },
    });
    writeAgentPool("coder", "g1");

    const respond = vi.fn();
    await providersHandlers["providers.delete"]({
      params: { id: "cliproxy", confirmPoolIds: ["g1"] },
      respond: respond as never,
      context: {} as never,
      client: makeOperatorClient(),
      req: { type: "req", id: "1", method: "providers.delete" },
      isWebchatConnect: () => false,
    });
    expect(respond.mock.calls[0]?.[0]).toBe(false);
    expect(respond.mock.calls[0]?.[2]).toMatchObject({
      code: "removal_leaves_empty",
      details: { pools: ["account pool G1 (used by agent coder)"] },
    });
    expect(String((respond.mock.calls[0]?.[2] as { message?: string } | undefined)?.message)).toContain(
      "account pool G1",
    );
    expect(readAccountPool("g1")?.accountOrder).toEqual(["anthropic:via:cliproxy:a2"]);
  });

  it("providers.delete of a router that takes every account on the install confirms instead of refusing", async () => {
    upsertProvider(
      {
        id: "cliproxy",
        type: "cliproxy",
        baseUrl: "https://router.example.test/v1",
        api: "openai-completions",
        enabled: true,
        discovery: true,
      },
      "operator",
    );
    writeAuthProfiles({
      "cliproxy:default": { type: "api_key", provider: "cliproxy", key: "k" }, // secret-scan-ok
      "anthropic:via:cliproxy:a2": {
        type: "api_key",
        provider: "anthropic",
        key: "k", // secret-scan-ok
        via: { adapter: "cliproxy", connectionProfileId: "cliproxy:default", prefix: "a2", ref: "r", label: "A2" },
      },
    });
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["anthropic:via:cliproxy:a2"],
      strategy: { kind: "inherit" },
    });
    vi.mocked(disconnectGate).mockClear();

    const respond = vi.fn();
    await providersHandlers["providers.delete"]({
      params: { id: "cliproxy", confirmPoolIds: [DEFAULT_ACCOUNT_POOL_ID] },
      respond: respond as never,
      context: {} as never,
      client: makeOperatorClient(),
      req: { type: "req", id: "1", method: "providers.delete" },
      isWebchatConnect: () => false,
    });
    expect(vi.mocked(disconnectGate)).toHaveBeenCalledWith("cliproxy", undefined, { noAccountLeft: true });
    expect(respond.mock.calls[0]?.[2]).toBeUndefined();
    expect(respond.mock.calls[0]?.[0]).toBe(true);
  });

  it("last-account onboard.auth.remove cleans player-one-provider row 1 even while its providers.db marker row stays", async () => {
    upsertProvider(
      {
        id: "player-one-provider",
        type: "player-one-provider",
        baseUrl: "https://providers.1p.dev/v1",
        api: "openai-completions",
        enabled: true,
        discovery: true,
        meta: { planCheck: { at: 1_765_000_000_000, outcome: "ok", trigger: "claim" } },
      },
      "operator",
    );
    writeAuthProfiles({
      "player-one-provider:default": { type: "api_key", provider: "player-one-provider", key: "k" }, // secret-scan-ok
      "cliproxy:default": { type: "api_key", provider: "cliproxy", key: "k2" }, // secret-scan-ok
    });
    writeRoutingTable({
      default: {
        models: ["player-one-provider/claude-sonnet-5-5", "cliproxy/claude-sonnet-5-5", "openai-codex/gpt-6-sol"],
      },
    });
    flagModelUnavailable({
      modelKey: "player-one-provider/claude-sonnet-5-5",
      reason: "not_in_catalog",
      catalogSignature: "sig1",
    });
    setModelSwitch("chat", "player-one-provider/claude-sonnet-5-5", "never");

    const respond = vi.fn();
    await onboardHandlers["onboard.auth.remove"]({
      params: { profileId: "player-one-provider:default" },
      respond: respond as never,
      context: { logGateway: { info: vi.fn(), warn: vi.fn() }, broadcast: vi.fn() } as never,
      client: makeOperatorClient(),
      req: { type: "req", id: "1", method: "onboard.auth.remove" },
      isWebchatConnect: () => false,
    });
    expect(respond.mock.calls[0]?.[2]).toBeUndefined();
    expect(respond.mock.calls[0]?.[0]).toBe(true);

    // Row 1 is now the connected cliproxy model; player-one-provider is gone; untouched openai-codex stays.
    expect(readRoutingTable().default).toEqual({
      models: ["cliproxy/claude-sonnet-5-5", "openai-codex/gpt-6-sol"],
    });
    expect(readUnavailableModels()).toEqual([]);
    expect(readModelSwitches("chat")).toEqual({ allowed: [], blocked: [], off: [] });
  });

  it("non-last onboard.auth.remove keeps bare provider/model rows intact", async () => {
    writeAuthProfiles({
      "anthropic:first": { type: "api_key", provider: "anthropic", key: "k1" }, // secret-scan-ok
      "anthropic:second": { type: "api_key", provider: "anthropic", key: "k2" }, // secret-scan-ok
    });
    writeRoutingTable({
      default: { models: ["anthropic/claude-opus-5-5"] },
    });
    setModelSwitch("chat", "anthropic/claude-opus-5-5", "never");

    const respond = vi.fn();
    await onboardHandlers["onboard.auth.remove"]({
      params: { profileId: "anthropic:first" },
      respond: respond as never,
      context: { logGateway: { info: vi.fn(), warn: vi.fn() }, broadcast: vi.fn() } as never,
      client: makeOperatorClient(),
      req: { type: "req", id: "1", method: "onboard.auth.remove" },
      isWebchatConnect: () => false,
    });
    expect(respond.mock.calls[0]?.[2]).toBeUndefined();
    expect(respond.mock.calls[0]?.[0]).toBe(true);

    expect(readRoutingTable().default).toEqual({ models: ["anthropic/claude-opus-5-5"] });
    expect(readModelSwitches("chat").blocked).toEqual(["anthropic/claude-opus-5-5"]);
  });

  it("manual providers.delete of player-one-trial removes routing rows while preserving trial model switches (P2-1)", async () => {
    upsertProvider(
      {
        id: "player-one-trial",
        type: "player-one-trial",
        baseUrl: "https://providers.1p.dev/v1",
        api: "openai-completions",
        enabled: true,
        discovery: false,
      },
      "operator",
    );
    writeAuthProfiles({
      "player-one-trial:plan-t1": { type: "api_key", provider: "player-one-trial", key: "k" }, // secret-scan-ok
    });
    writeRoutingTable({
      default: { models: ["player-one-trial/player-one-ai", "openai-codex/gpt-6-sol"] },
    });
    setModelSwitch("chat", "player-one-trial/player-one-ai", "never");
    await writeKindOrder("image-generation", ["player-one-trial/player-one-ai", "openai/gpt-image-2"]);

    const respond = vi.fn();
    await providersHandlers["providers.delete"]({
      params: { id: "player-one-trial", confirmPlayerOnePlanRemove: true },
      respond: respond as never,
      context: {} as never,
      client: makeOperatorClient(),
      req: { type: "req", id: "1", method: "providers.delete" },
      isWebchatConnect: () => false,
    });
    expect(respond.mock.calls[0]?.[2]).toBeUndefined();
    expect(respond.mock.calls[0]?.[0]).toBe(true);

    expect(readRoutingTable().default).toEqual({ models: ["openai-codex/gpt-6-sol"] });
    expect(readKindOrder("image-generation")).toEqual(["openai/gpt-image-2"]);
    // Trial switches stay behind so "Use this plan" restores them (04-hosted-router.md).
    expect(readModelSwitches("chat").blocked).toEqual(["player-one-trial/player-one-ai"]);
  });

  it("manual last-account onboard.auth.remove of player-one-trial removes routing rows while preserving trial switches (P2-1)", async () => {
    writeAuthProfiles({
      "player-one-trial:plan-t1": { type: "api_key", provider: "player-one-trial", key: "k" }, // secret-scan-ok
    });
    writeRoutingTable({
      default: { models: ["player-one-trial/player-one-ai", "openai-codex/gpt-6-sol"] },
    });
    setModelSwitch("chat", "player-one-trial/player-one-ai", "never");

    const respond = vi.fn();
    await onboardHandlers["onboard.auth.remove"]({
      params: { profileId: "player-one-trial:plan-t1", confirmPlayerOnePlanRemove: true },
      respond: respond as never,
      context: { logGateway: { info: vi.fn(), warn: vi.fn() }, broadcast: vi.fn() } as never,
      client: makeOperatorClient(),
      req: { type: "req", id: "1", method: "onboard.auth.remove" },
      isWebchatConnect: () => false,
    });
    expect(respond.mock.calls[0]?.[2]).toBeUndefined();
    expect(respond.mock.calls[0]?.[0]).toBe(true);

    expect(readRoutingTable().default).toEqual({ models: ["openai-codex/gpt-6-sol"] });
    expect(readModelSwitches("chat").blocked).toEqual(["player-one-trial/player-one-ai"]);
  });

  it("keeps routing rows until 1p.json models.providers removal is confirmed, then cleans them (P3-2 / #1167)", async () => {
    const prevConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
    const configPath = path.join(stateDir, "1p.json");
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        models: {
          providers: {
            anthropic: { baseUrl: "https://proxy.example.test/v1", api: "anthropic-messages", models: [] },
          },
        },
      }),
      "utf8",
    );
    process.env.PLAYER_ONE_CONFIG_PATH = configPath;
    clearConfigCache();
    try {
      writeAuthProfiles({
        "anthropic:default": { type: "api_key", provider: "anthropic", key: "k" }, // secret-scan-ok
      });
      writeRoutingTable({
        default: { models: ["anthropic/claude-sonnet-5-5", "openai-codex/gpt-6-sol"] },
      });
      setModelSwitch("chat", "anthropic/claude-sonnet-5-5", "never");

      // Without confirming 1p.json removal, onboard.auth.remove stops at config_entries_remove_confirm
      // and leaves both routing rows and switches untouched.
      const unconfirmed = vi.fn();
      await onboardHandlers["onboard.auth.remove"]({
        params: { profileId: "anthropic:default" },
        respond: unconfirmed as never,
        context: { logGateway: { info: vi.fn(), warn: vi.fn() }, broadcast: vi.fn() } as never,
        client: makeOperatorClient(),
        req: { type: "req", id: "1", method: "onboard.auth.remove" },
        isWebchatConnect: () => false,
      });
      expect(unconfirmed.mock.calls[0]?.[0]).toBe(false);
      expect(unconfirmed.mock.calls[0]?.[2]).toMatchObject({ code: "config_entries_remove_confirm" });
      expect(readRoutingTable().default).toEqual({
        models: ["anthropic/claude-sonnet-5-5", "openai-codex/gpt-6-sol"],
      });
      expect(readModelSwitches("chat").blocked).toEqual(["anthropic/claude-sonnet-5-5"]);

      // Once confirmed, PR #1167 removes models.providers.anthropic from 1p.json and routing cleanup
      // clears the now-disconnected provider's rows and switches.
      const confirmed = vi.fn();
      await onboardHandlers["onboard.auth.remove"]({
        params: { profileId: "anthropic:default", confirmConfigEntries: ["models.providers.anthropic"] },
        respond: confirmed as never,
        context: { logGateway: { info: vi.fn(), warn: vi.fn() }, broadcast: vi.fn() } as never,
        client: makeOperatorClient(),
        req: { type: "req", id: "2", method: "onboard.auth.remove" },
        isWebchatConnect: () => false,
      });
      expect(confirmed.mock.calls[0]?.[2]).toBeUndefined();
      expect(confirmed.mock.calls[0]?.[0]).toBe(true);
      expect(readRoutingTable().default).toEqual({ models: ["openai-codex/gpt-6-sol"] });
      expect(readModelSwitches("chat").blocked).toEqual([]);
    } finally {
      if (prevConfigPath === undefined) {
        delete process.env.PLAYER_ONE_CONFIG_PATH;
      } else {
        process.env.PLAYER_ONE_CONFIG_PATH = prevConfigPath;
      }
      clearConfigCache();
    }
  });

  it("keeps routing rows and switches when a concurrent connect adds a profile before onboard.auth.remove finishes (M2/M6)", async () => {
    writeAuthProfiles({
      "anthropic:first": { type: "api_key", provider: "anthropic", key: "k1" }, // secret-scan-ok
    });
    writeRoutingTable({
      default: { models: ["anthropic/claude-opus-5-5", "openai-codex/gpt-6-sol"] },
    });
    setModelSwitch("chat", "anthropic/claude-opus-5-5", "never");

    // Simulate a concurrent connect landing after lastAccountProvider() saw only one profile.
    vi.mocked(disconnectGate).mockImplementationOnce(async () => {
      writeAuthProfiles({
        "anthropic:first": { type: "api_key", provider: "anthropic", key: "k1" }, // secret-scan-ok
        "anthropic:readded": { type: "api_key", provider: "anthropic", key: "k2" }, // secret-scan-ok
      });
      return { go: true };
    });

    const respond = vi.fn();
    await onboardHandlers["onboard.auth.remove"]({
      params: { profileId: "anthropic:first" },
      respond: respond as never,
      context: { logGateway: { info: vi.fn(), warn: vi.fn() }, broadcast: vi.fn() } as never,
      client: makeOperatorClient(),
      req: { type: "req", id: "1", method: "onboard.auth.remove" },
      isWebchatConnect: () => false,
    });
    expect(respond.mock.calls[0]?.[2]).toBeUndefined();
    expect(respond.mock.calls[0]?.[0]).toBe(true);

    expect(readRoutingTable().default).toEqual({
      models: ["anthropic/claude-opus-5-5", "openai-codex/gpt-6-sol"],
    });
    expect(readModelSwitches("chat").blocked).toEqual(["anthropic/claude-opus-5-5"]);
  });
});
