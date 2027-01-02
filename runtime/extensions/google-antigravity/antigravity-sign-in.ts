/**
 * Antigravity CLI's extension-owned sign-in and usage hook (`ProviderHarnessSignIn`):
 * what a turn's failure says of the Google sign-in, plan tier extraction, the status corner's tiles,
 * `harness_setup`'s words, and the `providers` tool's single-line summary.
 *
 * Leaf-only: storage, machine lookup, cooldown writes, and ACP turn usage are injected via
 * `ProviderHarnessSignInRuntimeContext`.
 */

import type {
  ProviderHarnessSignIn,
  ProviderHarnessSignInComputer,
  ProviderMachineSignInLineFacts,
} from "player-one/plugin-sdk/provider-sign-in";
import {
  AgyQuotaWatch,
  agyLimitResetMs,
  agyLimitRestsSignIn,
  agyPlanNameOf,
  agyQuotaGroupForModel,
  agyQuotaWindows,
  isAgyLimitFailure,
  isAgyLimitSaidInReply,
  parseAgyUsageJson,
} from "./antigravity-quota.js";
import { antigravityAccountCheck, antigravitySetupOption } from "./antigravity-setup.js";

const ANTIGRAVITY_HARNESS_ID = "antigravity";
const ANTIGRAVITY_DISPLAY_NAME = "Antigravity CLI";

const STATUS_WORDS: Record<string, string> = {
  "signed-in": "signed in",
  "needs-verifying": "needs verifying (Google asks the person to verify the account before Antigravity runs on it)",
  expired: "signed out (the person signs in again on that computer, with the antigravity-setup skill)",
};

/** Which sign-in on the computer: its node, and its own home there when it has one. */
function targetOf(computer: ProviderHarnessSignInComputer): { nodeId: string; home?: string } {
  return { nodeId: computer.nodeId, ...(computer.home ? { home: computer.home } : {}) };
}

/** The computer as a sentence names a sign-in on it: with its home, when the sign-in is in one of its own. */
function whereOf(computer: ProviderHarnessSignInComputer): string {
  return computer.home ? `${computer.name} (~/${computer.home})` : computer.name;
}

export function formatAntigravityAccountLine(facts: ProviderMachineSignInLineFacts): string {
  const onlyFor = facts.onlyHarnessDisplayName?.replace(/ CLI$/u, "") ?? "Antigravity";
  const planText = facts.plan
    ? `${facts.plan}${typeof facts.planAt === "number" ? ` (last read ${new Date(facts.planAt).toISOString()})` : ""}`
    : "not known yet";
  const parts = [
    `Google Antigravity, signed in on ${facts.computerName ?? "its computer"}.`,
    `Plan: ${planText}.`,
    `Status: ${(facts.status && STATUS_WORDS[facts.status]) ?? facts.status ?? "not known"}.`,
    `Used for ${onlyFor} only.`,
  ];
  if (facts.email) {
    parts.push(`Email: ${facts.email}${facts.emailUnchecked ? " (as told, not checked)" : ""}.`);
  }
  if (typeof facts.restingUntil === "number") {
    parts.push(`At its Google limit until ${new Date(facts.restingUntil).toISOString()}.`);
  }
  return parts.join(" ");
}

