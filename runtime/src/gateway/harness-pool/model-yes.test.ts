/**
 * A coding harness and a model set to Pay per use on an account that otherwise adds nothing to a bill: it follows the
 * account while that is on for Chat. While it is off, it is used by itself only with the operator's yes to that model,
 * asked on a card at the moment the model would be used. Driven
 * through the endpoint's own routes, the real stores and the real card, with the provider's answer stubbed.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { IncomingMessage, type ServerResponse } from "node:http";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const session = vi.hoisted(() => ({ origin: "operator" }));
vi.mock("../../sessions/session-origin.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../sessions/session-origin.js")>()),
  // The operator started the session, with no turn held: an outside reader gets no reason (`no-account-why.ts`).
  readSessionOrigin: () => session.origin,
}));
vi.mock("../../plugins/providers.runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/providers.runtime.js")>()),
  resolvePluginProviders: () => [],
}));

import { setModelOwnerBilling } from "../../agents/auth-profiles/owner-billing.js";
import { recheckAuthSingleStoreEnabled } from "../../agents/auth-profiles/paths.js";
import { modelWaitsForYes } from "../../agents/auth-profiles/routability.js";
import { clearRuntimeAuthProfileStoreSnapshots, ensureAuthProfileStore } from "../../agents/auth-profiles/store.js";
import type { AuthProfileStore, VirtualAccountCredential } from "../../agents/auth-profiles/types.js";
import {
  clearVirtualAccountAdaptersForTests,
  registerVirtualAccountAdapter,
} from "../../agents/providers/virtual-account-adapter.js";
import { DEFAULT_ACCOUNT_POOL_ID, writeAccountPool } from "../../agents/routing/pools-store.js";
import {
  closeRoutingStore,
  setAgentsMayAskOutsideRouting,
  setRoutingDbPathForTests,
  writeRoutingTable,
} from "../../agents/routing/store.js";
import { curatedRowsForProvider } from "../../catalog/curated-models.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { ModelRoutingConfig } from "../../config/types.model-routing.js";
import { createPermissionRequestHost } from "../../permission-requests/host.js";
import {
  configurePermissionRequests,
  listPermissionRequests,
  resetPermissionRequestsForTests,
  resolvePermissionRequest,
} from "../../permission-requests/registry.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import {
  type HarnessEndpointModels,
  holdHarnessSessionKey,
  resetHarnessSessionKeysForTests,
} from "../../seat-keys/harness-session-registry.js";
import { insertSeatKeyRow } from "../../seat-keys/store.js";
import type { SeatKeyRow } from "../../seat-keys/types.js";
import { createApiKey } from "../api-keys-store.js";
import { handleProtocolProxyAnthropicForwardRequest } from "../protocol-proxy-anthropic-strict.js";
import { handleProtocolProxyAnthropicMessagesRequest } from "../protocol-proxy-anthropic.js";
import { type HarnessCaller, resolveHarnessCaller } from "./caller.js";
import { openHarnessPool } from "./pool.js";
import { readHarnessEndpointModels } from "./served-models.js";
import { forgetStickyAccountsForTests } from "./sticky.js";

const ROUTER = "cliproxy:default";
const A1 = "anthropic:via:cliproxy:a1";
const A2 = "anthropic:via:cliproxy:a2";
/** The model the account serves on its plan, and the one set to Pay per use. */
const PLAN = "claude-sonnet-5-6";
const PAID = "claude-haiku-5-5";
const SESSION = "agent:main:acp:model-yes";
const SET_AT = "2026-12-01T00:00:00.000Z";
const HOUR = 60 * 60 * 1000;
const CFG = { models: { providers: { cliproxy: { baseUrl: "http://127.0.0.1:8317", models: [] } } } } as never;

const paid = (at = SET_AT) => ({ models: { [PAID]: { mode: "pay_per_use" as const, by: "operator" as const, at } } });

