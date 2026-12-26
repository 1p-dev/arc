/**
 * The offer to move a saved default, on a direct Claude account that has never called the newer model: what its own
 * model list has to say for the offer to be raised, and how that list is asked for. Only the provider's fetch is faked;
 * the credential, the row and the provider's headers are resolved as a call's are.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import anthropicSubscriptionPlugin from "../../extensions/anthropic-subscription/index.js";
import anthropicPlugin from "../../extensions/anthropic/index.js";
import { useBundledProviderPlugins } from "../../test/helpers/bundled-provider-plugins.js";
import { recommendMovedModel } from "../../test/helpers/default-model-move.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  ensureAuthProfileStore,
  saveAuthProfileStore,
} from "../agents/auth-profiles/store.js";
import type { AuthProfileCredential, AuthProfileStore } from "../agents/auth-profiles/types.js";
import { setProvidersDbPathForTests } from "../agents/providers/store.js";
import { writeAccountPool } from "../agents/routing/pools-store.js";
import { flushRouterCaches } from "../agents/routing/router.js";
import { closeRoutingStore, setRoutingDbPathForTests, writeRoutingTable } from "../agents/routing/store.js";
import {
  clearModelAccountRefusals,
  isModelServedByAccount,
  noteModelRefusedByAccount,
  recordModelRefusedByAccount,
} from "../canon/model-account-refusal.js";
import { bundledCatalogue, replaceCatalogue } from "../catalog/catalogue-holder.js";
import { clearConfigCache, clearRuntimeConfigSnapshot, loadConfig } from "../config/config.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
import { anAccountListsModel } from "./account-model-list.js";
import { DEFAULT_MODEL_MOVE, offerDefaultModelMove } from "./default-model-move.js";

vi.mock("../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([anthropicPlugin, anthropicSubscriptionPlugin]);

const { from, to } = DEFAULT_MODEL_MOVE;
const DAY = 24 * 60 * 60_000;
const home = fs.mkdtempSync(path.join(os.tmpdir(), "account-model-list-"));
let installs = 0;

const KEY: AuthProfileCredential = { type: "api_key", provider: "anthropic", key: "sk-ant-api03-test" }; // secret-scan-ok: inert fixture
const OTHER_KEY: AuthProfileCredential = { type: "api_key", provider: "anthropic", key: "sk-ant-api03-other" }; // secret-scan-ok: inert fixture
const SIGN_IN: AuthProfileCredential = {
  type: "oauth",
  provider: "anthropic",
  access: "sk-ant-oat01-test", // secret-scan-ok: inert fixture
  refresh: "sk-ant-ort01-test", // secret-scan-ok: inert fixture
  expires: Date.now() + 30 * DAY,
};

type Asked = { method: string; url: string; headers: Headers; redirect: string };
const asked: Asked[] = [];
let answer: () => Response | Promise<Response>;

const list = (...ids: string[]) => Response.json({ data: ids.map((id) => ({ type: "model", id })), has_more: false });

function install(
  profiles: Record<string, AuthProfileCredential>,
  opts: { entry?: string; place?: Record<string, string>; config?: Record<string, unknown> } = {},
): void {
  installs += 1;
  const dir = path.join(home, `install-${installs}`);
  fs.mkdirSync(dir, { recursive: true });
  setRoutingDbPathForTests(path.join(dir, "routing.db"));
  setProvidersDbPathForTests(path.join(dir, "providers.db"));
  setOrchestrationDbPathForTests(path.join(dir, "orchestration.db"));
  fs.writeFileSync(
    path.join(home, ".1p", "1p.json"),
    JSON.stringify({
      agents: { list: [{ id: "main" }] },
      plugins: { enabled: true, allow: [anthropicPlugin.id, anthropicSubscriptionPlugin.id] },
      ...opts.config,
    }),
  );
  clearRuntimeConfigSnapshot();
  clearConfigCache();
  const ids = Object.keys(profiles);
  const at = "2026-12-01T00:00:00Z";
  const each = <T>(value: T): Record<string, T> => Object.fromEntries(ids.map((id) => [id, value]));
  saveAuthProfileStore({
    version: 1,
    profiles,
    arcUse: each({ allowed: true, by: "operator", at }),
    accountPlace: { ...each("routable"), ...opts.place },
    ownerBilling: each({ default: { mode: "flat_rate", by: "operator", at }, models: {} }),
  } as AuthProfileStore);
  writeAccountPool({
    id: "default",
    name: "Default",
    isDefault: true,
    strategy: { kind: "inherit" },
    accountOrder: ids,
  });
  writeRoutingTable({ default: { models: [opts.entry ?? `anthropic/${from}`] } });
  flushRouterCaches();
}

/** The list read alone, for one account. */
const listedBy = (profileId: string) =>
  anAccountListsModel({
    cfg: loadConfig(),
    store: ensureAuthProfileStore(undefined, { allowKeychainPrompt: false }),
    provider: "anthropic",
    modelId: to,
    profileIds: [profileId],
  });

