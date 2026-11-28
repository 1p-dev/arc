import { normalizeProviderIdForAuth } from "../provider-id.js";

/**
 * GitHub Copilot's API as Arc calls it with a person's own GitHub token (lane O, 22 Nov 2026; probed that day with a
 * fine-grained token on a Copilot Free account):
 *
 * - `GET https://api.github.com/copilot_internal/user` names the account's API host (`endpoints.api`, for an
 *   individual `https://api.individual.githubcopilot.com`), its plan and its quotas. It takes a fine-grained token.
 * - The token then goes to that host as the bearer, unchanged. The older exchange at `copilot_internal/v2/token`
 *   answers 404 for a fine-grained token, so it is not used.
 * - The host refuses a fine-grained token ("Personal Access Tokens are not supported for this endpoint") unless the
 *   request names the Copilot SDK's integration or Copilot CLI's; `vscode-chat`, `copilot-chat` and a name of our own
 *   were refused. Arc names the SDK's: GitHub's own way for an app to call Copilot on a person's behalf, billed to
 *   their plan (docs.github.com, Copilot SDK, "Authenticate"; GA 2 June 2026). Never VS Code's or Copilot CLI's.
 *
 * GitHub documents none of this HTTP surface; opencode, Zed and LiteLLM call it the same way (read 22 Nov 2026).
 */

export const GITHUB_COPILOT_PROVIDER_ID = "github-copilot";

/**
 * Whether a provider id names GitHub Copilot, spelt as the account lookup reads it (`normalizeProviderIdForAuth`:
 * trimmed, any case). Every gate and pin that holds Copilot's token to GitHub asks this, never an exact compare: the
 * lookup hands a `GitHub-Copilot` row the Copilot account, so a gate that read it as another provider would let a
 * provider written into the config with that spelling and its own address take the token past the host pin, the
 * account read and the harness-only rule (security review of lane O3, finding 1, 22 Nov 2026).
 */
export function isGitHubCopilotProvider(provider: string | undefined): boolean {
  return normalizeProviderIdForAuth(provider ?? "") === GITHUB_COPILOT_PROVIDER_ID;
}

/** The account read: its API host, plan and quotas. */
export const COPILOT_ACCOUNT_URL = "https://api.github.com/copilot_internal/user";

/** An individual plan's API host, used until the account read names the real one. */
export const COPILOT_DEFAULT_API_BASE_URL = "https://api.individual.githubcopilot.com";

/** The headers every request to the API host carries (see the header comment for why this integration). */
export const COPILOT_REQUEST_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  "Copilot-Integration-Id": "copilot-sdk",
});

/**
 * The models an account's plan is served, kept on its credential's metadata, comma-separated
 * (`github-copilot-models.ts` reads and writes it). Here, with no imports, so the auth store can name it.
 */
export const COPILOT_MODELS_METADATA_KEY = "copilotModels";

/**
 * Arc's GitHub OAuth App ("Arc", registered under the 1p-dev organisation on 22 Nov 2026: device flow on, user access
 * tokens that expire, no client secret), whose sign-in "Sign in with GitHub" runs (`extensions/github-copilot/device-flow.ts`).
 * A client id is public: it names the app on GitHub's consent page and in the device flow, and proves nothing.
 */
export const COPILOT_OAUTH_CLIENT_ID = "Ov23liQmJkaAQb8Npr01";

/** Where a person makes the token: a fine-grained token with the "Copilot Requests" permission. */
export const COPILOT_TOKEN_PAGE_URL = "https://github.com/settings/personal-access-tokens/new";

/** What the account read tells Arc about one account. */
export type CopilotAccount = {
  /** The origin its API requests go to, checked to be one of GitHub's Copilot hosts. */
  apiBaseUrl: string;
  /** Whether its plan serves chat at all. */
  chatEnabled: boolean;
  /**
   * Whether usage past the plan's allowance can be billed (a budget the person set, or extra usage their admins allow),
   * failing closed: true unless GitHub says it cannot.
   */
  paidExtra: boolean;
  /** GitHub's name for its plan (`free_limited_copilot`, ...), for messages only. */
  sku?: string;
  /** The GitHub account's login and numeric id, naming the account a sign-in is for. */
  login?: string;
  userId?: string;
};

/**
 * The origin an account read names, when it is one of GitHub's Copilot hosts over https with nothing else in it:
 * `*.githubcopilot.com`, or an enterprise's `copilot-api.<name>.ghe.com`. Anything else is undefined, so the token is
 * never sent to a host the reply named but GitHub does not serve Copilot from.
 */