function copy(prefix: string): VirtualAccountCredential {
  return {
    type: "api_key",
    provider: "anthropic",
    key: `router-key-${prefix}`, // secret-scan-ok -- test fixture
    accountKind: "subscription",
    // Every model of the provider: the session's model list picks one sign-in for all of a provider's rows.
    servedModels: curatedRowsForProvider("anthropic").map((row) => row.id),
    servedKinds: ["chat"],
    via: { adapter: "cliproxy", connectionProfileId: ROUTER, prefix, ref: prefix, label: "CLIProxyAPI" },
  };
}

let dir = "";
let agentDir = "";
let sent: string[] = [];
let unregister: () => void = () => {};
const savedEnv = { ...process.env };
const savedFetch = globalThis.fetch;

function seed(extra: Partial<AuthProfileStore> = {}, order: string[] = [A1]): void {
  const store: AuthProfileStore = {
    version: 1,
    accountYesSince: Date.now() - HOUR,
    profiles: {
      [ROUTER]: { type: "api_key", provider: "cliproxy", key: "router-conn-fixture" }, // secret-scan-ok -- test fixture
      [A1]: copy("a1"),
      [A2]: copy("a2"),
    },
    accountPlace: { [A1]: "not_routable", [A2]: "not_routable" },
    ownerBilling: { [A1]: paid() },
    ...extra,
  };
  writeFileSync(join(agentDir, "auth-profiles.json"), JSON.stringify(store));
  clearRuntimeAuthProfileStoreSnapshots();
  writeAccountPool({
    id: DEFAULT_ACCOUNT_POOL_ID,
    name: "Default Pool",
    isDefault: true,
    accountOrder: order,
    strategy: { kind: "inherit" },
  });
}

const readStore = () => ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
const cards = () => listPermissionRequests().filter((record) => record.change.kind === "model-allow");

/** A harness session started on its routing, as its key then holds it. */
async function startSession(
  routing: ModelRoutingConfig,
  profile?: string,
): Promise<{ key: { id: string; name: string }; models: HarnessEndpointModels }> {
  writeRoutingTable(routing);
  const models = await readHarnessEndpointModels({ harness: "claude", cfg: CFG, ...(profile ? { profile } : {}) });
  const record = createApiKey({ name: "claude-seat" }).record;
  await insertSeatKeyRow({
    keyId: record.id,
    claimId: `claim-${record.id}`,
    resource: "harness:claude",
    sessionKey: SESSION,
    agentId: "main",
    projectId: "default",
    vaultItemId: "",
    createdAt: Date.now(),
    expiresAt: Date.now() + HOUR,
  });
  holdHarnessSessionKey({
    keyId: record.id,
    sessionKey: SESSION,
    harness: "claude",
    access: { token: "t", endpoints: {}, models },
  });
  return { key: { id: record.id, name: record.name }, models };
}

function request(url: string, model: string): IncomingMessage {
  const req = new IncomingMessage(new Socket());
  req.method = "POST";
  req.url = url;
  req.headers = { "content-type": "application/json" };
  req.push(JSON.stringify({ model, max_tokens: 16, messages: [{ role: "user", content: "hi" }] }));
  req.complete = true;
  req.push(null);
  return req;
}

function response() {
  let raw = "";
  const headers = new Map<string, unknown>();
  const stub = {
    statusCode: 200,
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    setHeader: (name: string, value: unknown) => (headers.set(name.toLowerCase(), value), stub),
    getHeader: (name: string) => headers.get(name.toLowerCase()),
    write: (chunk: string | Uint8Array) => {
      raw += Buffer.from(chunk as Uint8Array).toString("utf8");
      return true;
    },
    end: (chunk?: string | Uint8Array) => {
      raw += chunk === undefined ? "" : Buffer.from(chunk as Uint8Array).toString("utf8");
      stub.headersSent = true;
      stub.writableEnded = true;
      return stub;
    },
    on: () => stub,
    once: () => stub,
    off: () => stub,
    removeListener: () => stub,
    destroy: () => ((stub.destroyed = true), stub),
  };
  return { res: stub as unknown as ServerResponse, status: () => stub.statusCode, text: () => raw };
}

