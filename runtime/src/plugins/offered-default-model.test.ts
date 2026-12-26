import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { realCatalogue } from "../../test/helpers/models.js";
import { ensureAuthProfileStore, saveAuthProfileStore } from "../agents/auth-profiles/store.js";
import { setProvidersDbPathForTests, upsertProvider } from "../agents/providers/store.js";
import { writeAccountPool } from "../agents/routing/pools-store.js";
import { flushRouterCaches } from "../agents/routing/router.js";
import { setRoutingDbPathForTests, writeRoutingTable } from "../agents/routing/store.js";
import type { PlayerOneConfig } from "../config/config.js";
import { routingLeadsWithOfferedModel } from "./offered-default-model.js";
import { createProviderApiKeyAuthMethod } from "./provider-api-key-auth.js";

vi.mock("../canon/provider-extension-installed.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  isProviderExtensionInstalled: () => true,
}));

const OFFERED = realCatalogue.recommended("anthropic");
const DEFAULT_POOL = {
  id: "default",
  name: "Default",
  isDefault: true,
  strategy: { kind: "inherit" },
} as const;

function connect(id: string, provider: string): void {
  const store = ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
  saveAuthProfileStore({
    ...store,
    profiles: { ...store.profiles, [id]: { type: "api_key", provider, key: "sk-test" } }, // secret-scan-ok: inert fixture
    accountPlace: { ...store.accountPlace, [id]: "routable" },
    arcUse: { ...store.arcUse, [id]: { allowed: true, by: "operator", at: "2026-12-01T00:00:00Z" } },
  });
}
let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "offered-default-"));
  vi.stubEnv("PLAYER_ONE_STATE_DIR", dir);
  setRoutingDbPathForTests(path.join(dir, "routing.db"));
  setProvidersDbPathForTests(path.join(dir, "providers.db"));
  // The process keeps the last store it read: an account from the case before would still be connected.
  saveAuthProfileStore({ version: 1, profiles: {} });
  flushRouterCaches();
});

afterEach(() => {
  setRoutingDbPathForTests(null);
  setProvidersDbPathForTests(null);
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

function saved(cfg: PlayerOneConfig | null | undefined): string | undefined {
  const model = cfg?.agents?.defaults?.model;
  return typeof model === "string" ? model : model?.primary;
}

describe("the default model setup offers", () => {
  it("is not saved when it is only the recommended model routing leads with", async () => {
    expect(await routingLeadsWithOfferedModel({}, OFFERED.ref)).toBe(true);
  });

  it("is saved when it is another model of the provider", async () => {
    const other = realCatalogue.where(
      "another Anthropic row",
      (row) => row.provider === "anthropic" && !row.recommended,
    );
    expect(await routingLeadsWithOfferedModel({}, other.ref)).toBe(false);
  });

  it("is saved over a default someone saved before, in the config or the routing table", async () => {
    const cfg = { agents: { defaults: { model: { primary: "openai/gpt-test" } } } } as PlayerOneConfig;
    expect(await routingLeadsWithOfferedModel(cfg, OFFERED.ref)).toBe(false);
    writeRoutingTable({ default: { models: ["openai/gpt-test"] } });
    expect(await routingLeadsWithOfferedModel({}, OFFERED.ref)).toBe(false);
  });

  it("is saved for a provider that would lose the lead to the next one connected", async () => {
    expect(await routingLeadsWithOfferedModel({}, realCatalogue.recommended("kimi").ref)).toBe(false);
  });

  it("is saved when another provider stands first in the Default pool", async () => {
    connect("kimi:key", "kimi");
    writeAccountPool({ ...DEFAULT_POOL, accountOrder: ["kimi:key"] });
    expect(await routingLeadsWithOfferedModel({}, OFFERED.ref)).toBe(false);
    connect("anthropic:key", "anthropic");
    writeAccountPool({ ...DEFAULT_POOL, accountOrder: ["anthropic:key", "kimi:key"] });
    expect(await routingLeadsWithOfferedModel({}, OFFERED.ref)).toBe(true);
  });

  it("is saved before the first start when another provider is connected, as no pool says who leads", async () => {
    connect("kimi:key", "kimi");
    expect(await routingLeadsWithOfferedModel({}, OFFERED.ref)).toBe(false);
  });

  it("is saved over saved fallbacks, which would be the whole default without it", async () => {
    const cfg = { agents: { defaults: { model: { fallbacks: ["openai/gpt-test"] } } } } as PlayerOneConfig;
    expect(await routingLeadsWithOfferedModel(cfg, OFFERED.ref)).toBe(false);
  });

  it("is saved when another provider leads", async () => {
    upsertProvider({ id: "kimi", type: "kimi", enabled: true, discovery: false }, "operator");
    writeRoutingTable({ providerOrder: ["kimi", "anthropic"] });
    expect(await routingLeadsWithOfferedModel({}, OFFERED.ref)).toBe(false);
  });

  it("is left out of the config by setup that asks no questions", async () => {
    const setup = async (config: PlayerOneConfig) =>
      await createProviderApiKeyAuthMethod({
        providerId: "anthropic",
        methodId: "api-key",
        label: "Anthropic API key",
        optionKey: "anthropicApiKey",
        flagName: "--anthropic-api-key",
        envVar: "ANTHROPIC_API_KEY",
        promptMessage: "Enter Anthropic API key",
        defaultModel: OFFERED.ref,
      }).runNonInteractive?.({
        config,
        opts: {},
        agentDir: dir,
        resolveApiKey: async () => ({ key: "sk-ant-test", source: "profile" }), // secret-scan-ok: inert fixture
        toApiKeyCredential: () => null,
      } as never);
    expect(saved(await setup({}))).toBeUndefined();
    const chosen = { agents: { defaults: { model: { primary: "openai/gpt-test" } } } } as PlayerOneConfig;
    expect(saved(await setup(chosen))).toBe(OFFERED.ref);
  });
});
