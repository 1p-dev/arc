/**
 * Per-account vendor usage reads through CLIProxyAPI's `POST /v8/management/requests/api-call` (T-aefecd2d6b9a).
 *
 * Each derived Claude or Codex sign-in behind a router joins `ProviderUsageOrchestrator` under its own `profileId`
 * (`cliproxy:aN`). This module is the thin adapter that sends the allow-listed vendor usage request through the
 * router (where the router substitutes `$TOKEN$`), unwraps the `{ status_code, header, body }` envelope, and
 * normalizes the response with the shared Claude and Codex parsers from `player-one/plugin-sdk/provider-usage`.
 */
import {
  buildUsageErrorSnapshot,
  buildUsageHttpErrorSnapshot,
  parseClaudeUsagePayload,
  parseCodexUsagePayload,
  withTimeout,
  type ProviderUsageExtraUsage,
  type ProviderUsageLimitReached,
  type ProviderUsageSnapshot,
  type UsageWindow,
} from "player-one/plugin-sdk/provider-usage";
import {
  requestCliProxyVendorUsage,
  resolveCliProxyManagementRoot,
  type CliProxyVendorUsageTarget,
} from "./management-api.js";
import {
  CLIPROXY_USAGE_LABEL,
  lookupTransientCodexAccountId,
  managementKeyRejectedFields,
  settlePassedWindows,
} from "./usage.js";
import { CLIPROXY_PROVIDER_ID } from "./wires.js";

/** Minimum slot before retrying a vendor 401 ("Signed out"), matching the 10-minute vendor refresh cadence. */
export const CLIPROXY_VENDOR_USAGE_INTERVAL_MS = 10 * 60 * 1000;

export type CliProxyVendorUsageAccount = {
  ref: string;
  type: CliProxyVendorUsageTarget;
  prefix: string;
  plan?: string;
};

