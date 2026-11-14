import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  closeProvidersStore,
  countProviders,
  deleteProvider,
  getProvider,
  providersStoreRevision,
  readProviders,
  setProviderEnabled,
  setProvidersDbPathForTests,
  upsertProvider,
} from "./store.js";

describe("providers store", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "providers-store-"));
    setProvidersDbPathForTests(path.join(root, "providers.db"));
  });

  afterEach(() => {
    closeProvidersStore();
    setProvidersDbPathForTests(null);
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      // best effort
    }
  });

  it("round-trips a full provider record (point read + list)", () => {
    upsertProvider(
      {
        id: "cloud-ollama",
        type: "cloud-ollama",
        baseUrl: "https://ollama.com",
        api: "ollama",
        enabled: true,
        discovery: false,
        meta: { label: "Cloud Ollama" },
      },
      "operator",
    );

    expect(getProvider("cloud-ollama")).toEqual({
      id: "cloud-ollama",
      type: "cloud-ollama",
      baseUrl: "https://ollama.com",
      api: "ollama",
      enabled: true,
      discovery: false,
      meta: { label: "Cloud Ollama" },
      position: 0,
      // #507: every write records who made it and when.
      updatedAt: expect.any(Number),
      updatedBy: "operator",
    });
    expect(readProviders()).toHaveLength(1);
    expect(getProvider("missing")).toBeUndefined();
  });

  it("preserves booleans, omits empty optionals, and appends new providers last", () => {
    upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator"); // pos 0
    upsertProvider(
      {
        id: "vllm-local",
        type: "vllm",
        baseUrl: "http://127.0.0.1:8000",
        enabled: true,
        discovery: true,
      },
      "operator",
    ); // pos 1

    const vllm = getProvider("vllm-local");
    expect(vllm?.discovery).toBe(true);
    expect(vllm?.position).toBe(1);
    expect(vllm?.api).toBeUndefined();
    expect(vllm?.meta).toBeUndefined();
    // A type-default-connection provider stores null base_url -> undefined.
    expect(getProvider("anthropic")?.baseUrl).toBeUndefined();
    expect(readProviders().map((p) => p.id)).toEqual(["anthropic", "vllm-local"]);
  });

  it("upsert replaces an existing row", () => {
    upsertProvider({ id: "openai", type: "openai", enabled: true, discovery: false }, "operator");
    upsertProvider({ id: "openai", type: "openai", enabled: false, discovery: false }, "operator");
    expect(getProvider("openai")?.enabled).toBe(false);
    expect(countProviders()).toBe(1);
  });

  it("toggles enabled, and a changed provider keeps the place it was added at", () => {
    upsertProvider({ id: "a", type: "openai", enabled: true, discovery: false }, "operator");
    upsertProvider({ id: "b", type: "anthropic", enabled: true, discovery: false }, "operator");
    upsertProvider({ id: "c", type: "google", enabled: true, discovery: false }, "operator");

    setProviderEnabled("b", false, "operator");
    expect(getProvider("b")?.enabled).toBe(false);

    // The only order a provider row has is the order it was added in: an upsert
    // never moves it, and nothing else writes it. The operator's order is the
    // routing store's providerOrder.
    upsertProvider({ id: "a", type: "openai", enabled: false, discovery: false }, "operator");
    expect(readProviders().map((p) => p.id)).toEqual(["a", "b", "c"]);
  });

  it("deletes a provider", () => {
    upsertProvider({ id: "x", type: "openai", enabled: true, discovery: false }, "operator");
    expect(countProviders()).toBe(1);
    deleteProvider("x");
    expect(countProviders()).toBe(0);
    expect(getProvider("x")).toBeUndefined();
  });

  it("bumps the revision on every mutation", () => {
    const r0 = providersStoreRevision();
    upsertProvider({ id: "a", type: "openai", enabled: true, discovery: false }, "operator");
    const r1 = providersStoreRevision();
    expect(r1).toBeGreaterThan(r0);
    setProviderEnabled("a", false, "operator");
    expect(providersStoreRevision()).toBeGreaterThan(r1);
  });

  it("reads empty on a fresh store", () => {
    expect(readProviders()).toEqual([]);
    expect(countProviders()).toBe(0);
    expect(providersStoreRevision()).toBeGreaterThanOrEqual(0);
  });
});
