/**
 * The running-low notice of a Player One AI plan (A-1201-11, A3; plan section 5): one chat notice per usage window
 * cycle, when the tightest window's share crosses the plan's `warnAtPercent` (default 80).
 *
 * Nothing new is read for it: the share is the usage snapshot Arc already holds for the plan's key
 * (`extensions/player-one-provider/usage.ts`, held by the usage orchestrator and read with `peekProviderUsageSnapshots`,
 * which starts no request). It is looked at when a turn on the plan account has just been served, and told to that chat
 * as a passive typed entry (`usage-notice`): it joins the running turn or is recorded with none, and never starts one.
 *
 * Once per cycle: a cycle is the window's name and its reset (`weekly@<resetAt>`), so the next cycle of the same window
 * is new. The cycles told are kept on the plan check's marker (`recordPlayerOnePlanUsageNotice`), across restarts. A
 * window already at 100% or blocked gets no notice: the used-up card says that.
 */
import {
  PLAYER_ONE_AI_DISPLAY_NAME,
  PLAYER_ONE_PLAN_DEFAULT_WARN_PERCENT,
  PLAYER_ONE_PLAN_MARKER_PROVIDER_ID,
  playerOnePlanIdOfProfile,
  playerOnePlanProviderOfProfile,
} from "../../canon/player-one-plans.js";
import { peekProviderUsageSnapshots } from "../../infra/provider-usage.load.js";
import type { ProviderUsageSnapshot, UsageWindow } from "../../infra/provider-usage.types.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { deliverPassiveSystemEntry } from "../session-input/passive-entry.js";
import { readPlayerOnePlanMarker, recordPlayerOnePlanUsageNotice } from "./player-one-plans.js";
import { getProvider } from "./store.js";

const log = createSubsystemLogger("agents/player-one-plans");

export type PlayerOnePlanUsageNotice = {
  /** The window's name and reset: what makes this cycle this one. */
  cycle: string;
  usedPercent: number;
  window: UsageWindow;
};

/** Pure. The notice due for `snapshot`, if any, given the plan's warning share and the cycles already told. */
export function decidePlayerOnePlanUsageNotice(params: {
  snapshot: Pick<ProviderUsageSnapshot, "windows"> | undefined;
  warnAtPercent: number;
  told: readonly string[];
  now?: number;
}): PlayerOnePlanUsageNotice | undefined {
  const windows = (params.snapshot?.windows ?? []).filter(
    (window) =>
      window.accountWide !== false &&
      Number.isFinite(window.usedPercent) &&
      (params.now === undefined || window.resetAt === undefined || window.resetAt > params.now),
  );
  const tightest = windows.reduce<UsageWindow | undefined>(
    (most, window) => (!most || window.usedPercent > most.usedPercent ? window : most),
    undefined,
  );
  if (!tightest || tightest.blocked || tightest.usedPercent >= 100 || tightest.usedPercent < params.warnAtPercent) {
    return undefined;
  }
  const cycle = `${tightest.label}@${tightest.resetAt ?? "open"}`;
  if (params.told.includes(cycle)) {
    return undefined;
  }
  return { cycle, usedPercent: tightest.usedPercent, window: tightest };
}

function formatReset(resetAt: number | undefined): string {
  if (resetAt === undefined) {
    return "";
  }
  return ` It resets ${new Date(resetAt).toISOString().slice(0, 16).replace("T", " ")} UTC.`;
}

/** The notice's words: the share used, of which window, and when it resets. Never the model's real name. */
export function playerOnePlanUsageNoticeText(notice: PlayerOnePlanUsageNotice): string {
  const share = Math.floor(notice.usedPercent);
  const windowLabel = notice.window.label.trim();
  const phrase = /\ballowance$/i.test(windowLabel) ? windowLabel : `${windowLabel} allowance`;
  return `${PLAYER_ONE_AI_DISPLAY_NAME}: ${share}% of this plan's ${phrase} is used.${formatReset(notice.window.resetAt)}`;
}

export type PlayerOnePlanUsageNoticeDeps = {
  now: () => number;
  snapshots: (now: number) => ProviderUsageSnapshot[];
  /** The plan's warning share and the cycles told, from the plan check's marker. */
  plan: (planId: string) => { warnAtPercent?: number; told: string[] } | undefined;
  /** Record the cycle as told; false when it already was (another turn got there first). */
  record: (planId: string, cycle: string) => boolean;
  deliver: typeof deliverPassiveSystemEntry;
};

const defaultDeps: PlayerOnePlanUsageNoticeDeps = {
  now: Date.now,
  snapshots: (now) => peekProviderUsageSnapshots(now),
  plan: (planId) => {
    const marker = readPlayerOnePlanMarker(getProvider(PLAYER_ONE_PLAN_MARKER_PROVIDER_ID));
    if (!marker) {
      return undefined;
    }
    const summary = marker.plans?.find((plan) => plan.id === planId);
    return {
      ...(summary?.warnAtPercent !== undefined ? { warnAtPercent: summary.warnAtPercent } : {}),
      told: marker.usageNotices?.[planId] ?? [],
    };
  },
  record: (planId, cycle) => recordPlayerOnePlanUsageNotice(planId, cycle),
  deliver: deliverPassiveSystemEntry,
};

/**
 * After a turn on a plan account was served: tell its chat, once per cycle, that the plan is running low. Returns the
 * notice it sent, if any. Never throws: a notice that cannot be sent is logged and the turn is untouched.
 */
export async function maybeNotifyPlayerOnePlanUsage(
  params: { sessionKey: string; profileId: string },
  overrides?: Partial<PlayerOnePlanUsageNoticeDeps>,
): Promise<PlayerOnePlanUsageNotice | undefined> {
  const d = overrides ? { ...defaultDeps, ...overrides } : defaultDeps;
  try {
    const planId = playerOnePlanIdOfProfile(params.profileId);
    const plan = planId ? d.plan(planId) : undefined;
    if (!planId || !plan) {
      return undefined;
    }
    const now = d.now();
    const provider = playerOnePlanProviderOfProfile(params.profileId);
    const snapshot = d
      .snapshots(now)
      .find((entry) => entry.provider === provider && entry.profileId === params.profileId);
    const notice = decidePlayerOnePlanUsageNotice({
      snapshot,
      warnAtPercent: plan.warnAtPercent ?? PLAYER_ONE_PLAN_DEFAULT_WARN_PERCENT,
      told: plan.told,
      now,
    });
    if (!notice || !d.record(planId, notice.cycle)) {
      return undefined;
    }
    await d.deliver({
      sessionKey: params.sessionKey,
      idempotencyKey: `player-one-plan-usage:${planId}:${notice.cycle}`,
      type: "usage-notice",
      severity: "warn",
      text: playerOnePlanUsageNoticeText(notice),
      data: {
        provider,
        planId,
        usedPercent: notice.usedPercent,
        window: notice.window.label,
        ...(notice.window.resetAt !== undefined ? { resetAt: notice.window.resetAt } : {}),
        cardOnly: true,
      },
    });
    log.info(
      `evt=plan_usage_notice plan=${planId} cycle=${notice.cycle} usedPercent=${Math.floor(notice.usedPercent)}`,
    );
    return notice;
  } catch (err) {
    log.warn(`evt=plan_usage_notice_failed error=${err instanceof Error ? err.name : "unknown"}`);
    return undefined;
  }
}

/** The run loop's call: fire and forget, so a served turn never waits on it. */
export function notifyPlayerOnePlanUsage(params: { sessionKey: string; profileId: string }): void {
  void maybeNotifyPlayerOnePlanUsage(params);
}
