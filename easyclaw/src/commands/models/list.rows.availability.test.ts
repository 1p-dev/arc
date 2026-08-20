import { describe, expect, it } from "vitest";
import type { AuthProfileStore } from "../../agents/auth-profiles.js";
import type { ModelAvailabilityLookup } from "../../agents/availability-annotation.js";
import type { OpenClawConfig } from "../../config/config.js";
import { appendDiscoveredRows } from "./list.rows.js";
import type { ModelRow } from "./list.types.js";

// The CLI `models list` is a SEPARATE consumer of the availability collector
// from the agent's models tool (#488): both render the same verdict, and both
// would fail independently, so each carries its own pin. Here the row tag.
describe("models list rows render the availability verdict (#488)", () => {
  const cfg = {} as OpenClawConfig;
  const authStore: AuthProfileStore = { version: 1, profiles: {} };
  const models = [
    { provider: "anthropic", id: "claude-opus-5", name: "Opus", input: ["text"], contextWindow: 1_000_000 },
    { provider: "google", id: "gemini-3-pro", name: "Gemini", input: ["text"], contextWindow: 1_000_000 },
  ] as never[];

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
    const byKey = new Map(rows.map((row) => [row.key, row]));
    expect(byKey.get("anthropic/claude-opus-5")?.tags).toContain("off:provider");
    expect(byKey.get("google/gemini-3-pro")?.tags ?? []).not.toContain("off:provider");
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
    const byKey = new Map(rows.map((row) => [row.key, row]));
    expect(byKey.get("anthropic/claude-opus-5")?.tags).toContain("cooled");
    expect(byKey.get("google/gemini-3-pro")?.tags).toContain("off:account");
  });

  it("leaves rows untagged when no lookup is supplied (fail-open)", () => {
    const rows: ModelRow[] = [];
    appendDiscoveredRows({
      rows,
      models,
      context: { cfg, authStore, configuredByKey: new Map(), discoveredKeys: new Set(), filter: {} },
    });
    for (const row of rows) {
      expect(row.tags.some((tag) => tag.startsWith("off"))).toBe(false);
    }
  });
});
