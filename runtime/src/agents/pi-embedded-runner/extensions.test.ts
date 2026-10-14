import type { Api, Model } from "@earendil-works/pi-ai";
import type { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { getCompactionSafeguardRuntime } from "../pi-extensions/compaction-safeguard-runtime.js";
import compactionSafeguardExtension from "../pi-extensions/compaction-safeguard.js";
import { buildEmbeddedExtensionFactories } from "./extensions.js";

function buildSafeguardFactories(cfg: PlayerOneConfig) {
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
});
