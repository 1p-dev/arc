import { describe, expect, it, vi } from "vitest";
import playerOneModelsPlugin from "../../../extensions/player-one-models/index.js";
import { useBundledProviderPlugins } from "../../../test/helpers/bundled-provider-plugins.js";
import type { AuthProfileStore } from "../../agents/auth-profiles.js";
import type { ModelAvailabilityLookup } from "../../agents/availability-annotation.js";
import { recommendedModelForProvider } from "../../catalog/curated-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { appendDiscoveredRows } from "./list.rows.js";
import type { ModelRow } from "./list.types.js";

// Bundled plugins through vitest's own import, not the plugin loader:
// appendDiscoveredRows asks shouldSuppressBuiltInModel, which loads
// player-one-models through jiti on one core, 40-120 s on a busy runner
// (test/helpers/bundled-provider-plugins.ts).
vi.mock("../../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([playerOneModelsPlugin]);

// The CLI `models list` is a SEPARATE consumer of the availability collector
// from the agent's models tool (#488): both render the same verdict, and both
// would fail independently, so each carries its own pin. Here the row tag.
describe("models list rows render the availability verdict (#488)", () => {
  const cfg = {} as PlayerOneConfig;
  const authStore: AuthProfileStore = { version: 1, profiles: {} };
  // Both fixture ids must be CURATED. appendDiscoveredRows drops a built-in
  // provider's uncurated model, so an id the catalogue does not carry never
  // becomes a row at all. This was google/gemini-3-pro, which has never been
  // curated in any revision, and the row's silent ABSENCE is what broke the tag
  // assertions below. Derive the google id so a catalogue move cannot repeat it.
  const anthropicId = recommendedModelForProvider("anthropic");
  const googleId = recommendedModelForProvider("google");
  if (!anthropicId || !googleId) {
    throw new Error("expected recommended models for anthropic and google");
  }
  const anthropicKey = `anthropic/${anthropicId}`;
  const googleKey = `google/${googleId}`;
  const models = [
    { provider: "anthropic", id: anthropicId, name: "Opus", input: ["text"], contextWindow: 1_000_000 },
    { provider: "google", id: googleId, name: "Gemini", input: ["text"], contextWindow: 1_000_000 },
  ] as never[];

  // A missing row must FAIL here rather than fall through to a `?? []` default.
  // An assertion that cannot tell "untagged" from "absent" is exactly the false
  // pass that let this drift sit green while the row was being dropped.
  const requireRow = (rows: ModelRow[], key: string): ModelRow => {
    const row = rows.find((candidate) => candidate.key === key);
    expect(row, `${key} must be rendered as a row`).toBeDefined();
    return row as ModelRow;
  };

  it("tags a switched-off provider's rows off:provider and leaves others untagged", () => {
    const availabilityFor: ModelAvailabilityLookup = (provider) =>
      provider === "anthropic"
        ? { state: "unavailable", level: "provider", reason: "provider_disabled", source: "operator" }
        : undefined;
    const rows: ModelRow[] = [];
    appendDiscoveredRows({
      rows,
      models,
      context: {
        cfg,
        authStore,
        configuredByKey: new Map(),
        discoveredKeys: new Set(),
        availabilityFor,
        filter: {},
      },
    });
    expect(requireRow(rows, anthropicKey).tags).toContain("off:provider");
    expect(requireRow(rows, googleKey).tags).not.toContain("off:provider");
  });

  it("renders cooled and account-level verdicts with their own tags", () => {
    const availabilityFor: ModelAvailabilityLookup = (provider) =>
      provider === "anthropic"
        ? { state: "cooled", level: "account", reason: "cooled", source: "automatic", until: 1 }
        : { state: "unavailable", level: "account", reason: "account_disabled", source: "operator" };
    const rows: ModelRow[] = [];
    appendDiscoveredRows({
      rows,
      models,
      context: {
        cfg,
        authStore,
        configuredByKey: new Map(),
        discoveredKeys: new Set(),
        availabilityFor,
        filter: {},
      },
    });
    expect(requireRow(rows, anthropicKey).tags).toContain("cooled");
    expect(requireRow(rows, googleKey).tags).toContain("off:account");
  });

  it("leaves rows untagged when no lookup is supplied (fail-open)", () => {
    const rows: ModelRow[] = [];
    appendDiscoveredRows({
      rows,
      models,
      context: { cfg, authStore, configuredByKey: new Map(), discoveredKeys: new Set(), filter: {} },
    });
    // Guard the loop: an empty `rows` would satisfy it vacuously, which is the
    // same blind spot as the `?? []` default above.
    expect(rows).toHaveLength(models.length);
    for (const row of rows) {
      expect(row.tags.some((tag) => tag.startsWith("off"))).toBe(false);
    }
  });
});
