/**
 * A routing entry that names its account by `@profile` (Use in Arc, T-1206, plan section 05): when the account is
 * removed (the router sync dropped `…:via:cliproxy:a2`, and 11 rules and the default chain still
 * named it), the entry is passed over as `account_removed`, never as "not in the model catalogue", and its model is
 * never marked unavailable. When the account is only switched off in Arc, the entry stays and is passed over as
 * `not_used_in_arc`; turned back on, it serves again as written. Both answers follow the credential store at once: the
 * compiled routes are keyed on its generation.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setProvidersDbPathForTests } from "../providers/store.js";
import { flushRouterCaches, primeRouterCatalog, resolveRoute } from "./router.js";
import { readRoutingTable, readUnavailableModelKeys, setRoutingDbPathForTests, writeRoutingTable } from "./store.js";

const held = vi.hoisted(() => ({
  store: { version: 1, profiles: {} } as {
    version: number;
    profiles: Record<string, Record<string, unknown>>;
    arcUse?: Record<string, { allowed: boolean; by: string; at: string }>;
  },
}));
const loadModelCatalog = vi.hoisted(() => vi.fn());
vi.mock("../model-catalog.runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../model-catalog.runtime.js")>()),
  loadModelCatalog: (...args: unknown[]) => loadModelCatalog(...args),
}));
vi.mock("../auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth-profiles/store.js")>()),
  ensureAuthProfileStore: () => held.store,
}));

const { clearRuntimeAuthProfileStoreSnapshots } = await import("../auth-profiles/store.js");

const ROWS = [
  { provider: "anthropic", id: "claude-test-opus", contextWindow: 200_000, input: ["text"], recommended: true },
  { provider: "openai", id: "gpt-test-4", contextWindow: 200_000, input: ["text"], recommended: true },
  { provider: "vendor-on", id: "model-y", contextWindow: 200_000, input: ["text"], recommended: true },
];

const REMOVED = "vendor-off:via:cliproxy:a2";
// The vendor's models came only from the removed router copy: the catalogue has no row for it.
const REMOVED_ENTRY = `vendor-off/model-x@${REMOVED}[high]`;
const OFF = "vendor-on:plan";
const OFF_ENTRY = `vendor-on/model-y@${OFF}`;

async function freshStores(): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "router-removed-account-"));
  setRoutingDbPathForTests(path.join(dir, "routing.db"));
  setProvidersDbPathForTests(path.join(dir, "providers.db"));
  flushRouterCaches();
  loadModelCatalog.mockReset();
  loadModelCatalog.mockResolvedValue(ROWS);
  await primeRouterCatalog({});
}

/** A credential-store write in this process: what the compiled routes are keyed on. */
function storeWritten(): void {
  clearRuntimeAuthProfileStoreSnapshots();
}

afterEach(() => {
  setRoutingDbPathForTests(null);
  setProvidersDbPathForTests(null);
  flushRouterCaches();
  held.store = { version: 1, profiles: {} };
});

describe("a routing entry naming a removed account", () => {
  it("is passed over as account_removed, and its model is never marked unavailable", async () => {
    await freshStores();
    held.store = {
      version: 1,
      profiles: {
        "anthropic:default": { type: "oauth", provider: "anthropic" },
        "openai:default": { type: "api_key", provider: "openai" },
        // The vendor still counts as connected through a sign-in on a computer.
        "vendor-off:node-1": { type: "machine", provider: "vendor-off", nodeId: "node-1" },
      },
    };
    storeWritten();
    writeRoutingTable({
      default: { models: ["anthropic/claude-test-opus[high]", REMOVED_ENTRY, "openai/gpt-test-4[high]"] },
    });

    const route = resolveRoute({ cfg: {}, context: {} });
    expect(route.primary?.provider).toBe("anthropic");
    const dropped = route.dropped ?? [];
    expect(dropped).toContainEqual({ ref: `vendor-off/model-x@${REMOVED}`, reason: "account_removed" });
    expect(dropped.some((row) => row.reason === "not_in_catalog")).toBe(false);
    expect(readUnavailableModelKeys().has("vendor-off/model-x")).toBe(false);
    // The rule itself is not rewritten by routing: cleaning is the removal's (removed-account-entries.ts).
    expect(readRoutingTable().default).toEqual({
      models: ["anthropic/claude-test-opus[high]", REMOVED_ENTRY, "openai/gpt-test-4[high]"],
    });
  });

  it("reads removed as soon as the account leaves the store, with the routes already compiled", async () => {
    await freshStores();
    held.store = {
      version: 1,
      profiles: {
        "anthropic:default": { type: "oauth", provider: "anthropic" },
        "vendor-on:other": { type: "oauth", provider: "vendor-on" },
        [OFF]: { type: "oauth", provider: "vendor-on" },
      },
    };
    storeWritten();
    writeRoutingTable({ default: { models: ["anthropic/claude-test-opus", OFF_ENTRY] } });
    const before = resolveRoute({ cfg: {}, context: {} });
    expect((before.dropped ?? []).some((row) => row.reason === "account_removed")).toBe(false);

    const { [OFF]: _gone, ...rest } = held.store.profiles;
    held.store = { ...held.store, profiles: rest };
    storeWritten();
    const after = resolveRoute({ cfg: {}, context: {} });
    expect(after.dropped ?? []).toContainEqual({ ref: OFF_ENTRY, reason: "account_removed" });
  });
});

describe("a routing entry naming an account off in Arc", () => {
  it("stays in the rule, is passed over as not_used_in_arc, and serves again once turned back on", async () => {
    await freshStores();
    held.store = {
      version: 1,
      profiles: {
        "anthropic:default": { type: "oauth", provider: "anthropic" },
        [OFF]: { type: "oauth", provider: "vendor-on" },
      },
      arcUse: { [OFF]: { allowed: false, by: "operator", at: "2026-12-06T18:00:00.000Z" } },
    };
    storeWritten();
    writeRoutingTable({ default: { models: ["anthropic/claude-test-opus", OFF_ENTRY] } });

    const off = resolveRoute({ cfg: {}, context: {} });
    expect(off.dropped ?? []).toContainEqual({ ref: OFF_ENTRY, reason: "not_used_in_arc" });
    expect(off.fallbacks).not.toContain("vendor-on/model-y");
    expect(readRoutingTable().default).toEqual({ models: ["anthropic/claude-test-opus", OFF_ENTRY] });

    held.store = { ...held.store, arcUse: { [OFF]: { allowed: true, by: "operator", at: "2026-12-06T18:05:00.000Z" } } };
    storeWritten();
    const on = resolveRoute({ cfg: {}, context: {} });
    expect((on.dropped ?? []).some((row) => row.ref === OFF_ENTRY)).toBe(false);
    expect(on.fallbacks).toContain("vendor-on/model-y");
  });
});
