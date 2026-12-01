import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "./types.js";

const resolveHarnessMock = vi.fn();

vi.mock("../../plugins/provider-runtime.runtime.js", () => ({
  resolveProviderCliProjectionHarnessForProviderWithPlugin: (...args: unknown[]) => resolveHarnessMock(...args),
}));

const { applyOAuthRefreshPostPersistSideEffects } = await import("./oauth-refresh-post-persist.js");

afterEach(() => {
  resolveHarnessMock.mockReset();
});

describe("applyOAuthRefreshPostPersistSideEffects", () => {
  it("still sends SIGUSR2 when resolving the CLI projection harness throws", async () => {
    resolveHarnessMock.mockRejectedValueOnce(new Error("plugin manifest read failed"));
    const onSigusr2 = vi.fn();
    const killSpy = vi.spyOn(process, "kill").mockImplementation((() => true) as never);
    process.on("SIGUSR2", onSigusr2);
    try {
      const store: AuthProfileStore = { version: 1, profiles: {} };
      await expect(
        applyOAuthRefreshPostPersistSideEffects({
          provider: "anthropic",
          profileId: "anthropic:default",
          store,
        }),
      ).resolves.toBeUndefined();
      expect(killSpy).toHaveBeenCalledWith(process.pid, "SIGUSR2");
    } finally {
      process.off("SIGUSR2", onSigusr2);
      killSpy.mockRestore();
    }
  });
});
