import { describe, expect, it, vi } from "vitest";
import {
  applyPiCompactionSettingsFromConfig,
  applyPiAutoCompactionGuard,
  applyPiRetryDefaults,
  DEFAULT_PLAYER_ONE_MANAGED_KEEP_RECENT_TOKENS,
  DEFAULT_EMBEDDED_PI_MAX_RETRIES,
  DEFAULT_PI_COMPACTION_RESERVE_TOKENS_FLOOR,
  isPlayerOneManagedCompactionMode,
  resolveCompactionReserveTokensFloor,
} from "./pi-settings.js";

describe("applyPiCompactionSettingsFromConfig", () => {
  it("bumps reserveTokens when below floor", () => {
    const settingsManager = {
      getCompactionReserveTokens: () => 16_384,
      getCompactionKeepRecentTokens: () => 20_000,
      applyOverrides: vi.fn(),
    };

    const result = applyPiCompactionSettingsFromConfig({ settingsManager });

    expect(result.didOverride).toBe(true);
    expect(result.compaction.reserveTokens).toBe(DEFAULT_PI_COMPACTION_RESERVE_TOKENS_FLOOR);
    expect(settingsManager.applyOverrides).toHaveBeenCalledWith({
      compaction: { reserveTokens: DEFAULT_PI_COMPACTION_RESERVE_TOKENS_FLOOR },
    });
  });

  it("does not override when already above floor and not in safeguard mode", () => {
    const settingsManager = {
      getCompactionReserveTokens: () => 32_000,
      getCompactionKeepRecentTokens: () => 20_000,
      applyOverrides: vi.fn(),
    };

    const result = applyPiCompactionSettingsFromConfig({
      settingsManager,
      cfg: { agents: { defaults: { compaction: { mode: "default" } } } },
    });

    expect(result.didOverride).toBe(false);
    expect(result.compaction.reserveTokens).toBe(32_000);
    expect(settingsManager.applyOverrides).not.toHaveBeenCalled();
  });

  it("applies explicit reserveTokens but still enforces floor", () => {
    const settingsManager = {
      getCompactionReserveTokens: () => 10_000,
      getCompactionKeepRecentTokens: () => 20_000,
      applyOverrides: vi.fn(),
    };

    const result = applyPiCompactionSettingsFromConfig({
      settingsManager,
      cfg: {
        agents: {
          defaults: {
            compaction: { reserveTokens: 12_000, reserveTokensFloor: 20_000 },
          },
        },
      },
    });

    expect(result.compaction.reserveTokens).toBe(20_000);
    expect(settingsManager.applyOverrides).toHaveBeenCalledWith({
      compaction: { reserveTokens: 20_000 },
    });
  });

  it("applies keepRecentTokens when explicitly configured", () => {
    const settingsManager = {
      getCompactionReserveTokens: () => 20_000,
      getCompactionKeepRecentTokens: () => 20_000,
      applyOverrides: vi.fn(),
    };

    const result = applyPiCompactionSettingsFromConfig({
      settingsManager,
      cfg: {
        agents: {
          defaults: {
            compaction: {
              keepRecentTokens: 15_000,
            },
          },
        },
      },
    });

    expect(result.compaction.keepRecentTokens).toBe(15_000);
    expect(settingsManager.applyOverrides).toHaveBeenCalledWith({
      compaction: { keepRecentTokens: 15_000 },
    });
  });

  it("uses the smaller Player One-managed recent-history target when safeguard mode leaves it unset", () => {
    expect(DEFAULT_PLAYER_ONE_MANAGED_KEEP_RECENT_TOKENS).toBe(5_000);
    const settingsManager = {
      getCompactionReserveTokens: () => 25_000,
      getCompactionKeepRecentTokens: () => 20_000,
      applyOverrides: vi.fn(),
    };

    const result = applyPiCompactionSettingsFromConfig({
      settingsManager,
      cfg: { agents: { defaults: { compaction: { mode: "safeguard" } } } },
    });

    expect(result.compaction.keepRecentTokens).toBe(DEFAULT_PLAYER_ONE_MANAGED_KEEP_RECENT_TOKENS);
    expect(settingsManager.applyOverrides).toHaveBeenCalledWith({
      compaction: { keepRecentTokens: DEFAULT_PLAYER_ONE_MANAGED_KEEP_RECENT_TOKENS }, // secret-scan-ok -- token target
    });
  });

  it("treats keepRecentTokens=0 as invalid and uses the managed default", () => {
    const settingsManager = {
      getCompactionReserveTokens: () => 25_000,
      getCompactionKeepRecentTokens: () => 20_000,
      applyOverrides: vi.fn(),
    };

    const result = applyPiCompactionSettingsFromConfig({
      settingsManager,
      cfg: { agents: { defaults: { compaction: { mode: "safeguard", keepRecentTokens: 0 } } } },
    });

    expect(result.compaction.keepRecentTokens).toBe(DEFAULT_PLAYER_ONE_MANAGED_KEEP_RECENT_TOKENS);
    expect(settingsManager.applyOverrides).toHaveBeenCalledWith({
      compaction: { keepRecentTokens: DEFAULT_PLAYER_ONE_MANAGED_KEEP_RECENT_TOKENS }, // secret-scan-ok -- token target
    });
  });
});

