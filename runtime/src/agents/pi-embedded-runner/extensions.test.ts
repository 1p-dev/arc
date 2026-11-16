import type { Api, Model } from "@earendil-works/pi-ai";
import type { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { type CompactionSettingsEntry, resolveCompactionSettings } from "../compaction-settings.js";
import { getCompactionSafeguardRuntime } from "../pi-extensions/compaction-safeguard-runtime.js";
import compactionSafeguardExtension from "../pi-extensions/compaction-safeguard.js";
import { buildEmbeddedExtensionFactories } from "./extensions.js";

function buildSafeguardFactories(cfg: PlayerOneConfig, entry?: CompactionSettingsEntry) {
  const sessionManager = {} as SessionManager;
  const model = {
    id: "claude-sonnet-4-20250514",
    contextWindow: 200_000,
  } as Model<Api>;

  const factories = buildEmbeddedExtensionFactories({
    cfg,
    sessionManager,
    provider: "anthropic",
    modelId: "claude-sonnet-4-20250514",
    model,
    compactionSettings: resolveCompactionSettings({ config: cfg, sessionKey: "agent:main:chat:one", entry }),
  });

  return { factories, sessionManager };
}

function expectSafeguardRuntime(
  cfg: PlayerOneConfig,
  expectedRuntime: {
    safeguardEnabled?: boolean;
    qualityGuardEnabled: boolean;
    qualityGuardMaxRetries?: number;
    reportInstructions?: string;
  },
) {
  const { factories, sessionManager } = buildSafeguardFactories(cfg);

  expect(factories).toContain(compactionSafeguardExtension);
  expect(getCompactionSafeguardRuntime(sessionManager)).toMatchObject(expectedRuntime);
}

describe("buildEmbeddedExtensionFactories", () => {
  it("keeps explicit default mode on Pi-native compaction", () => {
    const cfg = {
      agents: { defaults: { compaction: { mode: "default" } } },
    } as PlayerOneConfig;
    const { factories, sessionManager } = buildSafeguardFactories(cfg);

    expect(factories).not.toContain(compactionSafeguardExtension);
    expect(getCompactionSafeguardRuntime(sessionManager)).toBeNull();
  });

  it("does not opt safeguard mode into quality-guard retries", () => {
    const cfg = {
      agents: {
        defaults: {
          compaction: {
            mode: "safeguard",
          },
        },
      },
    } as PlayerOneConfig;
    expectSafeguardRuntime(cfg, {
      safeguardEnabled: true,
      qualityGuardEnabled: false,
    });
  });

  it("wires explicit safeguard quality-guard runtime flags", () => {
    const cfg = {
      agents: {
        defaults: {
          compaction: {
            mode: "safeguard",
            qualityGuard: {
              enabled: true,
              maxRetries: 2,
            },
            reportInstructions: "Prioritise unresolved asks.",
          },
        },
      },
    } as PlayerOneConfig;
    expectSafeguardRuntime(cfg, {
      qualityGuardEnabled: true,
      qualityGuardMaxRetries: 2,
      reportInstructions: "Prioritise unresolved asks.",
    });
  });

  it("gives the separate compactor the session's summary size, from the one resolver", () => {
    const cfg = {
      agents: { defaults: { compaction: { mode: "safeguard", summary: { tokens: 6_000 } } } },
    } as PlayerOneConfig;

    expect(getCompactionSafeguardRuntime(buildSafeguardFactories(cfg).sessionManager)).toMatchObject({
      checkpointOutputAllowanceTokens: 6_000,
    });
    // The session's own value wins, and a percentage is of the whole window.
    const own = buildSafeguardFactories(cfg, { compaction: { summary: { percent: 10 } } });
    expect(getCompactionSafeguardRuntime(own.sessionManager)).toMatchObject({
      checkpointOutputAllowanceTokens: 20_000,
    });
  });

  it("never asks the separate compactor for more summary than the model can write", () => {
    const cfg = { agents: { defaults: { compaction: { mode: "safeguard" } } } } as PlayerOneConfig;
    const sessionManager = {} as SessionManager;

    buildEmbeddedExtensionFactories({
      cfg,
      sessionManager,
      provider: "ollama",
      modelId: "small",
      model: { id: "small", contextWindow: 128_000, maxTokens: 8_192 } as Model<Api>,
      compactionSettings: resolveCompactionSettings({ config: cfg }),
    });

    expect(getCompactionSafeguardRuntime(sessionManager)).toMatchObject({ checkpointOutputAllowanceTokens: 4_096 });
  });
});
