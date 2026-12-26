import type { ProviderUsageWindow } from "@/gateway/providerUsage";
import { fullWindowRefill } from "./limit-reset-words";
import type { LimitResetTerms } from "./LimitResetFacts";

/** An agent's ask to use one limit reset, as a take-on card carries it (`limitReset`). */
export type LimitResetAsk = {
  provider: string;
  reason?: string;
  account: string;
  /** What the card shows as facts, as they stand at `now`. */
  termsAt: (now: number) => LimitResetTerms;
};

/** What came of the ask once it was answered (`limitResetOutcome` on the entry that follows the card). */
export type LimitResetAskOutcome = "used" | "not_used" | "unknown" | "declined" | "expired";

const OUTCOMES: readonly LimitResetAskOutcome[] = ["used", "not_used", "unknown", "declined", "expired"];

const words = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;
const finite = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;
const instant = (value: unknown): number | undefined => {
  const at = finite(value);
  return at !== undefined && at > 0 ? at : undefined;
};
const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

function readWindow(value: unknown): ProviderUsageWindow | undefined {
  const raw = record(value);
  const label = words(raw?.label);
  const usedPercent = finite(raw?.usedPercent);
  if (!raw || !label || usedPercent === undefined) return undefined;
  const resetAt = instant(raw.resetAt);
  return {
    label,
    usedPercent,
    ...(resetAt ? { resetAt } : {}),
    ...(raw.accountWide === false ? { accountWide: false } : {}),
    ...(raw.blocked === true ? { blocked: true } : {}),
  };
}

/**
 * The ask, or undefined when a fact the yes rests on is missing or can't be read. The card then shows the runtime's
 * own sentence, which says everything, so nothing is ever left out unseen.
 */
export function readLimitResetAsk(value: unknown): LimitResetAsk | undefined {
  const raw = record(value);
  const provider = words(raw?.provider);
  const account = words(raw?.account);
  const count = finite(raw?.count);
  if (!raw || !provider || !account || count === undefined || !Number.isInteger(count) || count < 1) return undefined;
  // Told neither way, the facts would leave out what a yes does in the router.
  if (typeof raw.behindRouter !== "boolean") return undefined;
  const behindRouter = raw.behindRouter;
  if (!Array.isArray(raw.windows)) return undefined;
  const windows = raw.windows.flatMap((entry: unknown) => readWindow(entry) ?? []);
  if (windows.length !== raw.windows.length) return undefined;
  const expiresAt = instant(raw.expiresAt);
  // An expiry that can't be read is not the same as none.
  if (raw.expiresAt !== undefined && raw.expiresAt !== null && expiresAt === undefined) return undefined;
  return {
    provider,
    account,
    reason: words(raw.reason),
    termsAt: (now) => ({
      accountName: account,
      plan: words(raw.plan),
      resetLabel: words(raw.reset),
      count,
      refills: windows,
      expiresAt,
      ownRefill: fullWindowRefill(windows, now),
      behindRouter,
    }),
  };
}

export function readLimitResetAskOutcome(value: unknown): LimitResetAskOutcome | undefined {
  return OUTCOMES.find((known) => known === value);
}

export function limitResetAskTitle(ask: LimitResetAsk, agentName: string | undefined): string {
  return `${agentName?.trim() || "An agent"} asks to use a limit reset on ${ask.account}`;
}
