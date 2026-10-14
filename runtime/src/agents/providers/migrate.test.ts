import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { migrateProvidersStore, seedProvidersStoreAfterRecovery } from "./migrate.js";
import {
  closeProvidersStore,
  deleteProvider,
  providersStoreMigratedFrom,
  readProviders,
  resetProvidersStoreFailure,
  setProvidersDbPathForTests,
  upsertProvider,
} from "./store.js";

const cfgWith = (providers: Record<string, unknown>): PlayerOneConfig =>
  ({ models: { providers } }) as unknown as PlayerOneConfig;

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
    migrateProvidersStore(cfgWith({ vllm: { baseUrl: "http://config-url", api: "openai-completions" } }));
    expect(readProviders().find((p) => p.id === "vllm")?.baseUrl).toBe("http://operator-url");
  });

  it("seeds on recovery when the first boot's open failed (#585)", () => {
    // A first boot whose store cannot open: every write throws, the marker is
    // never stamped, and boot's seed silently accomplishes nothing. #561 then
    // reopens the store on the next cache flush -- into an empty store, which
    // the instance serves as the operator's provider list until it restarts.
    const blocked = path.join(root, "blocked.db");
    fs.mkdirSync(blocked); // a directory is not an openable database
    setProvidersDbPathForTests(blocked);

    const cfg = cfgWith({
      anthropic: { models: [] },
      vllm: { baseUrl: "http://127.0.0.1:8000", api: "openai-completions" },
    });
    const bootAttempt = migrateProvidersStore(cfg);
    expect(bootAttempt.migrated).toBe(false);
    expect(providersStoreMigratedFrom()).toBeUndefined();
    expect(readProviders()).toHaveLength(0);

    // The store becomes openable at the same path, exactly as a transient
    // lock or a full disk clearing would leave it.
    fs.rmdirSync(blocked);
    resetProvidersStoreFailure();
    seedProvidersStoreAfterRecovery(cfg);

    expect(
      readProviders()
        .map((p) => p.id)
        .toSorted(),
    ).toEqual(["anthropic", "vllm"]);
    expect(providersStoreMigratedFrom()).toBe("models.providers");
  });

  it("does not re-seed a store an operator deliberately emptied (#585)", () => {
    // The marker, not emptiness, is the gate: a store that was seeded and then
    // cleared by the operator must stay cleared.
    migrateProvidersStore(cfgWith({ anthropic: { models: [] } }));
    expect(readProviders()).toHaveLength(1);
    for (const provider of readProviders()) {
      deleteProvider(provider.id);
    }
    expect(readProviders()).toHaveLength(0);

    resetProvidersStoreFailure();
    seedProvidersStoreAfterRecovery(cfgWith({ anthropic: { models: [] } }));

    expect(readProviders()).toHaveLength(0);
  });
});
