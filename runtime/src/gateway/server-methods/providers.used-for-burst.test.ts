/**
 * Burst regression test for `providers.usedFor` at mai's scale (20 accounts,
 * 17 concurrent `providers.usedFor` calls from one Accounts page load).
 *
 * Without in-flight deduplication in `currentProviderOrders()` and a store read
 * scope inside `modelPurposesPayload()`, all 17 concurrent calls run
 * `modelPurposesPayload()` back-to-back in one synchronous event-loop turn and
 * reload `auth-profiles.json` hundreds of times (blocking the loop for >3s on
 * mai).
 */
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useBundledProviderPlugins } from "../../../test/helpers/bundled-provider-plugins.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import type { GatewayClient } from "./types.js";

vi.mock("../../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([]);

const { clearRuntimeAuthProfileStoreSnapshots, ensuredAuthProfileStoreLoadCount, saveAuthProfileStore } =
  await import("../../agents/auth-profiles/store.js");
const { forgetProviderOrders } = await import("./kind-positions.js");
const { providerPlacesHandlers } = await import("./providers-places.js");
const { modelPurposesPayload } = await import("./model-purposes.js");

const HOUR = 60 * 60 * 1000;

let dir: string;
let previousStateDir: string | undefined;
let previousConfigPath: string | undefined;
let previousSingleStore: string | undefined;

function maiSizedStore(): { store: AuthProfileStore; burstProfileIds: string[] } {
  const future = Date.now() + 8 * HOUR;
  const oauth = (provider: string) => ({
    type: "oauth" as const,
    provider,
    access: "test-access-token",
    refresh: "test-refresh-token",
    expires: future,
  });
  const apiKey = (provider: string) => ({
    type: "api_key" as const,
    provider,
    key: "test-only-key", // secret-scan-ok: fixture
  });
  const profiles: AuthProfileStore["profiles"] = {
    "anthropic:d4": oauth("anthropic"),
    "anthropic:d2": oauth("anthropic"),
    "anthropic:d3": oauth("anthropic"),
    "anthropic:d1": oauth("anthropic"),
    "anthropic:frank": oauth("anthropic"),
    "openai-codex:sent": oauth("openai-codex"),
    "cliproxy:default": apiKey("cliproxy"),
    "player-one-provider:default": apiKey("player-one-provider"),
    "xai:me": oauth("xai"),
    "xai:api-key": apiKey("xai"),
    "openai:g1": apiKey("openai"),
    "openrouter:default": apiKey("openrouter"),
    "typesafe:default": apiKey("typesafe"),
    "google:default": apiKey("google"),
    "brave:default": apiKey("brave"),
    "elevenlabs:default": apiKey("elevenlabs"),
    "kimi:default": apiKey("kimi"),
    "player-one-dev-fake:default": apiKey("player-one-dev-fake"),
    "google-antigravity:wsl": { type: "machine", provider: "google-antigravity", nodeId: "wsl" } as never,
    "google-antigravity:dev": { type: "machine", provider: "google-antigravity", nodeId: "dev" } as never,
  };
  const burstProfileIds = Object.keys(profiles).slice(0, 17);
  return {
    store: { version: 1, profiles },
    burstProfileIds,
  };
}

const operatorUi = {
  connect: {
    client: { id: "player-one-control-ui", displayName: "Player One", version: "1", platform: "test", mode: "ui" },
  },
} as GatewayClient;

async function callUsedFor(profileId: string) {
  const respond = vi.fn();
  await providerPlacesHandlers["providers.usedFor"]({
    params: { profileId },
    respond: respond as never,
    context: {} as never,
    client: operatorUi,
    req: { type: "req", id: profileId, method: "providers.usedFor" },
    isWebchatConnect: () => false,
  } as never);
  return respond.mock.calls[0] as [boolean, Record<string, unknown>?, { message?: string }?];
}

beforeEach(() => {
  forgetProviderOrders();
  clearRuntimeAuthProfileStoreSnapshots();
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  previousConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
  previousSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
  process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "used-for-burst-"));
  const cfgPath = path.join(dir, "1p.json");
  fs.writeFileSync(cfgPath, JSON.stringify({ plugins: { enabled: false } }));
  process.env.PLAYER_ONE_STATE_DIR = dir;
  process.env.PLAYER_ONE_CONFIG_PATH = cfgPath;
  const agentDir = path.join(dir, "agents", "main", "agent");
  fs.mkdirSync(agentDir, { recursive: true });
  const { store } = maiSizedStore();
  saveAuthProfileStore(store, agentDir);
});

afterEach(() => {
  forgetProviderOrders();
  clearRuntimeAuthProfileStoreSnapshots();
  for (const [key, value] of [
    ["PLAYER_ONE_STATE_DIR", previousStateDir],
    ["PLAYER_ONE_CONFIG_PATH", previousConfigPath],
    ["PLAYER_ONE_AUTH_SINGLE_STORE", previousSingleStore],
  ] as const) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("providers.usedFor burst (20 accounts, 17 concurrent calls)", () => {
  it("coalesces provider-order reads and bounds auth-store loads across a 17-call burst", async () => {
    const { burstProfileIds } = maiSizedStore();
    expect(burstProfileIds).toHaveLength(17);

    // Warm module/catalogue caches once outside the timed burst (matching a live gateway).
    modelPurposesPayload();
    forgetProviderOrders();

    const loadsBefore = ensuredAuthProfileStoreLoadCount();
    const t0 = performance.now();
    // Schedule a 0ms timer right before the burst; it cannot run until the
    // synchronous/microtask work blocking the event loop finishes.
    const timerLag = new Promise<number>((resolve) => {
      setTimeout(() => resolve(performance.now() - t0), 0);
    });

    const results = await Promise.all(burstProfileIds.map((id) => callUsedFor(id)));

    const wallMs = performance.now() - t0;
    const loads = ensuredAuthProfileStoreLoadCount() - loadsBefore;
    const eventLoopBlockMs = await timerLag;

    // Diagnostic line captured in runner output for before/after verification.
    console.log(
      `[usedfor-burst] accounts=20 burst=17 wallMs=${wallMs.toFixed(1)} eventLoopBlockMs=${eventLoopBlockMs.toFixed(1)} storeLoads=${loads}`,
    );

    expect(results.every(([ok]) => ok)).toBe(true);
    // At most 1 store load per request (17) + 1 scoped load inside modelPurposesPayload (1)
    // plus small margin; without dedup + read scoping this exceeds 6,000 loads.
    expect(loads).toBeLessThanOrEqual(40);
  });

  it("opens an auth-store read scope inside modelPurposesPayload for every caller", () => {
    const loadsBefore = ensuredAuthProfileStoreLoadCount();
    const payload = modelPurposesPayload();
    const loads = ensuredAuthProfileStoreLoadCount() - loadsBefore;
    expect(payload.revision).toBeGreaterThan(0);
    // One scoped auth-store load across all purposes/providers instead of dozens.
    expect(loads).toBeLessThanOrEqual(2);
  });
});
