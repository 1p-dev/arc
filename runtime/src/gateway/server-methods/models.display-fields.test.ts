import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearRuntimeAuthProfileStoreSnapshots } from "../../agents/auth-profiles/store.js";
import type { ModelCatalogEntry } from "../../agents/model-catalog.js";
import { clearRouterUpstreams, setRouterUpstreams } from "../../agents/providers/router-upstreams.js";
import { closeProvidersStore, setProvidersDbPathForTests } from "../../agents/providers/store.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "../../agents/routing/store.js";
import { clearConfigCache } from "../../config/config.js";
import { createTempHomeEnv } from "../../test-utils/temp-home.js";
import { modelsHandlers } from "./models.js";

// The chat picker's details card reads the output limit, knowledge cutoff,
// retirement date and docs link off both models.list and models.get. The
// handlers stamp their own annotations onto copies of the catalogue entries;
// this pins that they pass the catalogue's display fields through untouched.

const DISPLAY = {
  maxTokens: 128_000,
  knowledgeCutoff: "2026-03",
  retiresOn: "2026-11-30",
  docs: "https://example.com/models/test-a",
};

const CATALOG: ModelCatalogEntry[] = [
  { id: "test-a", name: "Test A", provider: "openai", contextWindow: 400_000, ...DISPLAY },
  { id: "test-b", name: "Test B", provider: "openai" },
  { id: "test-image", name: "Test Image", provider: "openai", capabilities: { chat: "unsupported", image: "native" } },
];

async function call(method: "models.list" | "models.get", params: Record<string, unknown>) {
  const respond = vi.fn();
  await modelsHandlers[method]({
    params,
    respond: respond as never,
    context: { loadGatewayModelCatalog: async () => CATALOG } as never,
    client: null,
    req: { type: "req", id: "req-1", method },
    isWebchatConnect: () => false,
  });
  const [ok, payload] = respond.mock.calls[0] as [boolean, unknown];
  expect(ok).toBe(true);
  return payload;
}

describe("models.list and models.get display fields", () => {
  let root: string;
  let tempHome: Awaited<ReturnType<typeof createTempHomeEnv>>;

  beforeEach(async () => {
    tempHome = await createTempHomeEnv("models-display-");
    clearConfigCache();
    root = fs.mkdtempSync(path.join(os.tmpdir(), "models-display-db-"));
    setRoutingDbPathForTests(path.join(root, "routing.db"));
    setProvidersDbPathForTests(path.join(root, "providers.db"));
  });

  afterEach(async () => {
    clearRouterUpstreams();
    clearRuntimeAuthProfileStoreSnapshots();
    closeRoutingStore();
    setRoutingDbPathForTests(null);
    closeProvidersStore();
    setProvidersDbPathForTests(null);
    clearConfigCache();
    await tempHome.restore();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("models.list says which rows are chat models: a specialist the catalogue grades out of chat is not", async () => {
    const { models } = (await call("models.list", {})) as {
      models: Array<ModelCatalogEntry & { chatCapable?: boolean }>;
    };
    expect(models.find((m) => m.id === "test-a")?.chatCapable).toBe(true);
    expect(models.find((m) => m.id === "test-image")?.chatCapable).toBe(false);
  });

  it("models.list sends what is behind each router it has rows from, once, and nothing for a router it has none from", async () => {
    const declared = {
      id: "codex",
      company: "openai",
      kind: "subscription" as const,
      label: "Codex",
      plan: "plus",
      accounts: [
        { ref: "2910a1b2c3d4e5f6", label: "codex-owner@example.test", status: "active" as const }, // pii-ok: fake address
        { ref: "39c28a174fb2990e", label: "codex-two@example.test", status: "cooling" as const, retryAt: 1 }, // pii-ok: fake address
      ],
      models: ["test-a"],
      source: "management" as const,
    };
    setRouterUpstreams("openai", [declared]);
    setRouterUpstreams("cliproxy-absent", [
      { ...declared, id: "claude-code", company: "anthropic", label: "Claude Code" },
    ]);
    const reply = (await call("models.list", {})) as { routers?: Array<{ provider: string; upstreams: unknown[] }> };
    // Ids, labels, kinds, plan, the account count and the worst state: never an account, its label or its handle.
    const { accounts: _accounts, ...shown } = declared;
    expect(reply.routers).toEqual([
      { provider: "openai", upstreams: [{ ...shown, accountCount: 2, worstStatus: "cooling" }] },
    ]);
    expect(JSON.stringify(reply)).not.toMatch(/example\.test|2910a1b2c3d4e5f6/u);

    clearRouterUpstreams();
    expect(((await call("models.list", {})) as { routers?: unknown }).routers).toBeUndefined();
  });

  it("models.list carries them, and a row without them carries none", async () => {
    const { models } = (await call("models.list", {})) as { models: ModelCatalogEntry[] };
    expect(models.find((m) => m.id === "test-a")).toMatchObject(DISPLAY);
    const bare = models.find((m) => m.id === "test-b");
    expect(bare).toBeDefined();
    for (const key of Object.keys(DISPLAY)) {
      expect(bare && key in bare, key).toBe(false);
    }
  });

  it("models.get carries them", async () => {
    const { model } = (await call("models.get", { provider: "openai", id: "test-a" })) as {
      model: ModelCatalogEntry | null;
    };
    expect(model).toMatchObject(DISPLAY);
  });

  // T-01ba3cb8b672: the chat's model chip says "Pay per use" for a model that bills per use, fallback or not, from
  // the billing phrase models.get sends: the same phrase models.list gives the row.
  it("models.get carries the row's billing phrase, as models.list gives it", async () => {
    const { models } = (await call("models.list", {})) as { models: Array<{ id: string; billing?: string }> };
    const listed = models.find((m) => m.id === "test-a")?.billing;
    const { model } = (await call("models.get", { provider: "openai", id: "test-a" })) as {
      model: { billing?: string } | null;
    };
    expect(listed).toBeTypeOf("string");
    expect(model?.billing).toBe(listed);
  });
});

