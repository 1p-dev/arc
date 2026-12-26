import { beforeEach, describe, expect, it, vi } from "vitest";
import { COPILOT_MODELS_METADATA_KEY, COPILOT_OAUTH_CLIENT_ID } from "../providers/github-copilot-api.js";
import { ProviderCredentialValidationError } from "../providers/provider-credential-validation.js";

/**
 * Storing a finished device sign-in (exercised with GitHub Copilot's real verifier):
 * the token is proved with the provider before anything is written; the account is
 * stored as an OAuth profile with its refresh token; account facts are written and
 * cleared when undefined; a new account's uses that can bill start held while a
 * reconnect's places are left alone.
 */

const mocks = vi.hoisted(() => ({
  validate: vi.fn(),
  upsert: vi.fn(),
  placements: vi.fn((_params: { profileId: string; holdBillingUses?: boolean }) => ["chat"]),
  recordedMetadata: undefined as Record<string, string> | undefined,
  updateStore: vi.fn(async ({ updater }: { updater: (store: Record<string, unknown>) => unknown }) => {
    const initialMetadata = { [COPILOT_MODELS_METADATA_KEY]: "stale-model" };
    const profile: { metadata?: Record<string, string> } = { metadata: initialMetadata };
    const store = { profiles: { "github-copilot:octocat": profile } };
    const result = updater(store);
    if (profile.metadata !== initialMetadata) {
      mocks.recordedMetadata = profile.metadata;
    }
    return result;
  }),
  settle: vi.fn(async (params: { stored: { profileId: string; created: boolean } }) => ({
    ok: true,
    profileId: params.stored.profileId,
    outcome: "connected",
    created: params.stored.created,
    expiresAt: 0,
  })),
  patchConfig: vi.fn(async () => {}),
  flush: vi.fn(),
}));

vi.mock("../providers/github-copilot-credential-validation.js", () => ({
  validateGitHubCopilotCredential: mocks.validate, // secret-scan-ok: a mock, no value
}));
vi.mock("./profiles.js", () => ({ upsertOAuthAccountProfileVaultBacked: mocks.upsert }));
vi.mock("./routability.js", () => ({ writeNewAccountPlacements: mocks.placements }));
vi.mock("./store.js", () => ({ updateAuthProfileStoreWithLock: mocks.updateStore }));
vi.mock("./auth-config-patch.js", () => ({ patchGatewayConfig: mocks.patchConfig, flushAuthCaches: mocks.flush }));
vi.mock("./oauth-connect-common.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./oauth-connect-common.js")>()),
  settleOAuthConnect: mocks.settle,
}));

const { copilotDeviceSignIn } = await import("../../../extensions/github-copilot/device-sign-in.js");
const { completeDeviceSignIn } = await import("./device-sign-in-store.js");

const TOKENS = { access: "ghu_access", refresh: "ghr_refresh", expires: 1_900_000_000_000 }; // secret-scan-ok: synthetic tokens

beforeEach(() => {
  vi.clearAllMocks();
  mocks.recordedMetadata = undefined;
  mocks.validate.mockResolvedValue({
    metadata: { paidExtra: "off", [COPILOT_MODELS_METADATA_KEY]: "gpt-4.1" },
    account: {
      apiBaseUrl: "https://api.individual.githubcopilot.com",
      chatEnabled: true,
      paidExtra: false,
      sku: "free_limited_copilot",
      login: "octocat",
      userId: "583231",
    },
  });
  mocks.upsert.mockImplementation(async (params: { settleCreated?: (store: unknown, profileId: string) => void }) => {
    params.settleCreated?.({ profiles: {} }, "github-copilot:octocat");
    return { profileId: "github-copilot:octocat", created: true, store: { profiles: {} } };
  });
});
/** The next sign-ins land on the account already there. */
const reconnects = () =>
  mocks.upsert.mockResolvedValue({ profileId: "github-copilot:octocat", created: false, store: { profiles: {} } });

