/**
 * Whether a new chat with an agent on a computer's own sign-in would be refused over that sign-in, asked before one is
 * started (`routing.eligibleHarnesses` with the agent named). The facts and the refusal are the start's own
 * (`readOwnSignInAccountFacts`, `ownSignInAccountRefusal`), read the way `harness-endpoint.ts` reads them.
 *
 * It starts nothing, writes nothing and contacts no computer. The one thing a start does that this can't is the
 * identity probe after a restore or a new sign-in, so there it says that it can't tell. It never looks at whether the computer is
 * online: where a start refuses for that, the answer it is given already does.
 *
 * The sentences name the computer, so only the operator's connection is given them
 * (`server-methods/routing.ts`); the addresses in an identity refusal, and the name of one sign-in among several, need
 * `forOperator` on top.
 */

import type { EligibleHarnessesResult } from "../../agents/agent-harness/session-target-decision.js";
import { type AgentHarnessRow, getAgentHarness } from "../../agents/agent-harness/store.js";
import { harnessStartModelRef } from "../../agents/harness-chat-model/own-chat-models.js";
import { harnessDefinitionOf, harnessRunsOnOwnSignIn } from "../../canon/harnesses/index.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { type OwnSignInAccountFacts, ownSignInAccountRefusal } from "./own-sign-in-account.js";

const log = createSubsystemLogger("acp/own-sign-in-check");

/**
 * The `code` of the agent's own harness in the answer. The Coders page and the Run on menus read them
 * (`ui/src/components/chat/model-picker/useEligibleHarnesses.ts` keeps a copy).
 */
export const OWN_SIGN_IN_CODE = {
  /** On a harness that can run: the start's check of the sign-in passed. Without it, the answer can't tell. */
  checked: "own_sign_in_checked",
  /**
   * Expired, turned off, taken out of the harness's list (or that can't be told), or another account signed in: a pool
   * passes over it.
   */
  refused: "own_sign_in_refused",
  /** At its limit: a pool waits for it. */
  resting: "own_sign_in_resting",
  /** Held for the quota of the agent's own model; another model may have some left. */
  held: "own_sign_in_quota_held",
} as const;

/**
 * A start's decision can judge the agent's own sign-in before the checks here, as its pool or its harness's own list has
 * it, and then refuses it with a code of its own. For each such code, what this check may say instead. A hold stands in
 * only for a wait: where the computer is offline, say, no other model would start either. Every other refusal stays as
 * it is.
 */
const REFUSED_AS_LISTED: Readonly<Record<string, readonly string[]>> = {
  pool_sign_in_resting: [OWN_SIGN_IN_CODE.resting, OWN_SIGN_IN_CODE.held],
  pool_sign_in_parked: [OWN_SIGN_IN_CODE.refused],
  pool_sign_in_not_signed_in: [OWN_SIGN_IN_CODE.refused],
  pool_sign_in_none_usable: [OWN_SIGN_IN_CODE.refused],
  own_sign_in_taken_out: [OWN_SIGN_IN_CODE.refused],
  harness_settings_unreadable: [OWN_SIGN_IN_CODE.refused],
};

type OwnSignInVerdict =
  | { kind: "checked" }
  | { kind: "refused"; code: string; reason: string }
  /** Nothing says a start would be refused, and nothing says the sign-in works. */
  | { kind: "unknown"; note: string };

export type OwnSignInCheckDeps = {
  getHarness?: (agentId: string) => AgentHarnessRow | undefined;
  readFacts?: typeof import("./harness-endpoint.runtime.js").readOwnSignInAccountFacts;
};

/** The start's sentence without its "was not started", since nothing is being started here. */
function reasonOf(refusal: string, harness: string): string {
  const lead = `${harness} was not started: `;
  const reason = refusal.startsWith(lead) ? refusal.slice(lead.length) : refusal;
  return reason.charAt(0).toUpperCase() + reason.slice(1);
}

