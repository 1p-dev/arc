/**
 * `providers` action=use_reset: an agent asks to use one of the limit resets a provider granted an account. It can't be
 * undone, so every use needs the operator's own yes on a card, each time: no standing permission, and the agent's own
 * confirm token counts for nothing. The card doesn't hold the turn (`policy/take-on-card.ts`); the reset is used on the
 * yes, by this module alone, and the asking chat is told what came of it.
 */

import { randomUUID } from "node:crypto";
import { readOpenLimitResetAttempts } from "../../gateway/limit-resets/attempts.js";
import { useLimitReset, type UseLimitResetAnswer } from "../../gateway/limit-resets/use-limit-reset.js";
import type { ExecApprovalLimitReset, LimitResetCardOutcome } from "../../infra/exec-approvals.js";
import { currentLimitResets } from "../../infra/provider-usage.limit-resets.js";
import { peekProviderUsageSnapshots } from "../../infra/provider-usage.load.js";
import type {
  ProviderLimitReset,
  ProviderLimitResets,
  ProviderUsageSnapshot,
} from "../../infra/provider-usage.types.js";
import { distinctAccountName } from "../auth-profiles/account-page-name.js";
import { loadAuthProfileStore } from "../auth-profiles/store.js";
import { visibleOnCard } from "./policy/card-text.js";
import type { OperatorDeviceTurn } from "./policy/operator-devices.js";
import {
  raiseTakeOnCardPending,
  type TakeOnCardAnswerNote,
  type TakeOnCardPendingDeps,
} from "./policy/take-on-card.js";
import { isOutsideSessionToolTurn } from "./sessions-access.js";

const REASON_MAX_CHARS = 300;

export type UseResetCtx = {
  sessionKey: string;
  runId: string;
  agentId: string;
  sandboxed: boolean;
  operatorDeviceTurn?: OperatorDeviceTurn;
};

export type UseResetDeps = {
  snapshots: () => ProviderUsageSnapshot[];
  accountName: (profileId: string) => string;
  openAttempt: (profileId: string, now: number) => { resetId: string; attemptId: string } | undefined;
  /** Whether someone other than the operator started the turn. */
  isOutsideTurn: (runId: string) => boolean;
  use: typeof useLimitReset;
  now: () => number;
  /** The operator's card and the note to the chat, for tests. */
  card?: TakeOnCardPendingDeps;
};

/** The account as the card, its sentence and the entry after it name it. */
export const cardAccountName = (profileId: string): string => distinctAccountName(loadAuthProfileStore(), profileId);

const DEFAULT_DEPS: UseResetDeps = {
  snapshots: () => peekProviderUsageSnapshots(),
  accountName: cardAccountName,
  openAttempt: (profileId, now) => readOpenLimitResetAttempts(now).get(profileId),
  isOutsideTurn: isOutsideSessionToolTurn,
  use: useLimitReset,
  now: () => Date.now(),
};

function err(code: string, message: string) {
  return { status: "error", error: code, message };
}

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/**
 * What the card draws beside its sentence, with nothing in it hidden. The windows are those the reset
 * refills, and none when the provider doesn't say.
 */
function cardDetails(
  snapshot: ProviderUsageSnapshot,
  limitResets: ProviderLimitResets,
  reset: ProviderLimitReset,
  names: { account: string; reason: string },
): ExecApprovalLimitReset {
  const windows = snapshot.windows.filter((window) => reset.refills.includes(window.label));
  return {
    provider: snapshot.provider,
    account: visibleOnCard(names.account),
    ...(snapshot.plan ? { plan: visibleOnCard(snapshot.plan) } : {}),
    ...(reset.label ? { reset: visibleOnCard(reset.label) } : {}),
    left: reset.left,
    count: Math.max(limitResets.count, reset.left),
    behindRouter: snapshot.viaRef !== undefined,
    windows: windows.map((window) => ({
      label: visibleOnCard(window.label),
      usedPercent: window.usedPercent,
      ...(window.resetAt !== undefined ? { resetAt: window.resetAt } : {}),
      ...(window.accountWide === false ? { accountWide: false as const } : {}),
      ...(window.blocked === true ? { blocked: true as const } : {}),
    })),
    ...(reset.expiresAt !== undefined ? { expiresAt: reset.expiresAt } : {}),
    reason: visibleOnCard(names.reason),
  };
}

/** The card's sentence. It says everything the decision needs, for a chat channel that shows only this line. */
function cardLine(details: ExecApprovalLimitReset): string {
  const windows = details.windows.map((window) => `${window.label} ${Math.round(window.usedPercent)}% used`).join(", ");
  return [
    `Use ${details.reset ? `"${details.reset}"` : "a limit reset"} on ${details.account}? This can't be undone.`,
    windows ? `It refills: ${windows}.` : "The provider doesn't say which limits it refills.",
    `${details.left} left.`,
    details.expiresAt !== undefined ? `Expires ${new Date(details.expiresAt).toISOString()}.` : "",
    details.behindRouter
      ? "If the router has paused this account, it is switched off and on there for a moment, also for anyone else who uses that router."
      : "",
    `The agent's reason: ${details.reason}`,
  ]
    .filter(Boolean)
    .join(" ");
}

function noteFor(answer: UseLimitResetAnswer, account: string): TakeOnCardAnswerNote {
  return { ...noteWords(answer, account), limitResetOutcome: cardOutcome(answer) };
}