/** One model call of the harness on its own wire. */
async function call(key: { id: string; name: string }, model: string) {
  const out = response();
  await handleProtocolProxyAnthropicForwardRequest(request("/proxy/anthropic/v1/messages", model), out.res, {
    cfg: CFG,
    apiKey: key,
  });
  return { status: out.status(), text: out.text() };
}

async function answerCard(decision: "approve" | "deny") {
  const [card] = cards();
  const answered = await resolvePermissionRequest({
    id: card?.id ?? "",
    decision,
    resolvedBy: "operator",
    resolvedAsOperator: true,
  });
  clearRuntimeAuthProfileStoreSnapshots();
  return answered;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "model-yes-"));
  process.env.PLAYER_ONE_STATE_DIR = dir;
  process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
  delete process.env.ANTHROPIC_API_KEY;
  recheckAuthSingleStoreEnabled();
  agentDir = join(dir, "agents", "main", "agent");
  mkdirSync(agentDir, { recursive: true });
  setPlayerOneDbPathForTests(join(dir, "1p.db"));
  setRoutingDbPathForTests(join(dir, "routing.db"));
  forgetStickyAccountsForTests();
  registerVirtualAccountAdapter({
    id: "cliproxy",
    listAccounts: async () => [],
    nameAccounts: async () => ({ ok: true, results: [] }),
    prepareRequest: (conn, via, req) => ({
      baseUrl: conn.baseUrl || "http://127.0.0.1:8317",
      api: "anthropic-messages",
      token: conn.clientToken || `tok-${via.prefix}`, // secret-scan-ok -- test fixture
      wireModelId: `${via.prefix}/${req.modelId}`,
      headers: {},
    }),
    fetchAccountUsage: async () => ({ provider: "anthropic" as never, displayName: "Claude", windows: [] }),
    classifyError: () => ({
      kind: "upstream_error",
      retryable: false,
      reason: "err",
      trace: { connectionProfileId: ROUTER },
    }),
    connectionHealth: () => ({ healthy: true }),
  });
  sent = [];
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    sent.push((JSON.parse(init?.body as string) as { model: string }).model);
    return new Response(
      JSON.stringify({ type: "message", content: [], usage: { input_tokens: 1, output_tokens: 1 } }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;
  unregister = configurePermissionRequests({
    ...createPermissionRequestHost({
      appendSystemEntry: async () => undefined,
      deliverSystemSessionInput: async () => undefined,
      log: { info: () => {}, warn: () => {} },
    }),
    describeAgent: async (id) => ({ id, name: "Claude", sandboxed: false }),
    ringBell: async () => undefined,
    clearBell: async () => undefined,
  });
});

afterEach(() => {
  resetPermissionRequestsForTests();
  unregister();
  resetHarnessSessionKeysForTests();
  forgetStickyAccountsForTests();
  clearVirtualAccountAdaptersForTests();
  clearRuntimeAuthProfileStoreSnapshots();
  closeRoutingStore();
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  setRoutingDbPathForTests(null);
  globalThis.fetch = savedFetch;
  for (const name of ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_AUTH_SINGLE_STORE", "ANTHROPIC_API_KEY"]) {
    if (savedEnv[name] === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = savedEnv[name];
    }
  }
  recheckAuthSingleStoreEnabled();
  rmSync(dir, { recursive: true, force: true });
});

