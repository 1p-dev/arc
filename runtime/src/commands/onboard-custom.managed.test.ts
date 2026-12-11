/**
 * A custom endpoint never takes the id of Player One Trial (T-1207, review P2 of #1032): its accounts come only from
 * its own service. `resolveCustomProviderId` (the id step of every custom-endpoint path, `wizard.start` included)
 * refuses the id, and `setCustomEndpointApiKey` refuses to store a key under it before anything is written. Unit
 * tests mount no bundled extensions, so the manifest's answer is stood in for here, as in
 * gateway/server-methods/providers.managed-accounts.test.ts. The auth-profile writer is replaced.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const upsertAuthProfileVaultBacked = vi.fn(async (_params: unknown) => undefined);

vi.mock("../plugins/providers.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/providers.js")>()),
  isManagedAccountsProvider: ({ provider }: { provider: string | undefined | null }) =>
    provider?.trim().toLowerCase() === "player-one-trial",
}));

vi.mock("../agents/auth-profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/auth-profiles.js")>()),
  upsertAuthProfileVaultBacked: (params: unknown) => upsertAuthProfileVaultBacked(params),
}));

const { CustomApiError, resolveCustomProviderId } = await import("./onboard-custom.js");
const { setCustomEndpointApiKey } = await import("../plugins/provider-auth-storage.js");

const MANAGED = /managed for you: its accounts come only from its own service/;
const BASE_URL = "https://example.test/v1";

function refusalOf(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  return undefined;
}

describe("custom endpoint ids: a managed provider's id is refused", () => {
  beforeEach(() => {
    upsertAuthProfileVaultBacked.mockClear();
  });

  it("resolveCustomProviderId refuses player-one-trial as the id, in any case or spelling", () => {
    for (const providerId of ["player-one-trial", " Player-One-Trial ", "player one trial"]) {
      const error = refusalOf(() => resolveCustomProviderId({ config: {}, baseUrl: BASE_URL, providerId }));
      expect(error, providerId).toBeInstanceOf(CustomApiError);
      expect((error as InstanceType<typeof CustomApiError>).code, providerId).toBe("invalid_provider_id");
      expect((error as Error).message, providerId).toMatch(MANAGED);
    }
  });

  it("resolveCustomProviderId leaves another id, and one made from the URL, alone", () => {
    expect(resolveCustomProviderId({ config: {}, baseUrl: BASE_URL, providerId: "player-one-provider" })).toEqual({
      providerId: "player-one-provider",
    });
    expect(resolveCustomProviderId({ config: {}, baseUrl: BASE_URL, providerId: "my-endpoint" }).providerId).toBe(
      "my-endpoint",
    );
    expect(resolveCustomProviderId({ config: {}, baseUrl: BASE_URL }).providerId).toBe("custom-example-test");
  });

  it("setCustomEndpointApiKey refuses a managed id before writing anything", async () => {
    const key = "sk-test-fake"; // secret-scan-ok: fake
    await expect(setCustomEndpointApiKey("player-one-trial", key)).rejects.toThrow(MANAGED);
    expect(upsertAuthProfileVaultBacked).not.toHaveBeenCalled();
  });

  it("setCustomEndpointApiKey still stores another endpoint's key as its default account", async () => {
    await setCustomEndpointApiKey("my-endpoint", "sk-test-fake", "/tmp/agent-dir-fake"); // secret-scan-ok: fake
    expect(upsertAuthProfileVaultBacked).toHaveBeenCalledTimes(1);
    expect(upsertAuthProfileVaultBacked.mock.calls[0]?.[0]).toMatchObject({
      profileId: "my-endpoint:default",
      credential: { type: "api_key", provider: "my-endpoint" },
      agentDir: "/tmp/agent-dir-fake",
    });
  });
});