describe("applyPiAutoCompactionGuard", () => {
  it("disables Pi's automatic threshold for a managed Player One session", () => {
    const setCompactionEnabled = vi.fn();

    expect(
      applyPiAutoCompactionGuard({
        settingsManager: {
          getCompactionReserveTokens: () => 20_000,
          getCompactionKeepRecentTokens: () => 20_000,
          applyOverrides: vi.fn(),
          setCompactionEnabled,
        },
        managedSession: true,
      }),
    ).toEqual({ supported: true, disabled: true });
    expect(setCompactionEnabled).toHaveBeenCalledWith(false);
  });

  it("leaves Pi settings alone for an unmanaged session", () => {
    const setCompactionEnabled = vi.fn();

    expect(
      applyPiAutoCompactionGuard({
        settingsManager: {
          getCompactionReserveTokens: () => 20_000,
          getCompactionKeepRecentTokens: () => 20_000,
          applyOverrides: vi.fn(),
          setCompactionEnabled,
        },
        managedSession: false,
      }),
    ).toEqual({ supported: true, disabled: false });
    expect(setCompactionEnabled).not.toHaveBeenCalled();
  });
});

describe("isPlayerOneManagedCompactionMode", () => {
  it("owns safeguard mode and leaves explicit default mode Pi-native", () => {
    expect(isPlayerOneManagedCompactionMode("safeguard")).toBe(true);
    expect(isPlayerOneManagedCompactionMode("default")).toBe(false);
    expect(isPlayerOneManagedCompactionMode(undefined)).toBe(false);
  });
});

describe("applyPiRetryDefaults", () => {
  it("applies the platform retry budget when no settings file sets one", () => {
    const settingsManager = {
      getGlobalSettings: () => ({}),
      getProjectSettings: () => ({}),
      applyOverrides: vi.fn(),
    };

    const result = applyPiRetryDefaults({ settingsManager });

    expect(result).toEqual({ didOverride: true, maxRetries: DEFAULT_EMBEDDED_PI_MAX_RETRIES });
    expect(settingsManager.applyOverrides).toHaveBeenCalledWith({
      retry: { maxRetries: DEFAULT_EMBEDDED_PI_MAX_RETRIES },
    });
  });

  it("respects an explicit operator maxRetries, whatever it is", () => {
    const settingsManager = {
      getGlobalSettings: () => ({ retry: { maxRetries: 5 } }),
      getProjectSettings: () => ({}),
      applyOverrides: vi.fn(),
    };

    const result = applyPiRetryDefaults({ settingsManager });

    expect(result).toEqual({ didOverride: false, maxRetries: 5 });
    expect(settingsManager.applyOverrides).not.toHaveBeenCalled();
  });

  it("project settings win over global, and zero is a valid explicit value", () => {
    const settingsManager = {
      getGlobalSettings: () => ({ retry: { maxRetries: 5 } }),
      getProjectSettings: () => ({ retry: { maxRetries: 0 } }),
      applyOverrides: vi.fn(),
    };

    const result = applyPiRetryDefaults({ settingsManager });

    expect(result).toEqual({ didOverride: false, maxRetries: 0 });
    expect(settingsManager.applyOverrides).not.toHaveBeenCalled();
  });

  it("ignores a malformed maxRetries and applies the platform budget", () => {
    const settingsManager = {
      getGlobalSettings: () => ({ retry: { maxRetries: "lots" } }),
      getProjectSettings: () => ({}),
      applyOverrides: vi.fn(),
    };

    const result = applyPiRetryDefaults({ settingsManager });

    expect(result).toEqual({ didOverride: true, maxRetries: DEFAULT_EMBEDDED_PI_MAX_RETRIES });
  });
});

describe("resolveCompactionReserveTokensFloor", () => {
  it("returns the default when config is missing", () => {
    expect(resolveCompactionReserveTokensFloor()).toBe(DEFAULT_PI_COMPACTION_RESERVE_TOKENS_FLOOR);
  });

  it("accepts configured floors, including zero", () => {
    expect(
      resolveCompactionReserveTokensFloor({
        agents: { defaults: { compaction: { reserveTokensFloor: 24_000 } } },
      }),
    ).toBe(24_000);
    expect(
      resolveCompactionReserveTokensFloor({
        agents: { defaults: { compaction: { reserveTokensFloor: 0 } } },
      }),
    ).toBe(0);
  });
});
