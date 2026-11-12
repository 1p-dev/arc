import { describe, expect, it } from "vitest";
import { clearRuntimeConfigSnapshot, loadConfig, readConfigFileSnapshot, setRuntimeConfigSnapshot } from "./config.js";
import { withTempHomeConfig } from "./test-helpers.js";
import { PlayerOneSchema } from "./zod-schema.js";

describe("config compaction settings", () => {
  it("preserves safeguard compaction values", async () => {
    await withTempHomeConfig(
      {
        agents: {
          defaults: {
            compaction: {
              mode: "safeguard",
              reserveTokensFloor: 12_345,
              identifierPolicy: "custom",
              identifierInstructions: "Keep ticket IDs unchanged.",
              reportInstructions: "Emphasise decisions and unresolved asks.",
              qualityGuard: {
                enabled: true,
                maxRetries: 2,
              },
            },
          },
        },
      },
      async () => {
        const cfg = loadConfig();

        expect(cfg.agents?.defaults?.compaction?.reserveTokensFloor).toBe(12_345);
        expect(cfg.agents?.defaults?.compaction?.mode).toBe("safeguard");
        expect(cfg.agents?.defaults?.compaction?.reserveTokens).toBeUndefined();
        expect(cfg.agents?.defaults?.compaction?.keepRecentTokens).toBeUndefined();
        expect(cfg.agents?.defaults?.compaction?.identifierPolicy).toBe("custom");
        expect(cfg.agents?.defaults?.compaction?.identifierInstructions).toBe("Keep ticket IDs unchanged.");
        expect(cfg.agents?.defaults?.compaction?.reportInstructions).toBe("Emphasise decisions and unresolved asks.");
        expect(cfg.agents?.defaults?.compaction?.qualityGuard?.enabled).toBe(true);
        expect(cfg.agents?.defaults?.compaction?.qualityGuard?.maxRetries).toBe(2);
      },
    );
  });

  it("preserves active compaction values and accepts the deprecated truncation key", async () => {
    await withTempHomeConfig(
      {
        agents: {
          defaults: {
            compaction: {
              reserveTokens: 15_000,
              keepRecentTokens: 12_000,
              trigger: { percent: 80 },
              summary: { tokens: 6_000 },
              idle: { enabled: false, percent: 30 },
              reportOutputAllowanceTokens: 1_500,
              openaiServerCompaction: true,
              truncateAfterCompaction: true,
            },
          },
        },
      },
      async () => {
        const cfg = loadConfig();
        expect(cfg.agents?.defaults?.compaction?.reserveTokens).toBe(15_000);
        expect(cfg.agents?.defaults?.compaction?.keepRecentTokens).toBe(12_000);
        expect(cfg.agents?.defaults?.compaction?.trigger).toEqual({ percent: 80 });
        expect(cfg.agents?.defaults?.compaction?.summary).toEqual({ tokens: 6_000 });
        expect(cfg.agents?.defaults?.compaction?.idle).toEqual({ enabled: false, percent: 30 });
        expect(cfg.agents?.defaults?.compaction?.reportOutputAllowanceTokens).toBe(1_500);
        expect(cfg.agents?.defaults?.compaction?.openaiServerCompaction).toBe(true);
        expect(cfg.agents?.defaults?.compaction?.truncateAfterCompaction).toBe(true);
      },
    );
  });

  it("accepts the deprecated compaction model field for compatibility", async () => {
    await withTempHomeConfig(
      {
        agents: {
          defaults: {
            compaction: {
              model: "legacy-provider/legacy-compactor",
            },
          },
        },
      },
      async () => {
        const cfg = loadConfig();
        expect(cfg.agents?.defaults?.compaction?.model).toBe("legacy-provider/legacy-compactor");
      },
    );
  });

  it("defaults compaction mode to safeguard", async () => {
    await withTempHomeConfig(
      {
        agents: {
          defaults: {
            compaction: {
              reserveTokensFloor: 9000,
            },
          },
        },
      },
      async () => {
        const cfg = loadConfig();

        expect(cfg.agents?.defaults?.compaction?.mode).toBe("safeguard");
        expect(cfg.agents?.defaults?.compaction?.reserveTokensFloor).toBe(9000);
      },
    );
  });

  // tenant-1a2b3c4e 2026-09-13: the on-disk config had agents.defaults but no
  // compaction block. loadConfig() said "safeguard"; the snapshot the gateway
  // pins after a config write did not, so every compaction on the tenant ran
  // through pi's own compactor (37 of 37 entries fromHook=false) and the
  // divider found no report under the marker's operation id.
  it("carries the safeguard default on the snapshot config", async () => {
    await withTempHomeConfig(
      {
        agents: {
          defaults: {
            thinkingDefault: "low",
          },
        },
      },
      async () => {
        const snapshot = await readConfigFileSnapshot();

        expect(snapshot.valid).toBe(true);
        expect(snapshot.config.agents?.defaults?.compaction?.mode).toBe("safeguard");
        // The write baseline stays at the on-disk shape.
        expect(snapshot.resolved.agents?.defaults?.compaction).toBeUndefined();
      },
    );
  });

  it("carries the safeguard default on a runtime snapshot pinned from the on-disk shape", async () => {
    await withTempHomeConfig(
      {
        agents: {
          defaults: {
            thinkingDefault: "low",
          },
        },
      },
      async () => {
        const source = { agents: { defaults: { thinkingDefault: "low" as const } } };
        try {
          setRuntimeConfigSnapshot(source, source);
          expect(loadConfig().agents?.defaults?.compaction?.mode).toBe("safeguard");
        } finally {
          clearRuntimeConfigSnapshot();
        }
      },
    );
  });

  it("preserves recent turn safeguard values through loadConfig()", async () => {
    await withTempHomeConfig(
      {
        agents: {
          defaults: {
            compaction: {
              mode: "safeguard",
              recentTurnsPreserve: 4,
            },
          },
        },
      },
      async () => {
        const cfg = loadConfig();
        expect(cfg.agents?.defaults?.compaction?.recentTurnsPreserve).toBe(4);
      },
    );
  });

  it("preserves oversized quality guard retry values for runtime clamping", async () => {
    await withTempHomeConfig(
      {
        agents: {
          defaults: {
            compaction: {
              qualityGuard: {
                maxRetries: 99,
              },
            },
          },
        },
      },
      async () => {
        const cfg = loadConfig();
        expect(cfg.agents?.defaults?.compaction?.qualityGuard?.maxRetries).toBe(99);
      },
    );
  });

  it.each([
    { name: "the trigger when full", compaction: { trigger: "full" } },
    { name: "a summary as a share of the window", compaction: { summary: { percent: 30 } } },
    { name: "idle with only its threshold", compaction: { idle: { percent: 60 } } },
  ])("accepts $name", ({ compaction }) => {
    expect(PlayerOneSchema.safeParse({ agents: { defaults: { compaction } } }).success).toBe(true);
  });

  it.each([
    { name: "a trigger percentage of 0", compaction: { trigger: { percent: 0 } } },
    { name: "a trigger percentage over 100", compaction: { trigger: { percent: 101 } } },
    { name: "a trigger given as a bare number", compaction: { trigger: 50 } },
    { name: "a fractional percentage", compaction: { trigger: { percent: 50.5 } } },
    { name: "a summary over half the window", compaction: { summary: { percent: 51 } } },
    { name: "a summary in both forms at once", compaction: { summary: { tokens: 1_000, percent: 10 } } },
    { name: "a summary of no tokens", compaction: { summary: { tokens: 0 } } },
    { name: "idle switched on by a string", compaction: { idle: { enabled: "yes" } } },
    { name: "the removed triggerTokens", compaction: { triggerTokens: 70_000 } },
  ])("refuses $name", ({ compaction }) => {
    expect(PlayerOneSchema.safeParse({ agents: { defaults: { compaction } } }).success).toBe(false);
  });

  it("rejects report instructions above the bounded operator template limit", () => {
    const parsed = PlayerOneSchema.safeParse({
      agents: {
        defaults: {
          compaction: {
            reportInstructions: "x".repeat(4_001),
          },
        },
      },
    });
    expect(parsed.success).toBe(false);
  });
});
