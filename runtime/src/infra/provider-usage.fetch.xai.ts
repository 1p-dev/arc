import { createSubsystemLogger } from "../logging/subsystem.js";
import { parseFiniteNumber } from "./parse-finite-number.js";
import { buildUsageErrorSnapshot, buildUsageHttpErrorSnapshot } from "./provider-usage.fetch.shared.js";
import { clampPercent, PROVIDER_LABELS } from "./provider-usage.shared.js";
import type {
  ProviderUsageBalance,
  ProviderUsageExtraUsage,
  ProviderUsageSnapshot,
  UsageWindow,
} from "./provider-usage.types.js";
import { withTimeout } from "./timeout.js";

/**
 * The usage meter of an xAI sign-in (SuperGrok / X Premium): the billing read
 * the Grok CLI makes with the same OAuth client and scope our sign-in uses
 * (`grok-cli:access api:access`). The endpoint is undocumented; CodexBar and
 * pi-usage read it the same way. An xAI API key has no reader here: its own
 * endpoint (`GET api.x.ai/v1/api-key`) returns no balance, so a key's credit
 * would need a Management API key.
 */
export const XAI_BILLING_URL = "https://cli-chat-proxy.grok.com/v1/billing?format=credits";
const XAI_TOKEN_AUTH_HEADER = "x-xai-token-auth";
const XAI_TOKEN_AUTH_CLIENT = "xai-grok-cli";
/** xAI API keys carry this prefix. Only the sign-in's bearer goes to the billing proxy. */
const XAI_API_KEY_PREFIX = "xai-";

const DAY_MS = 24 * 60 * 60 * 1000;
const log = createSubsystemLogger("provider-usage/xai");

type XaiBillingPeriod = {
  start?: unknown;
  startTime?: unknown;
  end?: unknown;
  endTime?: unknown;
};

