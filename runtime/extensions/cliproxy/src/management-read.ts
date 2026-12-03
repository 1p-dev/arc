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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

async function readAll(ctx: ProviderReadRouterManagementContext, signal: AbortSignal): Promise<RouterManagementRead> {
  const root = resolveCliProxyManagementRoot(ctx.routerRoot);
  if (!root) {
    return { ok: false, error: "Router address refused for the management key" };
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
    return { ok: false, error: `Credentials read answered HTTP ${listed.status}` };
  }
  const credentials = (await listed.json().catch(() => null)) as unknown;
  if (!isRecord(credentials) || !Array.isArray(credentials.files)) {
    return { ok: false, error: "Unsupported credentials shape" };
  }
  recordTransientRouterAccountHints(root, credentials, Date.now());
  // The models query takes the account's file name (or its id); the answer is filed under the account's ref.
  const listedAccounts = credentials.files.filter(isRecord).slice(0, MAX_ACCOUNTS);
  const accounts = listedAccounts
    .map((entry) => ({ ref: text(entry.auth_index), name: text(entry.name) ?? text(entry.id) }))
    .filter((account): account is { ref: string; name: string } => Boolean(account.ref && account.name));
  const modelsByRef: Record<string, unknown> = {};
  // One account at a time: a refusal mid-way stops the rest (the guarded fetch holds the key from then on).
  for (const account of accounts) {
    const res = await request("credentialModels", { name: account.name });
    if (!res.ok) {
      return { ok: false, error: `Models read answered HTTP ${res.status}` };
    }
    modelsByRef[account.ref] = (await res.json().catch(() => null)) as unknown;
  }
  const antigravity = listedAccounts.some(
    (entry) => (text(entry.provider) ?? text(entry.type))?.toLowerCase() === ANTIGRAVITY_CHANNEL,
  );
  if (!antigravity) {
    return { ok: true, credentials, modelsByRef };
  }
  const definitions = await request("antigravityModelDefinitions");
  if (definitions.status === 401 || definitions.status === 403) {
    return { ok: false, error: `Model definitions read answered HTTP ${definitions.status}` };
  }
  // An older router without the route (or any other answer) only means no definitions: each id keeps the effort its
  // channel suffix gives it.
  const answer = definitions.ok ? ((await definitions.json().catch(() => null)) as unknown) : undefined;
  return {
    ok: true,
    credentials,
    modelsByRef,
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
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