function verdictOf(params: {
  harness: string;
  facts: OwnSignInAccountFacts;
  now: number;
  forOperator: boolean;
}): OwnSignInVerdict {
  const { harness, facts, now, forOperator } = params;
  const where = facts.computerName;
  // Set when a probe is due: what it finds can clear a drift as well as show one, so neither is settled yet.
  const probeDue = facts.account?.identityRecheckFailed === true;
  const account =
    facts.account && probeDue
      ? { ...facts.account, identityDrift: undefined, identityRecheckFailed: undefined }
      : facts.account;
  const refusalOf = (judged: OwnSignInAccountFacts) =>
    ownSignInAccountRefusal({ harness, facts: judged, now, ...(forOperator ? { forOperator: true } : {}) });

  const refusal = refusalOf({ ...facts, account });
  if (refusal) {
    const withoutHold = refusalOf({ ...facts, account, quotaHold: undefined });
    const withoutRest = account ? refusalOf({ ...facts, account: { ...account, restingUntil: undefined } }) : refusal;
    const code =
      withoutHold === undefined
        ? OWN_SIGN_IN_CODE.held
        : withoutRest === refusal
          ? OWN_SIGN_IN_CODE.refused
          : OWN_SIGN_IN_CODE.resting;
    return { kind: "refused", code, reason: reasonOf(refusal, harness) };
  }
  if (probeDue) {
    return {
      kind: "unknown",
      note: `Arc can't tell whether the sign-in on ${where} still works: it was restored from a backup or signed in again, and the next start checks it.`,
    };
  }
  if (!account) {
    return {
      kind: "unknown",
      note: `Arc can't tell whether the sign-in on ${where} works: it has no record of one there yet. A new chat tries it.`,
    };
  }
  if (account.status === "needs-verifying") {
    return {
      kind: "unknown",
      note: `Arc can't tell whether the sign-in on ${where} works: it needs verifying. A new chat tries it, and Accounts & Pools shows the sign-in.`,
    };
  }
  return { kind: "checked" };
}

/**
 * `answer` with the row of the agent's own harness judged by its sign-in too. Only a row that could run, or that is
 * refused over that sign-in already, is judged. A refused row stays refused. Every other row, and the answer for any
 * other agent, stays as it is.
 */
export async function withOwnSignInCheck(
  answer: EligibleHarnessesResult,
  params: {
    agentId: string;
    now?: number;
    /** The caller may see the addresses of the accounts. */
    forOperator: boolean;
  },
  deps: OwnSignInCheckDeps = {},
): Promise<EligibleHarnessesResult> {
  const row = (deps.getHarness ?? getAgentHarness)(params.agentId);
  if (!row?.machine || !harnessRunsOnOwnSignIn(row.harness)) {
    return answer;
  }
  const own = answer.harnesses.find((option) => option.harness === row.harness);
  const insteadOf = own?.code ? REFUSED_AS_LISTED[own.code] : undefined;
  if (!own || (!own.eligible && !insteadOf)) {
    return answer;
  }
  const harness = harnessDefinitionOf(row.harness)?.displayName ?? row.harness;
  // A start is held for the quota of the model it runs: the one picked, else the agent's own (`open-chat.ts`).
  const model = answer.model ?? row.model ?? undefined;
  const now = params.now ?? Date.now();
  let verdict: OwnSignInVerdict;
  try {
    const readFacts = deps.readFacts ?? (await import("./harness-endpoint.runtime.js")).readOwnSignInAccountFacts;
    const facts = await readFacts({
      harness: row.harness,
      machine: row.machine,
      ...(row.signInHome ? { home: row.signInHome } : {}),
      now,
      ...(model ? { pinnedModel: harnessStartModelRef(row.harness, model) } : {}),
      // Never probe the computer for a question.
      recheckIdentity: async () => "unreachable",
    });
    if (!facts) {
      return answer;
    }
    verdict = verdictOf({ harness, facts, now, forOperator: params.forOperator });
  } catch (error) {
    log.warn(
      `evt=own-sign-in-check-unread agent=${params.agentId} error=${error instanceof Error ? error.name : "Error"}`,
    );
    verdict = {
      kind: "unknown",
      note: `Arc can't tell whether the sign-in on ${row.machine} works: its account couldn't be read. Try again in a moment.`,
    };
  }
  // With a model named, a hold is only a warning: the chat may start on the agent's own model instead, whose quota is
  // another one, and a harness that could run is never shown as one that can't.
  const heldForNamedModel = verdict.kind === "refused" && verdict.code === OWN_SIGN_IN_CODE.held && answer.entry;
  return {
    ...answer,
    harnesses: answer.harnesses.map((option) => {
      if (option.harness !== row.harness) {
        return option;
      }
      if (!option.eligible) {
        return verdict.kind === "refused" && insteadOf?.includes(verdict.code)
          ? { ...option, code: verdict.code, reason: verdict.reason }
          : option;
      }
      if (verdict.kind === "checked") {
        return { ...option, code: OWN_SIGN_IN_CODE.checked };
      }
      if (verdict.kind === "refused" && !heldForNamedModel) {
        return { harness: option.harness, eligible: false, code: verdict.code, reason: verdict.reason };
      }
      const note = verdict.kind === "refused" ? verdict.reason : verdict.note;
      return { ...option, warning: [option.warning, note].filter(Boolean).join(" ") };
    }),
  };
}
