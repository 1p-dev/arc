// The auth single-store auto-detects ON from the dev box's real ~/.1p auth-profiles.json, so a test using a temp
// agentDir would read and write the canonical HOME store. Module scope, above the imports (see
// pi-model-discovery.stored-endpoint.test.ts).
process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import githubCopilotPlugin from "../../extensions/github-copilot/index.js";
import opencodeGoPlugin from "../../extensions/opencode-go/index.js";
import opencodePlugin from "../../extensions/opencode/index.js";
import playerOneModelsPlugin from "../../extensions/player-one-models/index.js";
import playerOneProviderPlugin from "../../extensions/player-one-provider/index.js";
import vercelAiGatewayPlugin from "../../extensions/vercel-ai-gateway/index.js";
import { useBundledProviderPlugins } from "../../test/helpers/bundled-provider-plugins.js";
import { realCatalogue } from "../../test/helpers/models.js";
import type { PlayerOneConfig } from "../config/config.js";
import { saveAuthProfileStore } from "./auth-profiles.js";
import { resolveModel } from "./pi-embedded-runner/model.js";
import { AuthProfilesCredentialStore, discoverModels } from "./pi-model-discovery.js";
import { KNOWN_PROVIDERS } from "./providers/known-providers.js";

// Bundled plugins through vitest's own import, not the plugin loader: the
// loader would jiti-transpile the runtime's source graph behind them, 40-120 s
// on a busy runner (test/helpers/bundled-provider-plugins.ts).
vi.mock("../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([
  githubCopilotPlugin,
  opencodePlugin,
  opencodeGoPlugin,
  playerOneModelsPlugin,
  playerOneProviderPlugin,
  vercelAiGatewayPlugin,
]);

/**
 * #164, the curated row owns its wire (operator ruling, 22 Nov 2026). Connecting a built-in provider on Accounts
 * stores its KNOWN_PROVIDERS entry's API and base URL, which the providers overlay turns into
 * `cfg.models.providers.<id>`; a provider whose catalogue rows use several wires once sent every row on that one API
 * and host (OpenCode Zen's Claude rows on Chat Completions under /zen/v1). Every such provider is connected here as
 * Accounts connects it, which is also what every older build stored, and every row is resolved through the registry.
 * The keys are fake and never sent.
 */

const FIXTURE_KEY = "fixture-key-never-sent"; // secret-scan-ok: inert fixture

/** The built-in providers whose rows the catalogue puts on more than one wire. */
const MULTI_WIRE = Object.values(KNOWN_PROVIDERS)
  .filter((known) => known.curated)
  .map((known) => known.id)
  .filter((id) => new Set(rowsOf(id).map((row) => row.row.api)).size > 1);

function rowsOf(provider: string) {
  return realCatalogue.all().filter((row) => row.provider === provider && row.row.api && row.row.cost);
}

let agentDir: string;
let modelRegistry: Awaited<ReturnType<typeof discoverModels>>;

// One registry for the file: building one takes most of a minute on the runners.
beforeAll(async () => {
  agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "row-owns-wire-"));
  const profiles = Object.fromEntries(
    MULTI_WIRE.map((provider) => [`${provider}:default`, { type: "api_key" as const, provider, key: FIXTURE_KEY }]),
  );
  saveAuthProfileStore({ version: 1, profiles }, agentDir);
  modelRegistry = await discoverModels(new AuthProfilesCredentialStore({}), agentDir);
});

afterAll(() => {
  fs.rmSync(agentDir, { recursive: true, force: true });
});

/** A provider's connection as the overlay hands it over: a base URL, an API, and no model rows. */
function connected(provider: string, connection: { api?: string; baseUrl: string }): PlayerOneConfig {
  return { models: { providers: { [provider]: { ...connection, models: [] } } } } as unknown as PlayerOneConfig;
}

/** What Accounts stores for a built-in provider: its entry's API and base URL. */
function storedOnAccounts(provider: string): PlayerOneConfig {
  const known = KNOWN_PROVIDERS[provider];
  return connected(provider, { ...(known.api ? { api: known.api } : {}), baseUrl: known.baseUrl });
}

describe("a built-in provider whose rows use several wires, connected on Accounts", () => {
  it("is every provider the bug named, so the rule is held where it bit", () => {
    expect(MULTI_WIRE).toEqual(
      expect.arrayContaining(["opencode", "opencode-go", "vercel-ai-gateway", "github-copilot"]),
    );
  });

  it.each(MULTI_WIRE)("%s sends each row on the row's own wire", (provider) => {
    const cfg = storedOnAccounts(provider);
    for (const row of rowsOf(provider)) {
      const { model, error } = resolveModel(provider, row.id, agentDir, cfg, { modelRegistry });
      expect(error, row.id).toBeUndefined();
      expect(model?.api, row.id).toBe(row.row.api);
    }
  });

  it.each(MULTI_WIRE.filter((provider) => KNOWN_PROVIDERS[provider].baseUrlByApi))(
    "%s sends each row to the path its entry gives the row's wire",
    (provider) => {
      const known = KNOWN_PROVIDERS[provider];
      const cfg = storedOnAccounts(provider);
      for (const row of rowsOf(provider)) {
        const { model } = resolveModel(provider, row.id, agentDir, cfg, { modelRegistry });
        expect(model?.baseUrl, row.id).toBe(known.baseUrlByApi?.[row.row.api ?? ""] ?? known.baseUrl);
      }
    },
  );
});

describe("an API the operator set on a built-in provider", () => {
  it("is the wire of every row, its default's own wire included", () => {
    const known = KNOWN_PROVIDERS.opencode;
    const chosen = rowsOf("opencode")
      .map((row) => row.row.api)
      .find((api) => api && api !== known.api);
    expect(chosen).toBeDefined();
    const cfg = connected("opencode", { api: chosen, baseUrl: known.baseUrl });
    for (const row of rowsOf("opencode")) {
      expect(resolveModel("opencode", row.id, agentDir, cfg, { modelRegistry }).model?.api, row.id).toBe(chosen);
    }
  });
});