describe("a harness asks for a Pay per use model at the moment it would be used", () => {
  it("not at all while the account is on for Chat: the model is served like its others", async () => {
    seed({ accountPlace: { [A1]: "routable" } });
    const { key } = await startSession(
      { lists: { mine: { label: "Mine", models: [`anthropic/${PAID}`, `anthropic/${PLAN}`] } } },
      "mine",
    );
    expect((await call(key, PAID)).status).toBe(200);
    expect(sent).toEqual([`a1/${PAID}`]);
    expect(cards()).toEqual([]);
  });

  it("through its routing profile", async () => {
    seed();
    const { key, models } = await startSession(
      { lists: { mine: { label: "Mine", models: [`anthropic/${PAID}`] } } },
      "mine",
    );
    expect(models.main).toBe(PAID);
    expect(cards()).toEqual([]);

    const refused = await call(key, PAID);
    expect(refused.status).toBe(403);
    expect(refused.text).toContain("is set to Pay per use and waits for the operator's yes");
    session.origin = "direct";
    try {
      const outside = await call(key, PAID);
      expect(outside.status).toBe(403);
      expect(outside.text).toContain("This chat can't be answered right now. Please contact the person who runs it.");
      expect(outside.text).not.toContain("Pay per use");
    } finally {
      session.origin = "operator";
    }
    expect(refused.text).toContain("The operator was asked on a card");
    expect(sent).toEqual([]);
    expect(cards()).toHaveLength(1);
    expect(cards()[0]).toMatchObject({
      sessionKey: SESSION,
      change: { kind: "model-allow", rowKey: `anthropic/${PAID}`, accounts: [{ profileId: A1, setAt: SET_AT }] },
    });

    expect((await answerCard("approve")).ok).toBe(true);
    expect((await call(key, PAID)).status).toBe(200);
    expect(sent).toEqual([`a1/${PAID}`]);
    expect(cards()).toHaveLength(1);
  });

  it("as a background model the harness names itself, while its own model goes on", async () => {
    seed();
    const { key } = await startSession({ lists: { mine: { label: "Mine", models: [`anthropic/${PLAN}`] } } }, "mine");

    expect((await call(key, PLAN)).status).toBe(200);
    expect(cards()).toEqual([]);

    expect((await call(key, PAID)).status).toBe(403);
    expect(sent).toEqual([`a1/${PLAN}`]);
    expect(cards().map((card) => card.change)).toMatchObject([{ rowKey: `anthropic/${PAID}` }]);

    expect((await call(key, PLAN)).status).toBe(200);
    expect((await answerCard("approve")).ok).toBe(true);
    expect((await call(key, PAID)).status).toBe(200);
    expect(sent).toEqual([`a1/${PLAN}`, `a1/${PLAN}`, `a1/${PAID}`]);
  });

  it("as a later model of its harness rule, once the session falls along to it", async () => {
    const OTHER = "openai:key";
    const resting = { [OTHER]: { usageCooldownUntil: Date.now() + HOUR, usageCooldownReason: "5h-limit" as const } };
    const withOther = (usageStats?: AuthProfileStore["usageStats"]): Partial<AuthProfileStore> => ({
      profiles: {
        [ROUTER]: { type: "api_key", provider: "cliproxy", key: "router-conn-fixture" }, // secret-scan-ok -- test fixture
        [A1]: copy("a1"),
        [OTHER]: { type: "api_key", provider: "openai", key: "openai-fixture" }, // secret-scan-ok -- test fixture
      },
      accountPlace: { [A1]: "not_routable", [OTHER]: "routable" },
      accountYes: { [OTHER]: { chat: { by: "operator", at: 1, via: "page", phrase: "pay_per_use" } } },
      ...(usageStats ? { usageStats } : {}),
    });
    seed(withOther(), [OTHER, A1]);
    const first = "openai/gpt-6-luna";
    const { key, models } = await startSession({
      rules: [
        {
          id: "claude",
          when: [{ provider: "scope", value: "harness:claude" }],
          use: { models: [first, `anthropic/${PAID}`] },
        },
      ],
    });
    expect(models).toMatchObject({ main: "gpt-6-luna", chain: [first, `anthropic/${PAID}`] });
    expect(models.waitForYes).toBeUndefined();

    seed(withOther(resting), [OTHER, A1]);
    const out = response();
    await handleProtocolProxyAnthropicMessagesRequest(request("/proxy/anthropic-any/v1/messages", first), out.res, {
      cfg: CFG,
      apiKey: key,
    });
    expect(out.status()).toBe(403);
    expect(out.text()).toContain("The operator was asked on a card");
    expect(sent).toEqual([]);
    expect(cards().map((card) => card.change)).toMatchObject([
      { rowKey: `anthropic/${PAID}`, accounts: [{ profileId: A1 }] },
    ]);
  });

  it("starts on the profile's next model that needs no yes, and asks for the one it passed over", async () => {
    seed();
    const { key, models } = await startSession(
      { lists: { mine: { label: "Mine", models: [`anthropic/${PAID}`, `anthropic/${PLAN}`] } } },
      "mine",
    );
    expect(models).toMatchObject({ main: PLAN, waitForYes: [`anthropic/${PAID}`] });

    expect((await call(key, PLAN)).status).toBe(200);
    expect((await call(key, PLAN)).status).toBe(200);
    expect(sent).toEqual([`a1/${PLAN}`, `a1/${PLAN}`]);
    expect(cards()).toHaveLength(1);
  });

  it("starts on an entry that names the account and asks there, so no later entry serves in its place", async () => {
    seed();
    const { key, models } = await startSession(
      { lists: { mine: { label: "Mine", models: [`anthropic/${PAID}@${A1}`, `anthropic/${PLAN}`] } } },
      "mine",
    );
    expect(models.main).toBe(PAID);
    expect(models.waitForYes).toBeUndefined();

    const refused = await call(key, PAID);
    expect(refused.status).toBe(403);
    expect(refused.text).toContain("The operator was asked on a card");
    // The route that can move along the profile stays on that entry too.
    const out = response();
    await handleProtocolProxyAnthropicMessagesRequest(
      request("/proxy/anthropic-any/v1/messages", `anthropic/${PAID}`),
      out.res,
      { cfg: CFG, apiKey: key },
    );
    expect(out.status()).toBe(403);
    expect(sent).toEqual([]);
    expect(cards()).toHaveLength(1);

    expect((await answerCard("approve")).ok).toBe(true);
    expect((await call(key, PAID)).status).toBe(200);
    expect(sent).toEqual([`a1/${PAID}`]);
  });

  it("starts on the waiting model when the next entry's account can't be used, rather than on none", async () => {
    // Connected, and not in the pool the chat pays from.
    const OUTSIDE = "anthropic:outside";
    seed({
      profiles: {
        [ROUTER]: { type: "api_key", provider: "cliproxy", key: "router-conn-fixture" }, // secret-scan-ok -- test fixture
        [A1]: copy("a1"),
        [OUTSIDE]: { type: "api_key", provider: "anthropic", key: "outside-fixture" }, // secret-scan-ok -- test fixture
      },
    });
    const { models } = await startSession(
      { lists: { mine: { label: "Mine", models: [`anthropic/${PAID}`, `anthropic/${PLAN}@${OUTSIDE}`] } } },
      "mine",
    );
    expect(models.main).toBe(PAID);
    expect(models.stoppedAtEntry).toBeUndefined();
  });

  it("is served by another account of the pool the model costs nothing extra on, with no question", async () => {
    seed({}, [A1, A2]);
    const { key } = await startSession({ lists: { mine: { label: "Mine", models: [`anthropic/${PAID}`] } } }, "mine");

    expect((await call(key, PAID)).status).toBe(200);
    expect(sent).toEqual([`a2/${PAID}`]);
    expect(cards()).toEqual([]);
  });
});

