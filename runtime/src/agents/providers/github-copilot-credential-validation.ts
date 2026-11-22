import { PAID_EXTRA_METADATA_KEY } from "../../canon/billing-phrase.js";
import {
  COPILOT_REQUEST_HEADERS,
  COPILOT_TOKEN_PAGE_URL,
  isClassicGitHubToken,
  isHeaderSafeToken,
  readCopilotAccount,
} from "./github-copilot-api.js";
import {
  ProviderCredentialValidationError,
  ProviderCredentialValidationUnavailableError,
} from "./provider-credential-validation.js";

const TIMEOUT_MS = 8000;

/** How to make the token GitHub wants, said in every refusal. */
const MAKE_ONE = `Create a fine-grained token on your personal GitHub account with the Copilot Requests permission (${COPILOT_TOKEN_PAGE_URL}) and paste that.`;

/**
 * Proves a GitHub token for Copilot before `providers.connect` links it, with two free reads that make no request of a
 * model (lane O, 22 Nov 2026): GitHub's account read (the account has Copilot chat, and its API host), then that host's
 * model list as Arc's requests will reach it (`COPILOT_REQUEST_HEADERS`), so a kind of token Copilot's API refuses is
 * caught here rather than at the first turn. A classic `ghp_` token is refused without asking: Copilot does not take
 * one, and so is a token an HTTP header cannot carry (a line break, a NUL), whose refusal by the runtime would quote it.
 * No refusal names the token: each says what to do, and a failed request is named by its HTTP status or its error's
 * class only. Redirects are not followed. Answers the account's own fact for the billing phrase: whether usage past
 * the plan can bill (`PAID_EXTRA_METADATA_KEY`, failing closed), stored on the credential.
 */
export async function validateGitHubCopilotCredential(params: {
  apiKey: string;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}): Promise<{ metadata: Record<string, string> }> {
  const token = params.apiKey.trim(); // secret-scan-ok: runtime value, no literal
  if (isClassicGitHubToken(token)) {
    throw new ProviderCredentialValidationError(
      `This is a classic GitHub token, which Copilot does not take. ${MAKE_ONE}`,
    );
  }
  if (!isHeaderSafeToken(token)) {
    throw new ProviderCredentialValidationError(
      `This token holds a space, a line break or another character a GitHub token never has: paste it again, exactly as GitHub showed it. ${MAKE_ONE}`,
    );
  }
  const fetchFn = params.fetchFn ?? fetch;
  const timeoutMs = params.timeoutMs ?? TIMEOUT_MS;
  const read = await readCopilotAccount({ token, fetchFn, timeoutMs });
  if (!read.ok) {
    if (read.refused) {
      throw new ProviderCredentialValidationError(
        `GitHub did not accept this token for Copilot (HTTP ${read.status ?? "?"}). ${MAKE_ONE}`,
      );
    }
    throw new ProviderCredentialValidationUnavailableError(`Could not check the token with GitHub: ${read.message}`);
  }
  if (!read.account.chatEnabled) {
    throw new ProviderCredentialValidationError(
      "This GitHub account's Copilot plan has no chat. Turn Copilot on for the account, or use a token from an account that has it.",
    );
  }
  const models = await probeModels({ baseUrl: read.account.apiBaseUrl, token, fetchFn, timeoutMs });
  if (models !== "accepted") {
    if (models === "unavailable") {
      throw new ProviderCredentialValidationUnavailableError(
        "Could not reach GitHub Copilot's API to check the token.",
      );
    }
    throw new ProviderCredentialValidationError(
      `GitHub Copilot's API did not accept this kind of token (HTTP ${models}). ${MAKE_ONE}`,
    );
  }
  return { metadata: { [PAID_EXTRA_METADATA_KEY]: read.account.paidExtra ? "on" : "off" } };
}

async function probeModels(params: {
  baseUrl: string;
  token: string;
  fetchFn: typeof fetch;
  timeoutMs: number;
}): Promise<"accepted" | "unavailable" | number> {
  try {
    const response = await params.fetchFn(`${params.baseUrl}/models`, {
      method: "GET",
      headers: { Authorization: `Bearer ${params.token}`, Accept: "application/json", ...COPILOT_REQUEST_HEADERS },
      redirect: "error",
      signal: AbortSignal.timeout(params.timeoutMs),
    });
    if (response.ok) {
      return "accepted";
    }
    // 400 is how the host refuses a token it does not take ("Personal Access Tokens are not supported ...").
    return response.status === 400 || response.status === 401 || response.status === 403
      ? response.status
      : "unavailable";
  } catch {
    return "unavailable";
  }
}