function cardOutcome(answer: UseLimitResetAnswer): LimitResetCardOutcome {
  if (!answer.ok) {
    return "not_used";
  }
  const { outcome } = answer.result;
  return outcome === "used" || outcome === "already_used" ? "used" : outcome === "unknown" ? "unknown" : "not_used";
}

function noteWords(answer: UseLimitResetAnswer, account: string): TakeOnCardAnswerNote {
  const yes = "The operator said yes on the card";
  if (!answer.ok) {
    return { event: "denied", text: `${yes}, but the reset was not used on ${account}: ${answer.message}` };
  }
  const { outcome, cooldownCleared, stillBlocked } = answer.result;
  switch (outcome) {
    case "used":
    case "already_used":
      return {
        event: "completed",
        text: `${yes}, and the reset is used on ${account}. ${
          stillBlocked
            ? "A limit that stops the account still reads full, so Arc keeps it paused and reads it again in a minute."
            : cooldownCleared
              ? "Arc can use this account again."
              : "Arc could not confirm that every pause on the account is lifted; check action=cooldowns."
        } Continue the task.`,
      };
    case "nothing_to_reset":
      return { event: "denied", text: `${yes}, but the provider found nothing to reset on ${account}. None was used.` };
    case "none_left":
      return { event: "denied", text: `${yes}, but ${account} has no such reset left. None was used.` };
    case "not_usable":
      return { event: "denied", text: `${yes}, but the provider did not allow it on ${account}. None was used.` };
    case "unknown":
      return {
        event: "denied",
        text: `${yes}, but the provider's answer was lost, so it is not known whether the reset was used on ${account}. Check the account's usage with action=list. The operator can repeat the same attempt in Accounts for 10 minutes, which can't use a second one.`,
      };
  }
}

export async function executeUseReset(
  params: Record<string, unknown>,
  ctx: UseResetCtx,
  deps: UseResetDeps = DEFAULT_DEPS,
) {
  const profileId = text(params.profileId);
  const resetId = text(params.resetId);
  const reason = text(params.reason).slice(0, REASON_MAX_CHARS);
  if (!profileId || !resetId || !reason) {
    return err(
      "invalid_params",
      "use_reset needs `profileId`, `resetId` (from the account's usage.limitResets in action=list) and `reason`, which the operator reads on the card.",
    );
  }
  if (ctx.sandboxed) {
    return err("not_allowed", "A sandboxed agent can't ask to use a limit reset.");
  }
  if (deps.isOutsideTurn(ctx.runId)) {
    return err("not_allowed", "Only a turn the operator started can ask to use a limit reset.");
  }
  if (!ctx.sessionKey.trim()) {
    return err("operator_unavailable", "This call has no chat to ask the operator in. Nothing was used.");
  }
  const now = deps.now();
  const snapshot = deps.snapshots().find((entry) => entry.profileId === profileId);
  const limitResets = currentLimitResets(snapshot?.limitResets, now);
  const reset = limitResets?.resets.find((entry) => entry.id === resetId);
  if (!snapshot || !limitResets || !reset) {
    return err("unknown_reset", `${profileId} shows no reset "${resetId}". See its usage.limitResets in action=list.`);
  }
  if (limitResets.use !== "arc" || !reset.usableNow) {
    return err(
      "not_usable",
      limitResets.use === "arc"
        ? "This reset can't be used now; its `whyNot` in action=list says why."
        : `Arc can't use this account's resets. The operator uses them at ${limitResets.linkUrl ?? "the provider's own site"}.`,
    );
  }
  const details = cardDetails(snapshot, limitResets, reset, { account: deps.accountName(profileId), reason });
  const { account } = details;
  // An unconfirmed use of the same reset is repeated as the same attempt, so a yes can't use a second one.
  const open = deps.openAttempt(profileId, now);
  const attemptId = open?.resetId === resetId ? open.attemptId : randomUUID();
  const sessionKey = ctx.sessionKey.trim();
  const raised = await raiseTakeOnCardPending(
    {
      line: cardLine(details),
      turn: ctx.operatorDeviceTurn ?? {
        sessionKey,
        agentId: ctx.agentId,
        ...(ctx.runId ? { runId: ctx.runId } : {}),
      },
      agentId: ctx.agentId,
      limitReset: details,
    },
    async (answer) => {
      if (answer !== "yes") {
        const why = answer === "expired" ? "did not answer the card in time" : "said no on the card";
        return {
          event: answer === "expired" ? "expired" : "denied",
          text: `The operator ${why}, so no reset was used on ${account}.`,
          limitResetOutcome: answer === "expired" ? "expired" : "declined",
        };
      }
      return noteFor(
        await deps.use({ profileId, resetId, attemptId, by: `card:${sessionKey}`, notUsedSince: now }),
        account,
      );
    },
    deps.card ?? {},
  );
  if (!raised.ok) {
    return err(raised.error === "busy" ? "operator_busy" : "operator_unavailable", raised.message);
  }
  return {
    status: "ok",
    profileId,
    resetId,
    pending: true,
    approvalId: raised.approvalId,
    message: `I asked the operator on a card to use this reset on ${account}; nothing is used until they say yes. Carry on with other work: you will be told in this chat. Do not ask again meanwhile.`,
  };
}