export function buildAntigravityHarnessSignIn(params?: { logInfo?: (line: string) => void }): ProviderHarnessSignIn {
  const logInfo = params?.logInfo;
  return {
    harness: ANTIGRAVITY_HARNESS_ID,
    accountWords: "Google Antigravity account",
    expiredRefusalPrefix: "the Google sign-in of",
    // Its accounts carry the switch. The default and note live in the catalogue (models/google-antigravity.jsonc), so a
    // publish changes them with no release; this is only the fail-safe for a catalogue without them: off, no note.
    agentUseSwitch: { default: "off" },
    capabilities: {
      steer: { mode: "session-prompt", cutsToolCalls: false },
    },
    accountFor: (target, ctx) => ctx.readAccount(target),
    restingRefusal: ({ computer, now, refused, redactLocations }, ctx) => {
      const { resting } = ctx.accountState(computer, now);
      if (!resting) {
        return undefined;
      }
      const where = redactLocations ? "" : ` on ${whereOf(computer)}`;
      return `${ANTIGRAVITY_DISPLAY_NAME}${where} is at its Google limit until ${new Date(resting.until).toISOString()}, as Accounts & Pools shows, so ${refused === "start" ? "its session was not started" : "this turn was not sent"}. It can run again after that time.`;
    },
    watch: ({ sessionKey, computer, now, write }, ctx) => {
      const writeAccount = write ?? ctx.writeAccount;
      const quota = new AgyQuotaWatch(
        { sessionKey },
        {
          now,
          logInfo,
          onSignIn: async (change) => {
            await writeAccount({ ...targetOf(computer), computerName: computer.name, now: now(), change });
          },
        },
      );
      return {
        openFailed: (error) => quota.noteSignInFailure(error),
        turnFailed: (error) => {
          quota.noteSignInFailure(error);
          quota.afterFailure(agyLimitRestsSignIn(error), agyLimitResetMs(error), isAgyLimitSaidInReply(error));
        },
        limitOf: (error) => {
          if (!isAgyLimitFailure(error)) {
            return undefined;
          }
          const resetInMs = agyLimitResetMs(error);
          return resetInMs === undefined ? {} : { resetsAt: now() + resetInMs };
        },
        turnSucceeded: () => quota.afterSuccess(),
        details: (at) => {
          const { resting } = ctx.accountState(computer, at);
          return resting ? { restingUntil: new Date(resting.until).toISOString(), restingReason: resting.reason } : {};
        },
      };
    },
    sessionOpened: ({ computer, answer, now, write }, ctx) => {
      // The plan agy names for its sign-in goes on the account, for its tile and its Accounts row. Best effort: the
      // writer never throws, and writes nothing when the plan is unchanged.
      const name = agyPlanNameOf(answer);
      if (name) {
        void (write ?? ctx.writeAccount)({
          ...targetOf(computer),
          computerName: computer.name,
          now,
          change: { kind: "plan", name },
        }).catch(() => undefined);
      }
    },
    turnUsage: (usage, ctx) => ctx.turnUsageFromPromptResult(usage),
    usageEntries: (ctx) => {
      const computers = ctx.listHarnessComputers();
      if (computers.length === 0) {
        return [];
      }
      const now = Date.now();
      return computers.map((signIn) => {
        const state = ctx.accountState(signIn.computer, now);
        const quota = ctx.readMachineQuota?.(signIn.computer, now);
        const windows =
          quota?.status === "ok" && quota.groups.length > 0 ? agyQuotaWindows(quota.groups, now) : undefined;
        return ctx.buildUsageEntry({
          harness: signIn.harness,
          computer: signIn.computer,
          agentIds: signIn.agentIds,
          displayName: `Google · ${whereOf(signIn.computer)}`,
          ...state,
          ...(windows ? { windows } : {}),
          ...(quota?.observedAt !== undefined ? { observedAt: quota.observedAt } : {}),
          ...(quota?.readAt !== undefined ? { lastSuccessAt: quota.readAt } : {}),
          ...(quota?.stale ? { stale: true } : {}),
          ...(quota?.nextRefreshAt !== undefined ? { nextRefreshAt: quota.nextRefreshAt } : {}),
          ...(quota?.status ? { quotaStatus: quota.status } : {}),
          ...(quota?.reason ? { quotaReason: quota.reason } : {}),
        });
      });
    },
    parseUsageOutput: parseAgyUsageJson,
    quotaGroupForModel: agyQuotaGroupForModel,
    setupOption: antigravitySetupOption,
    checkAccount: ({ harness, row, read }) => antigravityAccountCheck(harness, row, read),
    formatAccountLine: formatAntigravityAccountLine,
  };
}
