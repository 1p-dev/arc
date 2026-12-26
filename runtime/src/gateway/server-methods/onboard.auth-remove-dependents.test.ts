/**
 * Removing one of several accounts through the real `onboard.auth.remove` and the real account check: chats
 * pinned to it are asked about once and then the removal goes ahead and is recorded; anything else that depends on it
 * (here a routing rule) refuses, even with the answer's fingerprint. Only the chat list is in memory; routing.db and
 * the credential store are the real ones on scratch files.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearRuntimeAuthProfileStoreSnapshots, loadAuthProfileStore } from "../../agents/auth-profiles/store.js";
import type { RetargetStores } from "../../agents/providers/retarget/retarget.js";
import { closeProvidersStore, setProvidersDbPathForTests } from "../../agents/providers/store.js";
import { readRemovedAccounts } from "../../agents/routing/removed-accounts.js";
import {
  closeRoutingStore,
  readRoutingTable,
  retargetRoutingReferences,
  setRoutingDbPathForTests,
  writeRoutingTable,
} from "../../agents/routing/store.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { ADMIN_SCOPE } from "../method-scopes.js";
import { GATEWAY_CLIENT_IDS } from "../protocol/client-info.js";
import type { GatewayClient } from "./types.js";

const chats = vi.hoisted(() => ({ rows: {} as Record<string, unknown> }));

vi.mock("../../agents/providers/retarget/stores.js", () => ({
  liveRetargetStores: (): RetargetStores => ({
    targetAccounts: () => [],
    hasConnection: () => true,
    targetModels: async () => undefined,
    routing: (rewrite, opts) => retargetRoutingReferences(rewrite, opts),
    readConfig: async () => ({}),
    writeConfig: async () => {},
    sessions: function* () {
      for (const [sessionKey, entry] of Object.entries(chats.rows)) {
        yield { storePath: "/store/main", sessionKey, entry: entry as SessionEntry };
      }
    },
    writeSession: async () => {},
    harnessAgents: () => [],
    cronJobs: async () => [],
  }),
}));
vi.mock("../../vault/provider-credentials.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../vault/provider-credentials.js")>()),
  deleteProviderVaultCredentials: vi.fn(async () => []),
}));
vi.mock("../../agents/auth-profiles/auth-config-patch.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles/auth-config-patch.js")>()),
  flushAuthCaches: vi.fn(),
}));
vi.mock("../../agents/model-provider-cache.js", () => ({
  flushModelProviderCaches: vi.fn(() => ({ cleared: [], failed: [] })),
}));
vi.mock("../../infra/provider-usage.load.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/provider-usage.load.js")>()),
  peekProviderUsageSnapshots: () => [],
}));

const { onboardHandlers } = await import("./onboard.js");

let stateDir = "";
let agentDir = "";
const previous: Record<string, string | undefined> = {};

function makeOperatorClient(): GatewayClient {
  return {
    connect: {
      role: "operator",
      scopes: [ADMIN_SCOPE],
      client: { id: GATEWAY_CLIENT_IDS.WEBCHAT_UI, displayName: "Arc Web UI" },
    },
  } as unknown as GatewayClient;
}

async function remove(params: Record<string, unknown>) {
  const respond = vi.fn();
  await onboardHandlers["onboard.auth.remove"]({
    params,
    respond: respond as never,
    context: { logGateway: { info: vi.fn(), warn: vi.fn() }, broadcast: vi.fn() } as never,
    client: makeOperatorClient(),
    req: { type: "req", id: "1", method: "onboard.auth.remove" },
    isWebchatConnect: () => false,
  });
  return respond.mock.calls[0] as [boolean, Record<string, unknown> | undefined, { code?: string } | undefined];
}

beforeEach(() => {
  for (const key of ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_AUTH_SINGLE_STORE", "PLAYER_ONE_AGENT_DIR"]) {
    previous[key] = process.env[key];
  }
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "account-remove-dependents-"));
  agentDir = path.join(stateDir, "agents", "default", "agent");
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
  process.env.PLAYER_ONE_AGENT_DIR = agentDir;
  closeProvidersStore();
  closeRoutingStore();
  setProvidersDbPathForTests(path.join(stateDir, "providers.db"));
  setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(
    path.join(agentDir, "auth-profiles.json"),
    JSON.stringify({
      version: 1,
      profiles: {
        "anthropic:first": { type: "api_key", provider: "anthropic", key: "k1" }, // secret-scan-ok -- inert test fixture
        "anthropic:second": { type: "api_key", provider: "anthropic", key: "k2" }, // secret-scan-ok -- inert test fixture
      },
    }),
    "utf8",
  );
  clearRuntimeAuthProfileStoreSnapshots();
  chats.rows = {
    "agent:main:aa:1": {
      sessionId: "s1",
      updatedAt: 1,
      authProfileOverride: "anthropic:first",
      authProfileOverrideSource: "user",
    },
  };
});

afterEach(() => {
  closeProvidersStore();
  closeRoutingStore();
  setProvidersDbPathForTests(null);
  setRoutingDbPathForTests(null);
  clearRuntimeAuthProfileStoreSnapshots();
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("onboard.auth.remove of one of several accounts", () => {
  it("asks once about chats pinned to it, then removes it on the confirmed call and records the removal", async () => {
    const [ok, asked] = await remove({ profileId: "anthropic:first" });
    expect(ok).toBe(false);
    expect(asked).toMatchObject({ error: "account_dependents_left", refuses: false, check: { counts: { chats: 1 } } });
    expect(loadAuthProfileStore().profiles["anthropic:first"]).toBeDefined();
    expect(readRemovedAccounts().has("anthropic:first")).toBe(false);

    const fingerprint = (asked?.check as { fingerprint: string } | undefined)?.fingerprint ?? "";
    const [done] = await remove({ profileId: "anthropic:first", acknowledgeDependents: fingerprint });
    expect(done).toBe(true);
    clearRuntimeAuthProfileStoreSnapshots();
    expect(loadAuthProfileStore().profiles["anthropic:first"]).toBeUndefined();
    expect(readRemovedAccounts().get("anthropic:first")).toMatchObject({ cause: "operator" });
  });

  it("refuses while a routing rule is pinned to it, even with the answer's fingerprint, and removes nothing", async () => {
    writeRoutingTable({
      rules: [
        {
          id: "coder",
          enabled: true,
          when: [{ provider: "agent", value: "coder" }],
          use: { models: ["anthropic/claude-opus-5-5@anthropic:first"] },
        },
      ],
    } as never);
    const [ok, asked] = await remove({ profileId: "anthropic:first" });
    expect(ok).toBe(false);
    expect(asked).toMatchObject({ error: "account_dependents_left", refuses: true, check: { counts: { routing: 1 } } });
    expect(String(asked?.message)).toContain("so it was not removed");

    const fingerprint = (asked?.check as { fingerprint: string } | undefined)?.fingerprint ?? "";
    const [again, answer] = await remove({ profileId: "anthropic:first", acknowledgeDependents: fingerprint });
    expect(again).toBe(false);
    expect(answer).toMatchObject({ refuses: true });
    clearRuntimeAuthProfileStoreSnapshots();
    expect(loadAuthProfileStore().profiles["anthropic:first"]).toBeDefined();
    expect(readRemovedAccounts().has("anthropic:first")).toBe(false);
  });

  it.each([
    ["cliproxy:default", "cliproxy", "CLIProxyAPI"],
    ["openai:default", "openai", "OpenAI"],
    ["xai:default", "xai", "xAI"],
  ])("calls the account %s what the Accounts page calls it", async (profileId, provider, name) => {
    fs.writeFileSync(
      path.join(agentDir, "auth-profiles.json"),
      JSON.stringify({
        version: 1,
        profiles: { [profileId]: { type: "api_key", provider, key: "k" } }, // secret-scan-ok -- inert test fixture
      }),
      "utf8",
    );
    clearRuntimeAuthProfileStoreSnapshots();
    chats.rows = {
      "agent:main:aa:1": {
        sessionId: "s1",
        updatedAt: 1,
        authProfileOverride: profileId,
        authProfileOverrideSource: "user",
      },
    };

    const [ok, asked] = await remove({ profileId });
    expect(ok).toBe(false);
    expect(asked).toMatchObject({ error: "account_dependents_left", refuses: false });
    expect(String(asked?.message)).toContain(`Confirm to remove ${name}.`);
    expect(String(asked?.message)).not.toContain(profileId);
  });

  it("lets the only account on the install go on the confirms even while a rule and the saved default name it", async () => {
    fs.writeFileSync(
      path.join(agentDir, "auth-profiles.json"),
      JSON.stringify({
        version: 1,
        profiles: { "anthropic:only": { type: "api_key", provider: "anthropic", key: "k" } }, // secret-scan-ok -- inert test fixture
      }),
      "utf8",
    );
    clearRuntimeAuthProfileStoreSnapshots();
    chats.rows = {};
    writeRoutingTable({
      default: { models: ["anthropic/claude-sonnet-5-5"] },
      rules: [
        {
          id: "coder",
          enabled: true,
          when: [{ provider: "agent", value: "coder" }],
          use: { models: ["anthropic/claude-opus-5-5@anthropic:only"] },
        },
      ],
    } as never);

    const [ok1, asked1] = await remove({ profileId: "anthropic:only" });
    expect(ok1).toBe(false);
    expect(asked1).toMatchObject({
      error: "account_dependents_left",
      refuses: false,
      check: { counts: { routing: 1 } },
    });
    expect(String(asked1?.message)).toContain("no account is left after this");
    const dependents = (asked1?.check as { fingerprint: string } | undefined)?.fingerprint ?? "";

    const [ok2, asked2] = await remove({ profileId: "anthropic:only", acknowledgeDependents: dependents });
    expect(ok2).toBe(false);
    expect(asked2).toMatchObject({ error: "references_left", refuses: false });
    const references = (asked2?.check as { fingerprint: string } | undefined)?.fingerprint ?? "";

    const [done] = await remove({
      profileId: "anthropic:only",
      acknowledgeDependents: dependents,
      acknowledgeReferences: references,
    });
    expect(done).toBe(true);
    clearRuntimeAuthProfileStoreSnapshots();
    expect(loadAuthProfileStore().profiles["anthropic:only"]).toBeUndefined();
  });

  it("leaves an Auto rule limited to the only account's models with no models, not with every model", async () => {
    fs.writeFileSync(
      path.join(agentDir, "auth-profiles.json"),
      JSON.stringify({
        version: 1,
        profiles: { "anthropic:only": { type: "api_key", provider: "anthropic", key: "k" } }, // secret-scan-ok -- inert test fixture
      }),
      "utf8",
    );
    clearRuntimeAuthProfileStoreSnapshots();
    chats.rows = {};
    writeRoutingTable({
      rules: [
        {
          id: "review",
          enabled: true,
          when: [{ provider: "agent", value: "reviewer" }],
          use: { auto: true, models: ["anthropic/claude-opus-5-5", "anthropic/claude-sonnet-5-5"] },
        },
      ],
    });

    // The owner confirms each question the removal asks, with the answer's own fingerprint.
    const confirms: Record<string, unknown> = {};
    let removed = false;
    for (let call = 0; call < 3 && !removed; call += 1) {
      const [ok, asked] = await remove({ profileId: "anthropic:only", ...confirms });
      removed = ok;
      if (!ok) {
        expect(asked).toMatchObject({ refuses: false });
        const field = asked?.error === "references_left" ? "acknowledgeReferences" : "acknowledgeDependents";
        confirms[field] = (asked?.check as { fingerprint: string } | undefined)?.fingerprint;
      }
    }

    expect(removed).toBe(true);
    expect(readRoutingTable().rules?.[0]?.use).toEqual({ models: [] });
  });

  it("removes an account nothing depends on at once", async () => {
    chats.rows = {};
    const [ok] = await remove({ profileId: "anthropic:second" });
    expect(ok).toBe(true);
    expect(readRemovedAccounts().get("anthropic:second")).toMatchObject({ cause: "operator" });
  });
});
