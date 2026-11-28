import {
  COPILOT_MODELS_METADATA_KEY,
  COPILOT_OAUTH_CLIENT_ID,
  GITHUB_COPILOT_PROVIDER_ID,
  ProviderCredentialValidationError,
  validateGitHubCopilotCredential,
} from "player-one/plugin-sdk/provider-github-copilot";
import type {
  ProviderDeviceSignIn,
  ProviderDeviceSignInVerification,
  ProviderDeviceUserTokens,
  StoredProviderAccount,
} from "player-one/plugin-sdk/provider-sign-in";
import { pollCopilotDeviceToken, requestCopilotDeviceCode, SLOW_DOWN_STEP_MS } from "./device-flow.js";

/**
 * Verifies the user tokens GitHub returned for Arc's OAuth App with Copilot
 * exactly as a pasted token is proved, returning the account profile,
 * credential, metadata facts and billing-hold intent for core persistence.
 */
export async function verifyCopilotDeviceTokens(params: {
  tokens: ProviderDeviceUserTokens; // secret-scan-ok: runtime value, no literal
}): Promise<ProviderDeviceSignInVerification> {
  let proven: Awaited<ReturnType<typeof validateGitHubCopilotCredential>>;
  try {
    proven = await validateGitHubCopilotCredential({ apiKey: params.tokens.access }); // secret-scan-ok: runtime value, no literal
  } catch (error) {
    return error instanceof ProviderCredentialValidationError
      ? { ok: false, code: "exchange_rejected", error: error.message }
      : {
          ok: false,
          code: "exchange_unreachable",
          error: "Arc could not check the sign-in with GitHub Copilot. Try again.",
        };
  }
  const account: StoredProviderAccount = {
    provider: GITHUB_COPILOT_PROVIDER_ID,
    profileSource: "oauth",
    ...(proven.account.login ? { name: proven.account.login } : {}),
    ...(proven.account.userId ? { userId: proven.account.userId } : {}),
    ...(proven.account.sku ? { plan: proven.account.sku } : {}),
  };
  return {
    ok: true,
    credential: {
      access: params.tokens.access,
      refresh: params.tokens.refresh,
      expires: params.tokens.expires,
      clientId: COPILOT_OAUTH_CLIENT_ID,
    },
    account,
    replaceAccountMetadata: true,
    // A served-models answer GitHub did not give this time leaves none behind
    // (every row offered), as an account read does.
    accountFacts: { [COPILOT_MODELS_METADATA_KEY]: undefined, ...proven.metadata },
    accountFactsLogEvent: "copilot-account-facts-changed",
    holdBillingUses: true,
    ...(proven.account.login ? { login: proven.account.login } : {}),
  };
}

export const copilotDeviceSignIn: ProviderDeviceSignIn = {
  requestCode: () => requestCopilotDeviceCode(),
  poll: (deviceCode) => pollCopilotDeviceToken({ deviceCode }),
  verifyTokens: verifyCopilotDeviceTokens, // secret-scan-ok: function reference, no value
  slowDownStepMs: SLOW_DOWN_STEP_MS,
  messages: {
    busy: "Sign-ins with GitHub are already waiting for a code to be entered: finish one, or wait for them to expire.",
    requestFailed: (message) => `${message}. Try again in a moment, or paste a GitHub token instead.`,
    expired: "The code expired before it was entered on GitHub. Start the sign-in again.",
    denied: "The sign-in was declined on GitHub.",
    failed: (code) =>
      code === "no_refresh_token"
        ? "GitHub gave a sign-in that Arc cannot renew, so it was not kept. Connect with a GitHub token instead."
        : `GitHub did not finish the sign-in (${code}). Start it again.`,
    cardPending:
      "A card in this chat shows the operator GitHub's code and page to sign in to GitHub Copilot. The code is theirs to enter: do not repeat it or give a link of your own.",
    cardDone: ({ login, profileId }) =>
      `The GitHub Copilot sign-in is done: signed in to GitHub as ${login ?? "the account the operator approved"}, connected as ${profileId ?? "a GitHub Copilot account"}.`,
    cardEnded: (status) => `The GitHub Copilot sign-in ended without an account (${status}).`,
  },
};
