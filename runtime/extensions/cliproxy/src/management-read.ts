/**
 * The declaration read (router plan v2, B-2): which accounts are behind the router and which models each serves, from
 * CLIProxyAPI's management API, with the management key core resolved from the router panel's link.
 *
 * Allow-listed GETs only: `credentials` once, then `credentialModels?name=` per account (a registry lookup in the
 * router, no vendor call; CLIProxyAPI v8.0.52 `auth_files.go` GetAuthFileModels), then, when an Antigravity account is
 * behind the router, Antigravity's model definitions once (B-4: the effort levels its own ids take). All of it is one
 * read, so core's single flight, floor and hold on a refused key cover every request. The answers go back to core raw:
 * core strips them (no `account`, no `id_token` beyond Codex's plan, no names or paths) before `describeUpstreams`
 * sees anything, so nothing here keeps or logs them.
 */
import { withTimeout } from "player-one/plugin-sdk/provider-usage";
import type { ProviderReadRouterManagementContext, RouterManagementRead } from "player-one/plugin-sdk/router-provider";
import { requestCliProxyManagement, resolveCliProxyManagementRoot } from "./management-api.js";
import { recordTransientRouterAccountHints } from "./usage.js";

/** No router has more accounts worth listing; a longer list is cut, never read in full. */
const MAX_ACCOUNTS = 64;

/** The one channel whose model definitions are read: its ids carry effort in their own names (`-high`, `-xhigh`). */
const ANTIGRAVITY_CHANNEL = "antigravity";

type ReadFailure = Extract<RouterManagementRead, { ok: false }>;

/**
 * A refused answer is the key's fault (401/403); any other status is the router's. A refusal the hold answers for
 * (`management-hold.ts`) arrives here as that same 401/403, with nothing sent.
 */
function statusFailure(what: string, status: number): ReadFailure {
  return {
    ok: false,
    error: `${what} answered HTTP ${status}`,
    failure: status === 401 || status === 403 ? "key_refused" : "unreachable",
  };
}

/** An HTML page where the management API answers JSON: a sign-in proxy (Pocket ID, Authelia...) in front of it. */
function isHtmlAnswer(res: Response): boolean {
  return /\btext\/html\b/iu.test(res.headers.get("content-type") ?? "");
}

const SIGN_IN_PAGE: ReadFailure = {
  ok: false,
  error: "The management API answered with a web page, not JSON (a sign-in page in front of it)",
  failure: "redirect_to_signin",
};

/**
 * Why a management read threw. Requests go out with `redirect: "error"`, so a redirect (a sign-in proxy's 302)
 * surfaces as fetch's TypeError with the cause "unexpected redirect"; `requestCliProxyManagement`'s own 3xx check
 * covers a fetch that hands the 3xx back instead. Anything else (refused connection, DNS, timeout) is unreachable.
 */
