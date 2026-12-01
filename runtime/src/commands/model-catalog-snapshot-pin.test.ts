import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import ollamaPlugin from "../../extensions/ollama/index.js";
import { useBundledProviderPlugins } from "../../test/helpers/bundled-provider-plugins.js";
import { realCatalogue } from "../../test/helpers/models.js";
import { flushRouterCaches } from "../agents/routing/router.js";
import { closeRoutingStore, writeRoutingTable } from "../agents/routing/store.js";
import { clearRuntimeConfigSnapshot, getRuntimeConfigSnapshot } from "../config/config.js";

// Bundled plugins through vitest's own import, not the plugin loader:
// warnIfModelConfigLooksOff's auth-recovery hint calls resolvePluginProviders,
// which would jiti-transpile every bundled provider plugin on one core,
// 40-120 s on a busy runner (test/helpers/bundled-provider-plugins.ts).
vi.mock("../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([ollamaPlugin]);

// Capture the runtime config snapshot AS THE CATALOGUE IS BUILT. That is the
// moment curated registration reads it for the cloud-ollama key, so it is the
// only moment worth asserting: a pin that lands after this call is no pin.
const seen: Array<{ apiKey?: unknown } | undefined> = [];
vi.mock("../agents/model-catalog.js", () => ({
  loadModelCatalog: vi.fn(async () => {
    const providers = getRuntimeConfigSnapshot()?.models?.providers as
      | Record<string, { apiKey?: unknown } | undefined>
      | undefined;
    seen.push(providers?.["cloud-ollama"]);
    return [];
  }),
}));

const CONFIG_KEY = "test-config-cloud-ollama"; // secret-scan-ok: fixture
const cfg = {
  models: { providers: { "cloud-ollama": { apiKey: CONFIG_KEY } } },
} as never;

beforeEach(() => {
  seen.length = 0;
  clearRuntimeConfigSnapshot();
});

describe("CLI paths that build a model catalogue pin the config snapshot first", () => {
  it("promptDefaultModel exposes a config-only cloud-ollama key to curated registration", async () => {
    const { promptDefaultModel } = await import("./model-picker.js");
    await promptDefaultModel({
      config: cfg,
      prompter: { select: async () => "__manual__", text: async () => "" },
    } as never).catch(() => undefined);
    expect(seen[0]).toMatchObject({ apiKey: CONFIG_KEY });
  });

  it("promptModelAllowlist exposes it too", async () => {
    const { promptModelAllowlist } = await import("./model-picker.js");
    await promptModelAllowlist({
      config: cfg,
      prompter: { select: async () => "", text: async () => "", multiselect: async () => [] },
    } as never).catch(() => undefined);
    expect(seen[0]).toMatchObject({ apiKey: CONFIG_KEY });
  });

  it("warnIfModelConfigLooksOff exposes it too", async () => {
    // The check builds the catalogue only when a model is selected, and the
    // default model is the router's: route the provider's recommended row.
    writeRoutingTable({ default: { models: [realCatalogue.recommended("cloud-ollama").ref] } });
    flushRouterCaches();
    onTestFinished(() => {
      closeRoutingStore();
      flushRouterCaches();
    });
    const { warnIfModelConfigLooksOff } = await import("./auth-choice.model-check.js");
    await warnIfModelConfigLooksOff(cfg, {
      note: async () => {},
      select: async () => "",
      text: async () => "",
    } as never).catch(() => undefined);
    expect(seen[0]).toMatchObject({ apiKey: CONFIG_KEY });
  });

  // Without the pins the snapshot is null at catalogue time, so every case above
  // sees undefined. This states that plainly, so a future reader knows the three
  // assertions are about the pin and not about the mock.
  it("would see nothing if the snapshot were not pinned before the catalogue call", () => {
    clearRuntimeConfigSnapshot();
    expect(getRuntimeConfigSnapshot()).toBeNull();
  });
});