describe("the operator's answer", () => {
  const routing = { lists: { mine: { label: "Mine", models: [`anthropic/${PAID}`] } } };

  it("is asked for though agents may not ask to use models outside routing", async () => {
    seed();
    setAgentsMayAskOutsideRouting(false);
    const { key } = await startSession(routing, "mine");
    await call(key, PAID);
    expect(cards()).toHaveLength(1);
  });

  it("covers exactly the model and accounts on the card", async () => {
    const other = { mode: "pay_per_use" as const, by: "operator" as const, at: SET_AT };
    seed({ ownerBilling: { [A1]: { models: { ...paid().models, [PLAN]: other } }, [A2]: paid() } });
    const { key } = await startSession(routing, "mine");
    await call(key, PAID);
    await answerCard("approve");

    const store = readStore();
    expect(modelWaitsForYes(store, A1, "chat", PAID, "anthropic")).toBe(false);
    expect(modelWaitsForYes(store, A1, "chat", PLAN, "anthropic")).toBe(true);
    expect(modelWaitsForYes(store, A2, "chat", PAID, "anthropic")).toBe(true);
  });

  it("is asked for again once the model's billing is set again, to Pay per use included", async () => {
    seed();
    const { key } = await startSession(routing, "mine");
    await call(key, PAID);
    await answerCard("approve");
    expect((await call(key, PAID)).status).toBe(200);

    await setModelOwnerBilling({ profileId: A1, modelId: PAID, mode: "pay_per_use", agentDir });
    clearRuntimeAuthProfileStoreSnapshots();
    expect((await call(key, PAID)).status).toBe(403);
    expect(cards()).toHaveLength(2);
  });

  it("changes nothing when the model's billing was set again while the card waited", async () => {
    seed();
    const { key } = await startSession(routing, "mine");
    await call(key, PAID);
    await setModelOwnerBilling({ profileId: A1, modelId: PAID, mode: "pay_per_use", agentDir });

    expect(await answerCard("approve")).toMatchObject({ ok: false, stale: "billing" });
    expect(modelWaitsForYes(readStore(), A1, "chat", PAID, "anthropic")).toBe(true);
  });

  it.each(["no longer bills", "is off in Arc"])("covers the card's other account when one %s since", async (what) => {
    const both = { [A1]: paid(), [A2]: paid() };
    seed({ ownerBilling: both }, [A1, A2]);
    const { key } = await startSession(routing, "mine");
    await call(key, PAID);
    const { change } = cards()[0] ?? {};
    expect(change).toMatchObject({ accounts: [{ profileId: A1 }, { profileId: A2 }] });
    if (what === "is off in Arc") {
      seed({ ownerBilling: both, arcUse: { [A2]: { allowed: false, by: "operator", at: SET_AT } } }, [A1, A2]);
    } else {
      await setModelOwnerBilling({ profileId: A2, modelId: PAID, mode: "flat_rate", agentDir });
    }

    expect((await answerCard("approve")).ok).toBe(true);
    const yes = (id: string) => readStore().ownerBilling?.[id]?.models?.[PAID]?.yes?.chat;
    expect(yes(A1)).toBeDefined();
    expect(yes(A2)).toBeUndefined();
  });

  it("is not asked for twice: not while a card waits, and not after a No in the same chat", async () => {
    seed();
    const { key } = await startSession(routing, "mine");
    await call(key, PAID);
    await call(key, PAID);
    expect(cards()).toHaveLength(1);

    await answerCard("deny");
    const refused = await call(key, PAID);
    expect(refused.status).toBe(403);
    expect(refused.text).toContain("said no");
    expect(cards()).toHaveLength(1);
    expect(sent).toEqual([]);
  });
});

