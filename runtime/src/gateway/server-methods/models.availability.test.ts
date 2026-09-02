import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearRuntimeAuthProfileStoreSnapshots } from "../../agents/auth-profiles/store.js";
import type { ModelCatalogEntry } from "../../agents/model-catalog.js";
import {
  closeProvidersStore,
  setProvidersDbPathForTests,
  upsertProvider,
} from "../../agents/providers/store.js";
import {
  closeRoutingStore,
  setModelIgnored,
  setRoutingDbPathForTests,
} from "../../agents/routing/store.js";
import { clearConfigCache } from "../../config/config.js";
import { createTempHomeEnv } from "../../test-utils/temp-home.js";
import { modelsHandlers } from "./models.js";

// The routed annotation's handler mapping shipped without handler-level
// coverage (a recorded gap); the availability sibling does not repeat that.
// This drives the REAL handler with a small injected catalog and real (temp)
// domain stores -- one module graph, so the stores the test seeds are the
// stores the handler reads (the e2e harness duplicates mocked module graphs
// and cannot make that guarantee, per routing/store.ts's own note).

const CATALOG: ModelCatalogEntry[] = [
  { id: "gpt-test-z", name: "Z", provider: "openai" },
  { id: "gpt-test-a", name: "A", provider: "openai" },
  { id: "claude-test-a", name: "CA", provider: "anthropic" },
];

type AnnotatedEntry = ModelCatalogEntry & {
  availability?: {
    state: string;
    level?: string;
    reason?: string;
    source?: string;
    until?: number;
    providerIntentOff?: true;
  };
};

async function listModels(): Promise<AnnotatedEntry[]> {
  const respond = vi.fn();
  await modelsHandlers["models.list"]({
    params: {},
    respond: respond as never,
    context: { loadGatewayModelCatalog: async () => CATALOG } as never,
    client: null,
    req: { type: "req", id: "req-1", method: "models.list" },
    isWebchatConnect: () => false,
  });
  const [ok, payload] = respond.mock.calls[0] as [boolean, { models: AnnotatedEntry[] }?];
  expect(ok).toBe(true);
  return payload?.models ?? [];
}

describe("models.list availability annotation (ruling 23)", () => {
  let root: string;
  let tempHome: Awaited<ReturnType<typeof createTempHomeEnv>>;

  beforeEach(async () => {
    tempHome = await createTempHomeEnv("models-availability-");
    clearConfigCache();
    root = fs.mkdtempSync(path.join(os.tmpdir(), "models-availability-db-"));
    setRoutingDbPathForTests(path.join(root, "routing.db"));
    setProvidersDbPathForTests(path.join(root, "providers.db"));
  });

  afterEach(async () => {
    clearRuntimeAuthProfileStoreSnapshots();
    closeRoutingStore();
    setRoutingDbPathForTests(null);
    closeProvidersStore();
    setProvidersDbPathForTests(null);
    clearConfigCache();
    await tempHome.restore();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("stamps flagged entries and leaves the rest bare", async () => {
    setModelIgnored("openai/gpt-test-z", true);

    const models = await listModels();
    const ignored = models.find((m) => m.provider === "openai" && m.id === "gpt-test-z");
    expect(ignored?.availability).toEqual({
      state: "unavailable",
      level: "model",
      reason: "model_ignored",
      source: "operator",
    });

    // Untouched entries carry NO availability property at all -- additive,
    // absent means usable-as-today (old-UI/old-gateway degradation path).
    const sibling = models.find((m) => m.provider === "openai" && m.id === "gpt-test-a");
    expect(sibling).toBeDefined();
    expect(sibling && "availability" in sibling).toBe(false);
  });

  it("carries the provider intent-off flag through the handler (D4 window)", async () => {
    upsertProvider(
      { id: "anthropic", type: "anthropic", enabled: false, discovery: false },
      "operator",
    );

    const models = await listModels();
    const anthropic = models.find((m) => m.provider === "anthropic");
    // Supersedes `{ state: "available", providerIntentOff: true }`. 446d9d243
    // retired the providerIntentOff flag when #488 made the provider switch
    // enforceable: "available" was literally true while dispatch still served a
    // switched-off provider, and the flag named that gap. Dispatch now refuses,
    // so "unavailable" is the true word and the gap the flag described cannot
    // occur. Ruling 23 governs VISIBILITY (switched-off models stay listed, never
    // hidden) -- level "provider" IS its "true reason at its level".
    expect(anthropic?.availability).toEqual({
      state: "unavailable",
      level: "provider",
      reason: "provider_disabled",
      source: "operator",
    });
    const openai = models.find((m) => m.provider === "openai" && m.id === "gpt-test-a");
    expect(openai && "availability" in openai).toBe(false);
  });
});
