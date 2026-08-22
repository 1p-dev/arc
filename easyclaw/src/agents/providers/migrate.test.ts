import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/config.js";
import { migrateProvidersStore } from "./migrate.js";
import {
  closeProvidersStore,
  providersStoreMigratedFrom,
  readProviders,
  setProvidersDbPathForTests,
  upsertProvider,
} from "./store.js";

const cfgWith = (providers: Record<string, unknown>): OpenClawConfig =>
  ({ models: { providers } }) as unknown as OpenClawConfig;

describe("migrateProvidersStore", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "providers-migrate-"));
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

  it("seeds the store and stamps the marker", () => {
    const result = migrateProvidersStore(
      cfgWith({
        anthropic: { models: [] },
        vllm: { baseUrl: "http://127.0.0.1:8000", api: "openai-completions" },
      }),
    );
    expect(result.migrated).toBe(true);
    expect(result.seeded.toSorted()).toEqual(["anthropic", "vllm"]);
    expect(readProviders()).toHaveLength(2);
    expect(providersStoreMigratedFrom()).toBe("models.providers");
  });

  it("is a no-op on a second run (marker gate)", () => {
    const cfg = cfgWith({ anthropic: { models: [] } });
    migrateProvidersStore(cfg);
    const second = migrateProvidersStore(cfg);
    expect(second.migrated).toBe(false);
    expect(second.reason).toBe("already-migrated");
    expect(readProviders()).toHaveLength(1);
  });

  it("stamps the marker even with no providers to seed", () => {
    const result = migrateProvidersStore(cfgWith({}));
    expect(result.migrated).toBe(true);
    expect(result.seeded).toEqual([]);
    expect(providersStoreMigratedFrom()).toBe("models.providers");
  });

  it("does not overwrite a provider an operator already added via the store", () => {
    upsertProvider(
      {
        id: "vllm",
        type: "vllm",
        baseUrl: "http://operator-url",
        api: "openai-completions",
        enabled: true,
        discovery: true,
      },
      "operator",
    );
    migrateProvidersStore(
      cfgWith({ vllm: { baseUrl: "http://config-url", api: "openai-completions" } }),
    );
    expect(readProviders().find((p) => p.id === "vllm")?.baseUrl).toBe("http://operator-url");
  });
});
