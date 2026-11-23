import { beforeEach, describe, expect, it, vi } from "vitest";
import { COPILOT_MODELS_METADATA_KEY, COPILOT_OAUTH_CLIENT_ID } from "../providers/github-copilot-api.js";
import { ProviderCredentialValidationError } from "../providers/provider-credential-validation.js";

/**
 * Storing a finished "Sign in with GitHub" for GitHub Copilot. Pinned: the token is proved with Copilot before
 * anything is written (an account without Copilot stores nothing); the account is stored as every sign-in is, an
 * OAuth profile of Arc's app named for the GitHub login, whose refresh token is kept; the account's facts are written,
 * a served-models answer GitHub did not give this time leaving none behind; a new account's uses that can bill start
 * held, and a reconnect's places are left as they were.
 */

const mocks = vi.hoisted(() => ({
  validate: vi.fn(),
  upsert: vi.fn(),
  recordFacts: vi.fn(async (_params: { profileId: string; facts: Record<string, string | undefined> }) => {}),
  placements: vi.fn((_params: { profileId: string; holdBillingUses?: boolean }) => ["chat"]),
  updateStore: vi.fn(async ({ updater }: { updater: (store: unknown) => unknown }) => updater({ profiles: {} })),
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
vi.mock("../providers/github-copilot-host.js", () => ({ recordCopilotAccountFacts: mocks.recordFacts }));
vi.mock("./profiles.js", () => ({ upsertOAuthAccountProfileVaultBacked: mocks.upsert }));
vi.mock("./routability.js", () => ({ writeNewAccountPlacements: mocks.placements }));
vi.mock("./store.js", () => ({ updateAuthProfileStoreWithLock: mocks.updateStore }));
vi.mock("./auth-config-patch.js", () => ({ patchGatewayConfig: mocks.patchConfig, flushAuthCaches: mocks.flush }));
vi.mock("./oauth-connect-common.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./oauth-connect-common.js")>()),
  settleOAuthConnect: mocks.settle,
}));

const { completeCopilotSignIn } = await import("./copilot-device-sign-in-store.js");

const TOKENS = { access: "ghu_access", refresh: "ghr_refresh", expires: 1_900_000_000_000 }; // secret-scan-ok: synthetic tokens

beforeEach(() => {
  vi.clearAllMocks();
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
  mocks.upsert.mockResolvedValue({ profileId: "github-copilot:octocat", created: true, store: { profiles: {} } });
});

describe("completeCopilotSignIn", () => {
  it("proves the token with Copilot, then stores an OAuth profile of Arc's app named for the GitHub login", async () => {
    const result = await completeCopilotSignIn({ tokens: TOKENS, stateDir: "/state" });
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

  it("writes the account's facts, and clears a served-models answer GitHub did not give this time", async () => {
    await completeCopilotSignIn({ tokens: TOKENS, stateDir: "/state" });
    expect(mocks.recordFacts.mock.calls[0]?.[0]).toMatchObject({
      profileId: "github-copilot:octocat",
      facts: { paidExtra: "off", [COPILOT_MODELS_METADATA_KEY]: "gpt-4.1" },
    });

    mocks.validate.mockResolvedValueOnce({
      metadata: { paidExtra: "on" },
      account: { apiBaseUrl: "x", chatEnabled: true, paidExtra: true },
    });
    await completeCopilotSignIn({ tokens: TOKENS, stateDir: "/state" });
    const facts = mocks.recordFacts.mock.calls[1]?.[0].facts;
    expect(facts).toEqual({ paidExtra: "on", [COPILOT_MODELS_METADATA_KEY]: undefined });
    expect(Object.keys(facts ?? {})).toContain(COPILOT_MODELS_METADATA_KEY);
  });

  it("holds a new account's uses that can bill, and leaves a reconnected account's places alone", async () => {
    await completeCopilotSignIn({ tokens: TOKENS, stateDir: "/state" });
    expect(mocks.placements).toHaveBeenCalledWith(
      expect.objectContaining({ profileId: "github-copilot:octocat", holdBillingUses: true }),
    );

    vi.clearAllMocks();
    mocks.upsert.mockResolvedValue({ profileId: "github-copilot:octocat", created: false, store: { profiles: {} } });
    await completeCopilotSignIn({ tokens: TOKENS, originProfileId: "github-copilot:octocat", stateDir: "/state" });
    expect(mocks.placements).not.toHaveBeenCalled();
  });

  it("stores nothing for a GitHub account Copilot refuses, and says why in Copilot's words", async () => {
    mocks.validate.mockRejectedValueOnce(
      new ProviderCredentialValidationError("This GitHub account has no Copilot plan with chat."),
    );
    const result = await completeCopilotSignIn({ tokens: TOKENS, stateDir: "/state" });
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
    const result = await completeCopilotSignIn({ tokens: TOKENS, stateDir: "/state" });
    expect(result).toMatchObject({ ok: false, code: "exchange_unreachable" });
    expect(JSON.stringify(result)).not.toContain(TOKENS.access);
    expect(mocks.upsert).not.toHaveBeenCalled();
  });
});