describe("a choice that is already a person's stays as it is", () => {
  const caller = (over: Partial<HarnessCaller> = {}): HarnessCaller => ({
    keyId: "ak_pick",
    sessionKey: SESSION,
    harness: "claude",
    agentId: "main",
    ...over,
  });
  const listed = (over: Partial<HarnessCaller> = {}) =>
    openHarnessPool({ apiKeyId: "ak_pick", provider: "anthropic", modelId: PAID, caller: caller(over) }).walkOptions
      .listed;

  it("a model a person picked for the chat is served with no question, and only that model", () => {
    seed();
    expect(listed()).toEqual([]);
    expect(listed({ personModel: { provider: "anthropic", id: PAID } })).toEqual([A1]);
    expect(listed({ personModel: { provider: "anthropic", id: PLAN } })).toEqual([]);
  });

  it("an account that bills for every model and is on for Chat is served with no question", () => {
    const at = { mode: "pay_per_use" as const, by: "operator" as const, at: SET_AT };
    seed({
      accountPlace: { [A1]: "routable" },
      ownerBilling: { [A1]: { default: at } },
      accountYes: { [A1]: { chat: { by: "operator", at: 1, via: "page", phrase: "pay_per_use" } } },
    });
    expect(listed()).toEqual([A1]);
  });

  it.each([
    { who: "a person", by: undefined, expected: { provider: "anthropic", id: PAID } },
    { who: "an agent", by: "agent" as const, expected: undefined },
    { who: "a routing rule", by: "rule" as const, expected: undefined },
  ])("the chat's model picked by $who", ({ by, expected }) => {
    const entry = {
      acp: { agent: "claude", modelPinned: true, runtimeOptions: { model: `anthropic/${PAID}` } },
      providerOverride: "anthropic",
      modelOverride: PAID,
      ...(by ? { modelInitiatedBy: by } : {}),
    } as unknown as SessionEntry;
    const seat = { keyId: "ak_pick", resource: "harness:claude", sessionKey: SESSION, agentId: "main" } as SeatKeyRow;
    const found = resolveHarnessCaller("ak_pick", {
      seatOf: () => ({ ...seat, claimId: "harness-session:x" }),
      entryOf: () => entry,
    });
    expect(found?.personModel).toEqual(expected);
  });
});

