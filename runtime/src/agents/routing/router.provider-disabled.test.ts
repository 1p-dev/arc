import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { resetLogger, setLoggerOverride } from "../../logging/logger.js";
import { setProvidersDbPathForTests, upsertProvider } from "../providers/store.js";

const storedAccounts = vi.hoisted(() => ({
  profiles: {} as Record<string, { type: string; provider: string }>,
}));
vi.mock("../auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth-profiles/store.js")>()),
  ensureAuthProfileStore: () => ({ version: 1, profiles: storedAccounts.profiles }),
}));

const { _routerInternals, flushRouterCaches, resolveRoute } = await import("./router.js");
const { setRoutingDbPathForTests, writeRoutingTable } = await import("./store.js");

/**
 * An operator's `enabled: false` on a provider is INTENT, and its intended
 * effect is provider-wide. That intent lives in exactly one place -- the
 * providers-store row -- but `connectedProviderIds` builds its answer from
 * THREE contributions, and the switch used to govern only one of them:
 *
 *   1. config `models.providers` rows  -- bypassed the bit entirely
 *   2. providers-store rows            -- honoured it
 *   3. `auth.profiles` provider names  -- bypassed the bit entirely
 *
 * So a stale config row or a leftover auth profile silently resurrected a
 * provider the operator had switched off, and the route kept offering its
 * models. Found by the routing/fallover audit (old tracker #488); the same
 * two bypasses are why a catalogue miss could be recorded against a provider
 * the instance holds no credential for.
 *
 * The guard that matters in the other direction is the last test: the store is
 * NOT an allowlist. A provider with no store row at all is untouched, because
 * "no row" is absence of intent, not intent to disable.
 */

const KIMI = "kimi/k3";
const ZAI = "zai/glm-4.7";
const ANTHROPIC = "anthropic/claude-opus-5";

function freshStores(): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "router-provider-disabled-"));
  setRoutingDbPathForTests(path.join(dir, "routing.db"));
  setProvidersDbPathForTests(path.join(dir, "providers.db"));
  flushRouterCaches();
}

function primeCatalog(): void {
  // Every model under test is KNOWN to the catalogue, so the catalogue-miss
  // branch cannot account for a drop and connectivity is what is measured.
  _routerInternals.primedCatalogForTests = {
    known: new Set([KIMI, ZAI, ANTHROPIC]),
    capabilities: new Map(),
    contextWindows: new Map(),
    inputs: new Map(),
    firstModelByProvider: new Map(),
    signature: "provider-disabled-fixture",
  };
}

function chainOf(route: { primary?: { provider: string; model: string }; fallbacks: string[] }) {
  return [...(route.primary ? [`${route.primary.provider}/${route.primary.model}`] : []), ...route.fallbacks];
}

describe("an operator-disabled provider is disabled by every connection signal", () => {
  beforeEach(() => {
    setLoggerOverride({ level: "silent" });
    freshStores();
    primeCatalog();
  });

  afterEach(() => {
    setRoutingDbPathForTests(null);
    setProvidersDbPathForTests(null);
    _routerInternals.primedCatalogForTests = null;
    storedAccounts.profiles = {};
    flushRouterCaches();
    setLoggerOverride(null);
    resetLogger();
  });

  it("does not let a config row resurrect a disabled provider", () => {
    upsertProvider({ id: "kimi", type: "kimi", enabled: false, discovery: false }, "operator");
    upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
    writeRoutingTable({ default: { models: [KIMI, ANTHROPIC] } });

    // A bare config row with no credential of any kind. `isConnectedConfigProvider`
    // waves through every provider outside the keyless-curated three, so before
    // the fix this alone counted as "connected".
    const cfg = {
      models: { providers: { kimi: {} } },
      auth: { profiles: { "anthropic:default": { provider: "anthropic", mode: "api_key" } } },
    } as unknown as PlayerOneConfig;

    const route = resolveRoute({ cfg, context: {} });

    expect(chainOf(route)).not.toContain(KIMI);
    expect(chainOf(route)).toContain(ANTHROPIC);
    // Intent, reported as intent -- never dressed as a connection problem (#488).
    expect(route.dropped).toEqual(
      expect.arrayContaining([expect.objectContaining({ ref: KIMI, reason: "provider_disabled" })]),
    );
  });

  it("does not let an auth profile resurrect a disabled provider", () => {
    upsertProvider({ id: "zai", type: "zai", enabled: false, discovery: false }, "operator");
    upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
    writeRoutingTable({ default: { models: [ZAI, ANTHROPIC] } });

    // No config row for zai at all -- the stored auth profile is the only other signal.
    storedAccounts.profiles = {
      "anthropic:default": { type: "api_key", provider: "anthropic" },
      "zai:default": { type: "api_key", provider: "zai" },
    };
    const cfg = {} as unknown as PlayerOneConfig;

    const route = resolveRoute({ cfg, context: {} });

    expect(chainOf(route)).not.toContain(ZAI);
    expect(chainOf(route)).toContain(ANTHROPIC);
  });

  it("honours the disable across a provider-id alias", () => {
    // `kimi-code` and `kimi-coding` normalise to `kimi` for auth. A disable
    // written against the canonical id must still bite an aliased profile,
    // or the switch is defeated by spelling.
    upsertProvider({ id: "kimi", type: "kimi", enabled: false, discovery: false }, "operator");
    upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
    writeRoutingTable({ default: { models: [KIMI, ANTHROPIC] } });

    storedAccounts.profiles = {
      "anthropic:default": { type: "api_key", provider: "anthropic" },
      "kimi-code:default": { type: "api_key", provider: "kimi-code" },
    };
    const cfg = {} as unknown as PlayerOneConfig;

    const route = resolveRoute({ cfg, context: {} });

    expect(chainOf(route)).not.toContain(KIMI);
  });

  it("leaves an ENABLED store provider connected through its config row", () => {
    upsertProvider({ id: "kimi", type: "kimi", enabled: true, discovery: false }, "operator");
    upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
    writeRoutingTable({ default: { models: [KIMI, ANTHROPIC] } });

    const cfg = {
      models: { providers: { kimi: {} } },
      auth: { profiles: { "anthropic:default": { provider: "anthropic", mode: "api_key" } } },
    } as unknown as PlayerOneConfig;

    const route = resolveRoute({ cfg, context: {} });

    expect(chainOf(route)).toContain(KIMI);
    expect(chainOf(route)).toContain(ANTHROPIC);
  });

  it("does NOT treat the providers store as an allowlist", () => {
    // The regression this guards: filtering on store rows rather than on an
    // explicit `enabled: false` would strand every provider that has never
    // been written to the store -- which on a config-only instance is all of
    // them. No row means no intent, not intent to disable.
    upsertProvider({ id: "anthropic", type: "anthropic", enabled: false, discovery: false }, "operator");
    writeRoutingTable({ default: { models: [ZAI, ANTHROPIC] } });

    const cfg = {
      models: { providers: { zai: {} } },
    } as unknown as PlayerOneConfig;

    const route = resolveRoute({ cfg, context: {} });

    expect(chainOf(route)).toContain(ZAI);
    expect(chainOf(route)).not.toContain(ANTHROPIC);
  });
});