beforeEach(() => {
  vi.stubEnv("HOME", home);
  vi.stubEnv("PLAYER_ONE_STATE_DIR", path.join(home, ".1p"));
  fs.mkdirSync(path.join(home, ".1p"), { recursive: true });
  recommendMovedModel();
  clearModelAccountRefusals();
  asked.length = 0;
  answer = () => list(to, from);
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    asked.push({ method: request.method, url: request.url, headers: request.headers, redirect: request.redirect });
    return await answer();
  });
});

afterEach(() => {
  vi.useRealTimers();
  closeOrchestrationDb();
  clearRuntimeAuthProfileStoreSnapshots();
  replaceCatalogue(bundledCatalogue());
});

afterAll(() => {
  setOrchestrationDbPathForTests(null);
  setRoutingDbPathForTests(null);
  setProvidersDbPathForTests(null);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
});

describe("the offer on a direct Claude account", () => {
  it("is raised when an API key's list names the newer model, and asks with the key alone", async () => {
    install({ "anthropic:key": KEY });
    expect(await offerDefaultModelMove()).toBe(true);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({
      method: "GET",
      url: "https://api.anthropic.com/v1/models?limit=1000",
      redirect: "manual",
    });
    expect(asked[0].headers.get("x-api-key")).toBe("sk-ant-api03-test"); // secret-scan-ok: inert fixture
    expect(asked[0].headers.get("authorization")).toBeNull();
    // Being listed is no proof of being served: what decides for a coding harness is untouched.
    expect(isModelServedByAccount({ provider: "anthropic", modelId: to, profileId: "anthropic:key" })).toBe(false);
  });

  // The offer itself is held back from direct sign-ins for now (`heldByDirectSignIn`), so their list is asked for here alone.
  it("asks for a sign-in's list as its calls are made", async () => {
    install({ "anthropic:sign-in": SIGN_IN });
    expect(await offerDefaultModelMove()).toBe(false);
    // Nor a setup token's, saved as an API key.
    install({ "anthropic:key": { ...KEY, key: "sk-ant-oat01-test" } as AuthProfileCredential }); // secret-scan-ok: inert fixture
    expect(await offerDefaultModelMove()).toBe(false);
    expect(asked).toEqual([]);
    install({ "anthropic:sign-in": SIGN_IN });
    expect(await listedBy("anthropic:sign-in")).toBe(true);
    expect(asked[0].headers.get("authorization")).toBe("Bearer sk-ant-oat01-test"); // secret-scan-ok: inert fixture
    expect(asked[0].headers.get("x-api-key")).toBeNull();
    expect(asked[0].headers.get("anthropic-beta")).toContain("oauth-2025-04-20");
  });

  it.each<[string, () => Response | Promise<Response>]>([
    ["doesn't name the model", () => list(from)],
    ["is refused", () => Response.json({ error: { message: "not for this sign-in" } }, { status: 403 })],
    ["is moved elsewhere", () => new Response(null, { status: 302, headers: { location: "https://example.com/" } })],
    ["isn't a list", () => Response.json({ models: [to] })],
    ["isn't JSON", () => new Response("<html>")],
    ["never arrives", () => Promise.reject(new TypeError("fetch failed"))],
  ])("isn't raised when the list %s, and asks again only a day later, restarts included", async (_name, first) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    install({ "anthropic:key": KEY });
    answer = first;
    expect(await offerDefaultModelMove()).toBe(false);
    expect(await offerDefaultModelMove()).toBe(false);
    closeRoutingStore();
    answer = () => list(to);
    vi.setSystemTime(Date.now() + DAY - 60_000);
    expect(await offerDefaultModelMove()).toBe(false);
    expect(asked).toHaveLength(1);
    vi.setSystemTime(Date.now() + 2 * 60_000);
    expect(await offerDefaultModelMove()).toBe(true);
    expect(asked).toHaveLength(2);
  });

  it("asks only accounts chats may use by themselves, and stops at the first that lists it", async () => {
    install(
      { "anthropic:kept-out": OTHER_KEY, "anthropic:first": KEY, "anthropic:second": KEY },
      { place: { "anthropic:kept-out": "not_routable" } },
    );
    expect(await offerDefaultModelMove()).toBe(true);
    expect(asked.map((request) => request.headers.get("x-api-key"))).toEqual(["sk-ant-api03-test"]);
  });

  it("asks only the account the default names", async () => {
    install({ "anthropic:key": KEY, "anthropic:other": OTHER_KEY }, { entry: `anthropic/${from}@anthropic:other` });
    expect(await offerDefaultModelMove()).toBe(true);
    expect(asked.map((request) => request.headers.get("x-api-key"))).toEqual(["sk-ant-api03-other"]);
  });

  const REFUSED = { provider: "anthropic", modelId: to, profileId: "anthropic:key" };
  it.each([
    ["a not-found", () => recordModelRefusedByAccount({ ...REFUSED, kind: "not_found" })],
    ["a refusal an account's failure noted", () => noteModelRefusedByAccount(REFUSED)],
  ])("asks another account, not one that answered the model with %s", async (_name, refuse) => {
    install({ "anthropic:key": KEY, "anthropic:other": OTHER_KEY });
    refuse();
    expect(await offerDefaultModelMove()).toBe(true);
    expect(asked.map((request) => request.headers.get("x-api-key"))).toEqual(["sk-ant-api03-other"]);
  });

  it("doesn't ask an account that refused the model, nor when the default wouldn't move", async () => {
    install({ "anthropic:key": KEY });
    noteModelRefusedByAccount({ provider: "anthropic", modelId: to, profileId: "anthropic:key" });
    expect(await offerDefaultModelMove()).toBe(false);
    clearModelAccountRefusals();
    writeRoutingTable({ default: { auto: true } });
    expect(await offerDefaultModelMove()).toBe(false);
    recommendMovedModel({ recommended: from });
    writeRoutingTable({ default: { models: [`anthropic/${from}`] } });
    expect(await offerDefaultModelMove()).toBe(false);
    expect(asked).toEqual([]);
  });

  it.each([
    ["a sign-in", SIGN_IN],
    ["a key", KEY],
  ])(
    "asks the same address rule as a chat's sign-in, and sends nothing to another address: %s",
    async (_name, account) => {
      install(
        { "anthropic:account": account },
        {
          config: { models: { providers: { anthropic: { baseUrl: "https://proxy.example.com/claude", models: [] } } } },
        },
      );
      expect(await listedBy("anthropic:account")).toBe(false);
      expect(asked).toEqual([]);
    },
  );

  it("isn't raised when the default was changed while the list was read", async () => {
    install({ "anthropic:key": KEY });
    answer = () => {
      writeRoutingTable({ default: { models: ["openai/gpt-6"] } });
      return list(to);
    };
    expect(await offerDefaultModelMove()).toBe(false);
  });
});