describe("completeDeviceSignIn", () => {
  it("proves the token with Copilot, then stores an OAuth profile of Arc's app named for the GitHub login", async () => {
    const result = await completeDeviceSignIn({
      provider: "github-copilot",
      deviceSignIn: copilotDeviceSignIn,
      tokens: TOKENS,
      stateDir: "/state",
    });
    // The GitHub login goes back with the outcome, for the operator to see whose account it is.
    expect(result).toMatchObject({ ok: true, profileId: "github-copilot:octocat", login: "octocat" });
    expect(mocks.validate).toHaveBeenCalledWith({ apiKey: "ghu_access" });
    const upsert = mocks.upsert.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(upsert.credential).toEqual({
      type: "oauth",
      provider: "github-copilot",
      access: "ghu_access", // secret-scan-ok: synthetic token
      refresh: "ghr_refresh", // secret-scan-ok: synthetic token
      expires: TOKENS.expires,
      clientId: COPILOT_OAUTH_CLIENT_ID,
    });
    expect(upsert.account).toEqual({
      provider: "github-copilot",
      profileSource: "oauth",
      name: "octocat",
      userId: "583231",
      plan: "free_limited_copilot",
    });
    expect(mocks.flush).toHaveBeenCalledOnce();
  });

  it("saves a new account with its facts and places in one write", async () => {
    const settled: string[] = [];
    await completeDeviceSignIn({
      provider: "github-copilot",
      deviceSignIn: copilotDeviceSignIn,
      tokens: TOKENS,
      stateDir: "/state",
      settleNewAccount: (_store, profileId) => {
        expect(mocks.placements).toHaveBeenCalledTimes(1);
        settled.push(profileId);
      },
    });
    expect(mocks.upsert.mock.calls[0]?.[0]).toMatchObject({
      newProfileMetadata: { paidExtra: "off", [COPILOT_MODELS_METADATA_KEY]: "gpt-4.1" },
    });
    expect(settled).toEqual(["github-copilot:octocat"]);
    expect(mocks.updateStore).not.toHaveBeenCalled();
  });

  it("is no sign-in when that write fails", async () => {
    mocks.upsert.mockRejectedValue(new Error("Unable to update OAuth auth profile for github-copilot"));
    const result = await completeDeviceSignIn({
      provider: "github-copilot",
      deviceSignIn: copilotDeviceSignIn,
      tokens: TOKENS,
      stateDir: "/state",
    });
    expect(result.ok).toBe(false);
    expect(mocks.settle).not.toHaveBeenCalled();
  });

  it("writes a reconnected account's facts, and clears a served-models answer GitHub did not give this time", async () => {
    reconnects();
    await completeDeviceSignIn({
      provider: "github-copilot",
      deviceSignIn: copilotDeviceSignIn,
      tokens: TOKENS,
      stateDir: "/state",
    });
    expect(mocks.recordedMetadata).toEqual({
      paidExtra: "off",
      [COPILOT_MODELS_METADATA_KEY]: "gpt-4.1",
    });

    mocks.validate.mockResolvedValueOnce({
      metadata: { paidExtra: "on" },
      account: { apiBaseUrl: "x", chatEnabled: true, paidExtra: true },
    });
    await completeDeviceSignIn({
      provider: "github-copilot",
      deviceSignIn: copilotDeviceSignIn,
      tokens: TOKENS,
      stateDir: "/state",
    });
    expect(mocks.recordedMetadata).toEqual({ paidExtra: "on" });
    expect(Object.keys(mocks.recordedMetadata ?? {})).not.toContain(COPILOT_MODELS_METADATA_KEY);
  });

  it("holds a new account's uses that can bill, and leaves a reconnected account's places alone", async () => {
    await completeDeviceSignIn({
      provider: "github-copilot",
      deviceSignIn: copilotDeviceSignIn,
      tokens: TOKENS,
      stateDir: "/state",
    });
    expect(mocks.placements).toHaveBeenCalledWith(
      expect.objectContaining({ profileId: "github-copilot:octocat", holdBillingUses: true }),
    );

    vi.clearAllMocks();
    mocks.upsert.mockResolvedValue({ profileId: "github-copilot:octocat", created: false, store: { profiles: {} } });
    await completeDeviceSignIn({
      provider: "github-copilot",
      deviceSignIn: copilotDeviceSignIn,
      tokens: TOKENS,
      originProfileId: "github-copilot:octocat",
      stateDir: "/state",
    });
    expect(mocks.placements).not.toHaveBeenCalled();
  });

  it("preserves a standing operator disable when preserveOperatorDisable is set and reports accountStayedOff", async () => {
    mocks.upsert.mockResolvedValueOnce({
      profileId: "github-copilot:octocat",
      created: false,
      accountStayedOff: true,
      store: { profiles: {} },
    });
    const result = await completeDeviceSignIn({
      provider: "github-copilot",
      deviceSignIn: copilotDeviceSignIn,
      tokens: TOKENS,
      originProfileId: "github-copilot:octocat",
      preserveOperatorDisable: true,
      stateDir: "/state",
    });
    expect(mocks.upsert).toHaveBeenCalledWith(expect.objectContaining({ preserveOperatorDisable: true }));
    expect(result).toMatchObject({
      ok: true,
      profileId: "github-copilot:octocat",
      accountStayedOff: true,
    });
  });

  it("stores nothing for a GitHub account Copilot refuses, and says why in Copilot's words", async () => {
    mocks.validate.mockRejectedValueOnce(
      new ProviderCredentialValidationError("This GitHub account has no Copilot plan with chat."),
    );
    const result = await completeDeviceSignIn({
      provider: "github-copilot",
      deviceSignIn: copilotDeviceSignIn,
      tokens: TOKENS,
      stateDir: "/state",
    });
    expect(result).toMatchObject({
      ok: false,
      code: "exchange_rejected",
      error: "This GitHub account has no Copilot plan with chat.",
    });
    expect(mocks.upsert).not.toHaveBeenCalled();
    expect(mocks.patchConfig).not.toHaveBeenCalled();
  });

  it("says Copilot could not be reached, with no detail of the error, when proving the token threw otherwise", async () => {
    mocks.validate.mockRejectedValueOnce(new Error(`socket hang up with ${TOKENS.access}`));
    const result = await completeDeviceSignIn({
      provider: "github-copilot",
      deviceSignIn: copilotDeviceSignIn,
      tokens: TOKENS,
      stateDir: "/state",
    });
    expect(result).toMatchObject({ ok: false, code: "exchange_unreachable" });
    expect(JSON.stringify(result)).not.toContain(TOKENS.access);
    expect(mocks.upsert).not.toHaveBeenCalled();
  });
});
