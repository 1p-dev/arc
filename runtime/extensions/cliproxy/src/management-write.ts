/**
 * The naming write (A-1201-12, D-1201-router-accounts-named-at-connect): Arc gives each unnamed account behind the
 * router the model prefix core chose (`a1`, `a2`…), once, after the owner's confirm. Core picks the accounts and the
 * names and keeps the counter; this file only writes, through the one allow-listed write in `management-api.ts`.
 *
 * - Each account is looked up by its ref (`auth_index`) in a fresh credentials list, for the file name the write takes.
 * - Before naming an account, its own models answer is read again: a `/` in any id means the router already gives it
 *   a prefix (or one can't be told apart from a vendor id), so it is skipped. A name the customer set is never
 *   overwritten, whatever core asked.
 * - The body is `{name, prefix}` and nothing else.
 * - One account at a time; the first failure stops the run, and core takes back what this run named. An account the
 *   route can't name (404 config-sourced, 409 plugin-made, CLIProxyAPI v8.0.52 PatchAuthFileFields) is skipped.
 *
 * All of it runs under the read's guarded fetch, so a refused key holds every later read and write.
 */
import { withTimeout } from "player-one/plugin-sdk/provider-usage";
import type {
  ProviderAssignRouterAccountPrefixesContext,
  RouterAccountNameOutcome,
  RouterAccountNamingWrite,
} from "player-one/plugin-sdk/router-provider";
import { requestCliProxyManagement, resolveCliProxyManagementRoot } from "./management-api.js";

/** The prefixes Arc gives: opaque, lower case, short (core's `isRouterAccountPrefix`). Empty takes one back. */
const PREFIX_RE = /^[a-z][a-z0-9]{0,7}$/u;
const MAX_ASSIGNMENTS = 64;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** True when the account's models answer lists models and none has a `/` (no prefix, nothing vendor-like). */
function servesOnlyPlainIds(answer: unknown): boolean {
  const list = isRecord(answer) && Array.isArray(answer.models) ? answer.models : [];
  const ids = list.filter(isRecord).map((entry) => text(entry.id));
  return ids.length > 0 && ids.every((id) => id !== undefined && !id.includes("/"));
}

async function assignAll(
  ctx: ProviderAssignRouterAccountPrefixesContext,
  signal: AbortSignal,
  results: RouterAccountNameOutcome[],
): Promise<RouterAccountNamingWrite> {
  const root = resolveCliProxyManagementRoot(ctx.routerRoot);
  if (!root) {
    return { ok: false, error: "Router address refused for the management key", results };
  }
  const assignments = ctx.assignments.slice(0, MAX_ASSIGNMENTS);
  for (const assignment of assignments) {
    if (!text(assignment.ref) || (assignment.prefix !== "" && !PREFIX_RE.test(assignment.prefix))) {
      return { ok: false, error: "A name Arc does not give was asked for", results };
    }
  }
  const send = (
    route: "credentials" | "credentialModels" | "credentialPrefix",
    extra: { query?: Record<string, string>; body?: Record<string, string> } = {},
  ) => requestCliProxyManagement({ root, route, managementKey: ctx.token, fetchFn: ctx.fetchFn, signal, ...extra });
  const listed = await send("credentials");
  if (!listed.ok) {
    return { ok: false, error: `Credentials read answered HTTP ${listed.status}`, results };
  }
  const credentials = (await listed.json().catch(() => null)) as unknown;
  if (!isRecord(credentials) || !Array.isArray(credentials.files)) {
    return { ok: false, error: "Unsupported credentials shape", results };
  }
  const nameByRef = new Map<string, string>();
  // A router that lists `prefix` (8.0.52 does not) says outright which accounts already have a name (review-773 P3-1).
  const listedPrefix = new Set<string>();
  for (const entry of credentials.files.filter(isRecord)) {
    const ref = text(entry.auth_index);
    const name = text(entry.name) ?? text(entry.id);
    if (ref && name && !nameByRef.has(ref)) {
      nameByRef.set(ref, name);
      if (text(entry.prefix)) {
        listedPrefix.add(ref);
      }
    }
  }
  for (const { ref, prefix } of assignments) {
    const name = nameByRef.get(ref);
    if (!name) {
      results.push({ ref, prefix, outcome: "skipped", reason: "not_listed" });
      continue;
    }
    if (prefix && listedPrefix.has(ref)) {
      results.push({ ref, prefix, outcome: "skipped", reason: "named_or_unknown" });
      continue;
    }
    if (prefix) {
      const models = await send("credentialModels", { query: { name } });
      if (!models.ok) {
        results.push({ ref, prefix, outcome: "failed", status: models.status, reason: "models_read" });
        return { ok: false, error: `Models read answered HTTP ${models.status}`, results };
      }
      if (!servesOnlyPlainIds((await models.json().catch(() => null)) as unknown)) {
        results.push({ ref, prefix, outcome: "skipped", reason: "named_or_unknown" });
        continue;
      }
    }
    const written = await send("credentialPrefix", { body: { name, prefix } });
    // 404: an account the router keeps in its config, not a file; 409: one a router plugin makes. Neither takes a
    // name through this route, and nothing was written, so the run goes on to the next account.
    if (prefix && (written.status === 404 || written.status === 409)) {
      results.push({ ref, prefix, outcome: "skipped", status: written.status, reason: "not_writable" });
      continue;
    }
    if (!written.ok) {
      results.push({ ref, prefix, outcome: "failed", status: written.status, reason: "write" });
      return { ok: false, error: `Naming answered HTTP ${written.status}`, results };
    }
    results.push({ ref, prefix, outcome: prefix ? "named" : "cleared" });
  }
  return { ok: true, results };
}

/** The `assignRouterAccountPrefixes` hook. Any failure (a refusal, a redirect, a timeout) is a failed run, never a throw. */
export async function assignCliProxyAccountPrefixes(
  ctx: ProviderAssignRouterAccountPrefixesContext,
): Promise<RouterAccountNamingWrite> {
  // Filled as the run goes, so a timeout still says which writes were made.
  const results: RouterAccountNameOutcome[] = [];
  try {
    return await withTimeout((signal) => assignAll(ctx, signal, results), {
      timeoutMs: ctx.timeoutMs,
      label: "CLIProxyAPI account naming",
    });
  } catch (error) {
    // The message only: it names the URL, never a header.
    return { ok: false, error: error instanceof Error ? error.message : String(error), results: [...results] };
  }
}