type ApiCallEnvelope = {
  status_code: number;
  header?: Record<string, unknown>;
  body?: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseEnvelope(raw: unknown): ApiCallEnvelope | null {
  if (!isRecord(raw)) {
    return null;
  }
  const statusCode = raw.status_code;
  if (typeof statusCode !== "number" || !Number.isInteger(statusCode) || statusCode < 100 || statusCode > 599) {
    return null;
  }
  const header = isRecord(raw.header) ? raw.header : undefined;
  const body = typeof raw.body === "string" ? raw.body : "";
  return { status_code: statusCode, header, body };
}

function buildInnerHeaders(raw: Record<string, unknown> | undefined): Headers {
  const headers = new Headers();
  if (!raw) {
    return headers;
  }
  for (const [name, value] of Object.entries(raw)) {
    const entries = Array.isArray(value)
      ? value.filter((item): item is string => typeof item === "string")
      : typeof value === "string"
        ? [value]
        : [];
    for (const entry of entries) {
      try {
        headers.append(name, entry);
      } catch {
        // Ignore malformed upstream header names/values rather than failing the whole read.
      }
    }
  }
  return headers;
}

function signedOutAccountSnapshot(now: number): ProviderUsageSnapshot {
  const issue = {
    reason: "auth" as const,
    severity: "error" as const,
    title: "Signed out",
    message: "This account behind CLIProxyAPI needs a fresh sign-in in the router's panel.",
    action: "review_setup" as const,
    actionLabel: "Open Accounts",
    detail: "HTTP 401",
    attention: true,
  };
  return {
    provider: CLIPROXY_PROVIDER_ID,
    displayName: CLIPROXY_USAGE_LABEL,
    windows: [],
    error: "Signed out",
    routerAccountStatus: "needs-sign-in",
    issue,
    refreshIssue: {
      message: "Signed out",
      observedAt: now,
      // Hold until the next 10-minute slot so a vendor 401 never triggers fast retries.
      retryAt: now + CLIPROXY_VENDOR_USAGE_INTERVAL_MS,
      issue,
    },
  };
}

function applyBlockingMarks(
  windows: readonly UsageWindow[],
  extraUsage: ProviderUsageExtraUsage | undefined,
): { windows: UsageWindow[]; blocked: boolean } {
  if (extraUsage?.canServe === true) {
    return { windows: [...windows], blocked: false };
  }
  let blocked = false;
  const marked = windows.map((window) => {
    if (window.accountWide === false || (window.usedPercent < 100 && window.blocked !== true)) {
      return window;
    }
    blocked = true;
    const retryAt = window.retryAt ?? window.resetAt;
    return {
      ...window,
      usedPercent: Math.max(window.usedPercent, 100),
      blocked: true,
      ...(retryAt !== undefined ? { retryAt } : {}),
    };
  });
  return { windows: marked, blocked };
}

async function readVendorAccountUsage(params: {
  routerRoot: string | undefined;
  managementKey: string;
  routerAccount: CliProxyVendorUsageAccount;
  fetchFn: typeof fetch;
  signal: AbortSignal;
  now: () => number;
  heldUntil?: () => number | undefined;
}): Promise<ProviderUsageSnapshot> {
  const now = params.now();
  const root = resolveCliProxyManagementRoot(params.routerRoot);
  if (!root) {
    return buildUsageErrorSnapshot(CLIPROXY_PROVIDER_ID, "Router address refused for the management key");
  }
  const codexAccountId =
    params.routerAccount.type === "codex"
      ? lookupTransientCodexAccountId(root, params.routerAccount.ref)
      : undefined;
  const res = await requestCliProxyVendorUsage({
    root,
    vendor: params.routerAccount.type,
    authIndex: params.routerAccount.ref,
    managementKey: params.managementKey,
    fetchFn: params.fetchFn,
    signal: params.signal,
    ...(codexAccountId ? { accountId: codexAccountId } : {}),
  });
  // Outer 401/403 is the router refusing the management key (or IP ban), held on the shared hold in management-hold.ts.
  if (res.status === 401 || res.status === 403) {
    return managementKeyRejectedFields(
      res.status,
      (await res.text().catch(() => "")).slice(0, 400),
      now,
      params.heldUntil?.(),
    );
  }
  if (!res.ok) {
    return buildUsageHttpErrorSnapshot({
      provider: CLIPROXY_PROVIDER_ID,
      status: res.status,
      response: res,
      now,
    });
  }
  const envelope = parseEnvelope((await res.json().catch(() => null)) as unknown);
  if (!envelope) {
    return buildUsageErrorSnapshot(CLIPROXY_PROVIDER_ID, "Unsupported response shape");
  }
  if (envelope.status_code === 401) {
    return signedOutAccountSnapshot(now);
  }
  const innerHeaders = buildInnerHeaders(envelope.header);
  if (envelope.status_code < 200 || envelope.status_code >= 300) {
    const syntheticStatus = envelope.status_code >= 200 && envelope.status_code <= 599 ? envelope.status_code : 502;
    const syntheticResponse = new Response(envelope.body ?? "", {
      status: syntheticStatus,
      headers: innerHeaders,
    });
    return buildUsageHttpErrorSnapshot({
      provider: CLIPROXY_PROVIDER_ID,
      status: envelope.status_code,
      response: syntheticResponse,
      now,
    });
  }
  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(envelope.body ?? "");
  } catch {
    return buildUsageErrorSnapshot(CLIPROXY_PROVIDER_ID, "Unsupported response shape");
  }

  let windows: UsageWindow[];
  let extraUsage: ProviderUsageExtraUsage | undefined;
  let limitsReached: ProviderUsageLimitReached[] | undefined;
  let plan: string | undefined;

  if (params.routerAccount.type === "claude") {
    const parsed = parseClaudeUsagePayload(parsedBody);
    windows = parsed.windows;
    extraUsage = parsed.extraUsage;
  } else {
    const parsed = parseCodexUsagePayload(parsedBody, now);
    windows = parsed.windows;
    plan = parsed.plan;
    limitsReached = parsed.limitsReached;
  }

  const settled = settlePassedWindows(windows, now);
  const { windows: finalWindows, blocked } = applyBlockingMarks(settled, extraUsage);

  return {
    provider: CLIPROXY_PROVIDER_ID,
    displayName: CLIPROXY_USAGE_LABEL,
    windows: finalWindows,
    routerAccountStatus: blocked ? "blocked" : "active",
    ...(plan ? { plan } : {}),
    ...(extraUsage ? { extraUsage } : {}),
    ...(limitsReached && limitsReached.length > 0 ? { limitsReached } : {}),
  };
}

/** Per-account `fetchUsageSnapshot` handler for a derived Claude or Codex account behind CLIProxyAPI. */
export async function fetchCliProxyAccountUsageSnapshot(ctx: {
  token: string;
  routerRoot?: string;
  routerAccount: CliProxyVendorUsageAccount;
  routerManagementHeldUntil?: () => number | undefined;
  timeoutMs: number;
  fetchFn: typeof fetch;
  now?: () => number;
}): Promise<ProviderUsageSnapshot> {
  try {
    return await withTimeout(
      (signal) =>
        readVendorAccountUsage({
          routerRoot: ctx.routerRoot,
          managementKey: ctx.token,
          routerAccount: ctx.routerAccount,
          fetchFn: ctx.fetchFn,
          signal,
          now: ctx.now ?? Date.now,
          heldUntil: ctx.routerManagementHeldUntil,
        }),
      { timeoutMs: ctx.timeoutMs, label: "CLIProxyAPI account usage" },
    );
  } catch (error) {
    return buildUsageErrorSnapshot(CLIPROXY_PROVIDER_ID, error instanceof Error ? error.message : String(error));
  }
}