type XaiBillingConfig = {
  creditUsagePercent?: unknown;
  onDemandUsed?: unknown;
  onDemandCap?: unknown;
  prepaidBalance?: unknown;
  currentPeriod?: XaiBillingPeriod | null;
  productUsage?: unknown;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * A number as xAI sends it: plain (`5`, `"5"`) or wrapped protobuf-JSON style
 * (`{ val: 5 }`, `{ val: "5" }`, the string form being how an int64 travels).
 * A live read found `onDemandCap`, `onDemandUsed` and `prepaidBalance` wrapped.
 * Anything else, and a wrapper with no `val`, is no number.
 */
function readNumber(value: unknown): number | undefined {
  return parseFiniteNumber(isRecord(value) ? value.val : value);
}

/** Epoch seconds, epoch milliseconds or an ISO 8601 string, to epoch milliseconds. */
function parseTimestampMs(value: unknown): number | undefined {
  if (typeof value === "string" && value.trim() && !/^\d+(?:\.\d+)?$/.test(value.trim())) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  const numeric = parseFiniteNumber(value);
  if (numeric === undefined || numeric <= 0) {
    return undefined;
  }
  return numeric < 10_000_000_000 ? numeric * 1000 : numeric;
}

/**
 * The allowance's name, from the length of its period: "Week" for a weekly
 * allowance, so the Accounts row draws its week bar and the cooldown reads a
 * weekly limit. A period we cannot measure is just the allowance.
 */
function allowanceLabel(start: number | undefined, end: number | undefined): string {
  if (start === undefined || end === undefined || end <= start) {
    return "Allowance";
  }
  const days = (end - start) / DAY_MS;
  if (days >= 6 && days <= 8) {
    return "Week";
  }
  if (days >= 0.9 && days <= 1.1) {
    return "Day";
  }
  if (days >= 27 && days <= 32) {
    return "Month";
  }
  return "Allowance";
}

function buildAllowanceWindow(config: XaiBillingConfig): UsageWindow | undefined {
  const hasPeriod = isRecord(config.currentPeriod);
  // The reply looks like protobuf JSON, which leaves out a field at its zero
  // value: a period with no percent is an allowance nothing has used yet.
  const percent = readNumber(config.creditUsagePercent) ?? (hasPeriod ? 0 : undefined);
  if (percent === undefined) {
    return undefined;
  }
  const period: XaiBillingPeriod = hasPeriod ? (config.currentPeriod as XaiBillingPeriod) : {};
  const start = parseTimestampMs(period.start ?? period.startTime);
  const end = parseTimestampMs(period.end ?? period.endTime);
  return {
    label: allowanceLabel(start, end),
    usedPercent: clampPercent(percent),
    ...(end !== undefined ? { resetAt: end } : {}),
  };
}

/**
 * UNVERIFIED UNIT: the money fields (`onDemandCap`, `onDemandUsed`,
 * `prepaidBalance`) are read as US dollars in major units. xAI may send cents
 * (or credits), which would show 100 times too much. The live account that
 * showed the `{ val }` wrapping had every figure at 0, so the unit is still
 * unchecked: confirm it on an account with a non-zero figure, then change the
 * scale here (and in `buildPrepaidBalance`) if needed. The percentage is
 * unit-free and unaffected.
 *
 * On-demand usage is xAI's pay-past-the-allowance, the same idea as Anthropic's
 * extra usage: while the cap has room, a full allowance does not stop the
 * account, so `canServe` keeps the usage cooldown from benching it.
 */
function buildOnDemandUsage(config: XaiBillingConfig): ProviderUsageExtraUsage | undefined {
  const cap = readNumber(config.onDemandCap);
  if (cap === undefined) {
    return undefined;
  }
  const used = Math.max(0, readNumber(config.onDemandUsed) ?? 0);
  const enabled = cap > 0;
  const spendLimitReached = enabled && used >= cap;
  return {
    enabled,
    canServe: enabled && !spendLimitReached,
    spendLimitReached,
    ...(enabled ? { usedPercent: clampPercent((used / cap) * 100) } : {}),
    monthlyLimit: cap,
    usedCredits: used,
    currency: "USD",
    decimalPlaces: 2,
  };
}

function buildPrepaidBalance(config: XaiBillingConfig): ProviderUsageBalance | undefined {
  // Unit unverified: see the note above `buildOnDemandUsage`.
  const amount = readNumber(config.prepaidBalance);
  // A zero balance says nothing a subscription needs to see.
  if (amount === undefined || amount === 0) {
    return undefined;
  }
  return { label: "Prepaid balance", amount: amount.toFixed(2), currency: "USD" };
}

let shapeLogged = false;

const SHAPE_FIELD_LIMIT = 30;
const SHAPE_NAME_LIMIT = 40;

/** Field names the provider chose, so bounded in count and length before they reach a log. */
function fieldNames(record: Record<string, unknown>): string {
  return Object.keys(record)
    .toSorted()
    .slice(0, SHAPE_FIELD_LIMIT)
    .map((name) => name.slice(0, SHAPE_NAME_LIMIT))
    .join(",");
}

/**
 * The reply's field names, once per process and never a value: the endpoint is
 * undocumented, and this line is how the first live read tells us its shape.
 */
function logShapeOnce(config: XaiBillingConfig): void {
  if (shapeLogged) {
    return;
  }
  shapeLogged = true;
  log.info("xai usage shape", {
    evt: "xai-usage-shape",
    configFields: fieldNames(config),
    periodFields: isRecord(config.currentPeriod) ? fieldNames(config.currentPeriod) : "none",
  });
}

export function parseXaiBillingResponse(payload: unknown): ProviderUsageSnapshot {
  const config = isRecord(payload) && isRecord(payload.config) ? (payload.config as XaiBillingConfig) : undefined;
  if (!config) {
    return buildUsageErrorSnapshot("xai", "Unsupported response shape");
  }
  logShapeOnce(config);
  const window = buildAllowanceWindow(config);
  const extraUsage = buildOnDemandUsage(config);
  const balance = buildPrepaidBalance(config);
  return {
    provider: "xai",
    displayName: PROVIDER_LABELS.xai,
    windows: window ? [window] : [],
    ...(balance ? { balance } : {}),
    ...(extraUsage ? { extraUsage } : {}),
  };
}

export async function fetchXaiUsage(
  token: string,
  timeoutMs: number,
  fetchFn: typeof fetch,
): Promise<ProviderUsageSnapshot> {
  if (token.trim().toLowerCase().startsWith(XAI_API_KEY_PREFIX)) {
    // An inference key is never sent to the sign-in's billing proxy.
    return { provider: "xai", displayName: PROVIDER_LABELS.xai, windows: [] };
  }
  // The deadline covers reading the reply, not only its headers.
  return await withTimeout((signal) => readXaiUsage(token, fetchFn, signal), {
    timeoutMs,
    label: "xAI usage",
  });
}

async function readXaiUsage(token: string, fetchFn: typeof fetch, signal: AbortSignal): Promise<ProviderUsageSnapshot> {
  const res = await fetchFn(XAI_BILLING_URL, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      [XAI_TOKEN_AUTH_HEADER]: XAI_TOKEN_AUTH_CLIENT,
      Accept: "application/json",
    },
    signal,
  });
  if (!res.ok) {
    return buildUsageHttpErrorSnapshot({
      provider: "xai",
      status: res.status,
      tokenExpiredStatuses: [401],
      response: res,
    });
  }
  return parseXaiBillingResponse(await res.json().catch(() => null));
}
