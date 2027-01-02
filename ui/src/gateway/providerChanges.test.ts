import { beforeEach, describe, expect, it, vi } from "vitest";

const invalidators = vi.hoisted(() => ({
  accounts: vi.fn(),
  usage: vi.fn(),
}));

vi.mock("./providerAccounts", () => ({
  invalidateProviderAccounts: invalidators.accounts,
}));

vi.mock("./providerUsage", () => ({
  invalidateProviderUsage: invalidators.usage,
}));

import { providerChangeKind, refreshProvidersAfterConfigChange } from "./providerChanges";

describe("provider config-change refreshes", () => {
  beforeEach(() => {
    invalidators.accounts.mockReset();
    invalidators.usage.mockReset();
  });

  it.each([
    "auth:providers.changed",
    "catalog:providers.connect",
    "catalog:providers.delete",
    "catalog:router.signInCleared",
  ])("refreshes account and usage state for %s", (reason) => {
    refreshProvidersAfterConfigChange({ reasons: [reason] });

    expect(invalidators.accounts).toHaveBeenCalledOnce();
    expect(invalidators.usage).toHaveBeenCalledOnce();
  });

  it.each([
    "catalog:providers.set",
    "catalog:providers.setAccountName",
    "catalog:providers.setEnabled",
    "catalog:router.statusChanged",
  ])("uses only the cheap account refresh for %s", (reason) => {
    refreshProvidersAfterConfigChange({ reasons: [reason] });

    expect(invalidators.accounts).toHaveBeenCalledOnce();
    expect(invalidators.usage).not.toHaveBeenCalled();
  });

  it("ignores generic catalogue flushes and unrelated config changes", () => {
    expect(providerChangeKind({ reasons: ["catalog:flush"] })).toBeNull();
    refreshProvidersAfterConfigChange({ reasons: ["catalog:flush", "models"] });

    expect(invalidators.accounts).not.toHaveBeenCalled();
    expect(invalidators.usage).not.toHaveBeenCalled();
  });

  it("refreshes only account topology for config-only provider paths", () => {
    refreshProvidersAfterConfigChange({
      changedPaths: ["models.providers.local", "ui.theme"],
      hot: true,
    });

    expect(invalidators.accounts).toHaveBeenCalledOnce();
    expect(invalidators.usage).not.toHaveBeenCalled();
  });
});