describe("a model that bills though nobody set its billing: one a local Ollama passes on to Ollama Cloud", () => {
  const OLLAMA = "ollama:default";
  const CLOUD = "example-large:cloud";
  const open = (modelId: string) =>
    openHarnessPool({
      apiKeyId: "ak_ollama",
      provider: "ollama",
      modelId,
      caller: { keyId: "ak_ollama", sessionKey: SESSION, harness: "claude", agentId: "main" },
    });
  const seedOllama = () =>
    seed(
      {
        profiles: { [OLLAMA]: { type: "api_key", provider: "ollama", key: "ollama-local" } },
        accountPlace: { [OLLAMA]: "routable" },
        ownerBilling: undefined,
      },
      [OLLAMA],
    );

  it("is asked about, and the yes holds for exactly that model", async () => {
    seedOllama();
    expect(open("llama3.2:3b").walkOptions.listed).toEqual([OLLAMA]);
    const waits = open(CLOUD);
    expect(waits.walkOptions.listed).toEqual([]);
    expect(await waits.modelWaits?.(true)).toBe(
      `ollama/${CLOUD} runs on Ollama Cloud, where it can add to your bill, and waits for the operator's yes, so nothing was sent. The operator was asked on a card. Try again once they allow it, or use another model.`,
    );
    expect(cards().map((card) => card.change)).toMatchObject([
      { rowKey: `ollama/${CLOUD}`, accounts: [{ profileId: OLLAMA, ollamaCloud: true }] },
    ]);

    expect((await answerCard("approve")).ok).toBe(true);
    expect(open(CLOUD).walkOptions.listed).toEqual([OLLAMA]);
    expect(open("another-large:cloud").walkOptions.listed).toEqual([]);
  });

  it("is not asked about again after a No in the same chat", async () => {
    seedOllama();
    await open(CLOUD).modelWaits?.(true);
    await answerCard("deny");
    expect(await open(CLOUD).modelWaits?.(true)).toContain("said no");
    expect(cards()).toHaveLength(1);
    expect(open(CLOUD).walkOptions.listed).toEqual([]);
  });
});