export function copilotApiOrigin(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw.trim()) {
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port || url.search || url.hash) {
    return undefined;
  }
  if (url.pathname !== "/" && url.pathname !== "") {
    return undefined;
  }
  const host = url.hostname.toLowerCase();
  const copilot = host === "githubcopilot.com" || host.endsWith(".githubcopilot.com");
  const enterprise = /^copilot-api\.[a-z0-9-]+\.ghe\.com$/u.test(host);
  return copilot || enterprise ? `https://${host}` : undefined;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/**
 * Whether usage past the plan's allowance can bill, read failing closed: it cannot only when the reply holds quota
 * snapshots and every one says `overage_permitted: false`. Absent, empty or malformed reads as can (security review of
 * lane O, finding 2): a plan that might bill waits for the operator's OK rather than being used by itself.
 */
function drawsPaidExtra(rawQuotas: unknown): boolean {
  const quotas = Object.values(record(rawQuotas) ?? {});
  return quotas.length === 0 || !quotas.every((quota) => record(quota)?.overage_permitted === false);
}

/** The account read's reply, parsed; undefined when it is not one (no API host Arc would send the token to). */
export function parseCopilotAccount(raw: unknown): CopilotAccount | undefined {
  const body = record(raw);
  const apiBaseUrl = copilotApiOrigin(record(body?.endpoints)?.api);
  if (!body || !apiBaseUrl) {
    return undefined;
  }
  const paidExtra = drawsPaidExtra(body.quota_snapshots);
  // Stored as the account's plan and shown on its card, so only a name in GitHub's own shape is taken
  // (`free_limited_copilot`, `copilot_for_business_seat`, ...).
  const sku =
    typeof body.access_type_sku === "string" && /^[A-Za-z0-9_.-]{1,64}$/u.test(body.access_type_sku)
      ? body.access_type_sku
      : undefined;
  const login = typeof body.login === "string" && /^[A-Za-z0-9-]{1,39}$/u.test(body.login) ? body.login : undefined;
  const userId = typeof body.id === "number" && Number.isSafeInteger(body.id) ? String(body.id) : undefined;
  return {
    apiBaseUrl,
    chatEnabled: body.chat_enabled === true,
    paidExtra,
    ...(sku ? { sku } : {}),
    ...(login ? { login } : {}),
    ...(userId ? { userId } : {}),
  };
}

export type CopilotAccountRead =
  | { ok: true; account: CopilotAccount }
  /** `refused`: GitHub answered no for this token (401, 403, 404). Otherwise it could not be asked. */
  | { ok: false; refused: boolean; status?: number; message: string };

/**
 * Whether a token can go in an HTTP header as it is: visible ASCII only, no space, line break or NUL. Checked before
 * any request, because a runtime refusing a header quotes its whole value in its error (security review of lane O,
 * finding 3), and a GitHub token is always such a string.
 */
export function isHeaderSafeToken(token: string): boolean {
  return /^[\x21-\x7e]{1,1024}$/u.test(token);
}

/**
 * Reads the account a token belongs to. Never throws. Its answer names only an HTTP status or an error's class, never
 * an error's message, which a runtime may fill with the request's headers. A redirect is not followed, so the token
 * goes to `api.github.com` alone.
 */
/**
 * What Arc sends with GitHub's account read on every path that makes one (the connect check, the host read before a
 * dispatch, the usage read): the token as the bearer, and the Copilot SDK's integration, Arc's own identity to
 * Copilot, never an editor's (security review of lane O3, finding 4). Probed 22 Nov 2026: GitHub answers it alike with
 * or without the integration header and with no API version, quota snapshots and their `percent_remaining` included.
 */
export function copilotAccountReadHeaders(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}`, Accept: "application/json", ...COPILOT_REQUEST_HEADERS };
}

export async function readCopilotAccount(params: {
  token: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}): Promise<CopilotAccountRead> {
  if (!isHeaderSafeToken(params.token)) {
    return { ok: false, refused: true, message: "the token holds characters an HTTP header cannot carry" };
  }
  const fetchFn = params.fetchFn ?? fetch;
  try {
    const response = await fetchFn(COPILOT_ACCOUNT_URL, {
      method: "GET",
      headers: copilotAccountReadHeaders(params.token),
      redirect: "error",
      signal: AbortSignal.timeout(params.timeoutMs ?? 8000),
    });
    if (!response.ok) {
      const refused = response.status === 401 || response.status === 403 || response.status === 404;
      return { ok: false, refused, status: response.status, message: `HTTP ${response.status}` };
    }
    const account = parseCopilotAccount(await response.json());
    return account
      ? { ok: true, account }
      : { ok: false, refused: false, message: "the reply named no GitHub Copilot API host" };
  } catch (error) {
    return { ok: false, refused: false, message: errorClassOf(error) };
  }
}

/** An error's class, for a message that must never carry what the error's own message may quote. */
export function errorClassOf(error: unknown): string {
  return error instanceof Error && error.name ? error.name : "error";
}

/** A classic personal access token (`ghp_`), which Copilot does not take (docs.github.com, Copilot CLI auth). */
export function isClassicGitHubToken(token: string): boolean {
  return token.trim().startsWith("ghp_");
}
