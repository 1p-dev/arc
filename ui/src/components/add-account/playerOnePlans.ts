/**
 * Player One AI plans (A-1201-11) as the Add an account card reads them: the answer of `providers.plans.check` and
 * `providers.plans.use` (runtime `PlayerOnePlanCheckResult`, `agents/providers/player-one-plans.ts`), turned into one
 * of the card's five states, and a plan account's usage line from the provider's usage snapshot.
 */
import type { ProviderUsageSnapshot } from "@/gateway/providerUsage";
import { safeExternalUrl } from "@/lib/provider-links";

/** The full Player One Provider (Add an account card, paid plans and client keys). */
export const PLAYER_ONE_PROVIDER_ID = "player-one-provider";

/** The hidden free-trial Player One extension (`player-one-trial:plan-<id>`), managed by Player One (T-1207). */
export const PLAYER_ONE_TRIAL_PROVIDER_ID = "player-one-trial";

/** The display title for Player One Trial across windows and dialogs (T-1207). */
export const PLAYER_ONE_TRIAL_DISPLAY_NAME = "Player One AI";

export function isPlayerOneTrialProvider(providerId: string | undefined): boolean {
  return typeof providerId === "string" && providerId.trim().toLowerCase() === PLAYER_ONE_TRIAL_PROVIDER_ID;
}

export function isPlayerOnePlanProvider(providerId: string | undefined): boolean {
  if (typeof providerId !== "string") return false;
  const normalized = providerId.trim().toLowerCase();
  return normalized === PLAYER_ONE_PROVIDER_ID || normalized === PLAYER_ONE_TRIAL_PROVIDER_ID;
}

export type PlanPill = "in-use" | "available" | "used-up";

export interface PlanRow {
  id: string;
  name: string;
  /** What the plan's model shows as, "Player One AI". */
  displayName: string;
  profileId: string;
  pill: PlanPill;
  /** `connected`: its account is in use. `removed` / `available`: can be enabled with "Use this plan". `no-key`: neither. */
  account: "connected" | "removed" | "available" | "no-key";
}

export type PlansState =
  | { kind: "checking" }
  | { kind: "found"; plans: PlanRow[] }
  | { kind: "none"; plansUrl?: string }
  | { kind: "unreachable" }
  | { kind: "no-source" };

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function planRow(raw: unknown): PlanRow[] {
  if (!raw || typeof raw !== "object") return [];
  const plan = raw as Record<string, unknown>;
  const id = text(plan.id);
  const profileId = text(plan.profileId);
  if (!id || !profileId) return [];
  const account: PlanRow["account"] =
    plan.account === "connected" || plan.account === "removed" || plan.account === "available"
      ? plan.account
      : "no-key";
  // A plan that cannot serve (used up, or suspended by the platform) reads Used up; otherwise its account says.
  const pill: PlanPill =
    plan.status === "exhausted" || plan.status === "suspended"
      ? "used-up"
      : account === "connected"
        ? "in-use"
        : "available";
  return [{ id, name: text(plan.name) ?? id, displayName: text(plan.displayName) ?? "Player One AI", profileId, pill, account }];
}

/** The card's state from the RPC's answer; anything it cannot read is "can't reach", which offers Check again. */
export function plansStateOf(payload: unknown): PlansState {
  if (!payload || typeof payload !== "object") return { kind: "unreachable" };
  const answer = payload as Record<string, unknown>;
  switch (answer.status) {
    case "no-source":
      return { kind: "no-source" };
    case "none": {
      // https only, no user or password in it (`safeExternalUrl`): See plans opens it.
      const plansUrl = safeExternalUrl(answer.plansUrl);
      return { kind: "none", ...(plansUrl ? { plansUrl } : {}) };
    }
    case "ok": {
      const plans = Array.isArray(answer.plans) ? answer.plans.flatMap(planRow) : [];
      return plans.length > 0 ? { kind: "found", plans } : { kind: "none" };
    }
    default:
      return { kind: "unreachable" };
  }
}

/** A window's name as the line says it: "this week" for the provider's "Weekly", else the name itself. */
function windowWords(label: string): string {
  const trimmed = label.trim();
  switch (trimmed.toLowerCase()) {
    case "weekly":
      return "this week";
    case "daily":
      return "today";
    case "monthly":
      return "this month";
    default:
      return /\ballowance$/i.test(trimmed) ? `the ${trimmed}` : `the ${trimmed} allowance`;
  }
}

/**
 * The plan account's usage line from its usage snapshot, its tightest account-wide window: "37% of this week used ·
 * resets Mon 09:00". Undefined when the snapshot has no window to read.
 */
export function planUsageLine(
  snapshot: ProviderUsageSnapshot | undefined,
  locale?: string,
  now: number = Date.now(),
): string | undefined {
  const windows = (snapshot?.windows ?? []).filter(
    (window) =>
      window.accountWide !== false &&
      Number.isFinite(window.usedPercent) &&
      text(window.label) &&
      !(typeof window.resetAt === "number" && Number.isFinite(window.resetAt) && window.resetAt <= now),
  );
  if (windows.length === 0) return undefined;
  const tightest = windows.reduce((a, b) => (b.usedPercent > a.usedPercent ? b : a));
  const percent = Math.round(Math.min(100, Math.max(0, tightest.usedPercent)));
  const used = `${percent}% of ${windowWords(tightest.label)} used`;
  if (typeof tightest.resetAt !== "number" || !Number.isFinite(tightest.resetAt)) return used;
  const resets = new Date(tightest.resetAt).toLocaleString(locale, { weekday: "short", hour: "2-digit", minute: "2-digit" });
  return `${used} · resets ${resets}`;
}