function thrownFailure(error: unknown): ReadFailure["failure"] {
  const cause = (error as { cause?: unknown } | null | undefined)?.cause;
  const causeMessage = cause instanceof Error ? cause.message : typeof cause === "string" ? cause : "";
  const status = (error as { status?: unknown } | null | undefined)?.status;
  if (/redirect/iu.test(causeMessage) || (typeof status === "number" && status >= 300 && status < 400)) {
    return "redirect_to_signin";
  }
  return "unreachable";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function hasModelId(entry: unknown): boolean {
  return isRecord(entry) && Boolean(text(entry.id));
}

async function readAll(ctx: ProviderReadRouterManagementContext, signal: AbortSignal): Promise<RouterManagementRead> {
  const root = resolveCliProxyManagementRoot(ctx.routerRoot);
  if (!root) {
    return { ok: false, error: "Router address refused for the management key", failure: "unreachable" };
  }
  const request = (
    route: "credentials" | "credentialModels" | "antigravityModelDefinitions",
    query?: Record<string, string>,
  ) =>
    requestCliProxyManagement({
      root,
      route,
      managementKey: ctx.token,
      fetchFn: ctx.fetchFn,
      signal,
      ...(query ? { query } : {}),
    });
  const listed = await request("credentials");
  if (!listed.ok) {
    return statusFailure("Credentials read", listed.status);
  }
  if (isHtmlAnswer(listed)) {
    return SIGN_IN_PAGE;
  }
  const credentials = (await listed.json().catch(() => null)) as unknown;
  if (!isRecord(credentials) || !Array.isArray(credentials.files)) {
    return { ok: false, error: "Unsupported credentials shape", failure: "unreachable" };
  }
  recordTransientRouterAccountHints(root, credentials, Date.now());
  // The models query takes the account's file name (or its id); the answer is filed under the account's ref.
  const listedAccounts = credentials.files.filter(isRecord).slice(0, MAX_ACCOUNTS);
  const accounts = listedAccounts
    .map((entry) => ({
      ref: text(entry.auth_index),
      name: text(entry.name) ?? text(entry.id),
      enabled: entry.disabled !== true && entry.requires_sign_in !== true,
    }))
    .filter((account): account is { ref: string; name: string; enabled: boolean } =>
      Boolean(account.ref && account.name),
    );
  const modelsByRef: Record<string, unknown> = {};
  const unreadableModelRefs = new Set<string>();
  const enabledRefs: string[] = [];
  let enabledWithModels = 0;
  // One account at a time: a refusal mid-way stops the rest (the guarded fetch holds the key from then on).
  for (const account of accounts) {
    const res = await request("credentialModels", { name: account.name });
    if (!res.ok) {
      return statusFailure("Models read", res.status);
    }
    if (isHtmlAnswer(res)) {
      return SIGN_IN_PAGE;
    }
    const body = (await res.json().catch(() => null)) as unknown;
    const models = isRecord(body) && Array.isArray(body.models) ? body.models : undefined;
    if (!models || (models.length > 0 && !models.some(hasModelId))) {
      unreadableModelRefs.add(account.ref);
      continue;
    }
    modelsByRef[account.ref] = body;
    if (account.enabled) {
      enabledRefs.push(account.ref);
      if (models.length > 0) {
        enabledWithModels += 1;
      }
    }
  }
  if (enabledRefs.length > 0 && enabledWithModels === 0) {
    for (const ref of enabledRefs) {
      unreadableModelRefs.add(ref);
    }
  }
  const unreadable = unreadableModelRefs.size > 0 ? [...unreadableModelRefs] : undefined;
  const antigravity = listedAccounts.some(
    (entry) => (text(entry.provider) ?? text(entry.type))?.toLowerCase() === ANTIGRAVITY_CHANNEL,
  );
  if (!antigravity) {
    return { ok: true, credentials, modelsByRef, ...(unreadable ? { unreadableModelRefs: unreadable } : {}) };
  }
  const definitions = await request("antigravityModelDefinitions");
  if (definitions.status === 401 || definitions.status === 403) {
    return statusFailure("Model definitions read", definitions.status);
  }
  // An older router without the route (or any other answer) only means no definitions: each id keeps the effort its
  // channel suffix gives it.
  const answer = definitions.ok ? ((await definitions.json().catch(() => null)) as unknown) : undefined;
  return {
    ok: true,
    credentials,
    modelsByRef,
    ...(unreadable ? { unreadableModelRefs: unreadable } : {}),
    ...(answer !== undefined && answer !== null ? { modelDefinitions: { [ANTIGRAVITY_CHANNEL]: answer } } : {}),
  };
}

/** The `readRouterManagement` hook. Any failure (a refusal, a redirect, a timeout) is a failed read, never a throw. */
export async function readCliProxyManagement(ctx: ProviderReadRouterManagementContext): Promise<RouterManagementRead> {
  try {
    return await withTimeout((signal) => readAll(ctx, signal), {
      timeoutMs: ctx.timeoutMs,
      label: "CLIProxyAPI management read",
    });
  } catch (error) {
    // The message only: it names the URL, never a header.
    return { ok: false, error: error instanceof Error ? error.message : String(error), failure: thrownFailure(error) };
  }
}
