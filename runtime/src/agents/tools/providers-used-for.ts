import { BILLING_PHRASE_LABELS, isBillingPhrase } from "../../canon/billing-phrase.js";
import type { PlanQuestion } from "../../canon/permission-requests.js";
import { isRoutingKind, ROUTING_KIND_LABELS } from "../../canon/routing-kinds.js";
import type { LoopbackGatewayClient } from "../../gateway/loopback/client.js";

/** Where the operator finishes adding an account and switches a use on: the Accounts page, each account's Used for. */
export const PROVIDERS_PAGE = "/admin/accounts";

/** One row of `providers.usedFor`, as the runtime answers it. */
export type UsedForRow = {
  kind: string;
  place: string;
  routable: boolean;
  phrase: string;
  canBill: boolean;
  proposed?: string;
  held?: true;
  reason?: string;
  /** The models of this provider the operator turned off for the kind, on the kind's page: they serve nothing there. */
  turnedOff?: string[];
  /** The use is on, but the operator's switches leave no model of this provider used automatically for the kind. */
  modelsOff?: true;
  /** The use can't add to a bill, but these models of the account, set to Pay per use, are used automatically for it. */
  billingModels?: string[];
  /** On chat's row, whatever its place: a coding harness uses the account in a way that can add to a bill. */
  harnessBills?: true;
  /** On chat's row: a coding harness may pay with the account, but its or a project's pools can't be read. */
  harnessUnread?: true;
  /** The use is on and in the plan, whose provider charges for use beyond what the plan includes. */
  chargesPastPlan?: true;
  /** Why a use is off: held by the last step, needs_ok (it bills and waits for the operator's yes), plan_covers, placed_off, not_used_in_arc (the account is off in Arc: used for nothing). */
  why?: string;
  /** The operator's yes to this use, when recorded: who, when (ms), from where and how it billed then. */
  allowed?: { by: string; at: number; via: string; phrase: string };
  /** A plan whose models run on this key and are used automatically, while the key's per-use models wait for a yes. */
  planInUse?: { provider: string; label: string };
  /** The key is stored as this plan's and its per-use models have no yes: the page asks about them apart. */
  perUseAsk?: { plan: string };
};

/** The operator's yes as an agent reads it: who said it, on which day, and from where. */
export type AllowedAnswer = { by: string; on: string; via: string };

/** An account's Used for answer, as the Accounts page draws it. */
export type AccountUsedFor = {
  profileId: string;
  /** The last step of adding the account is open: its uses that can bill are held off until the operator confirms them. */
  stepOpen: boolean;
  /** The operator has still to say whether it is on a plan: nothing of it is used by itself until they do. */
  planQuestion?: PlanQuestion;
  rows: Array<Omit<UsedForRow, "allowed"> & { label: string; billing: string; allowed?: AllowedAnswer }>;
};

function allowedAnswer(allowed: UsedForRow["allowed"]): AllowedAnswer | undefined {
  return allowed && Number.isFinite(allowed.at)
    ? { by: allowed.by, on: new Date(allowed.at).toISOString(), via: allowed.via }
    : undefined;
}

/**
 * What an account is used for, kind by kind: the runtime's own rows
 * (`providers.usedFor`, the answer the Accounts page draws), each with the
 * page's words for its kind and for how it bills. Nothing is derived here.
 * `failed` carries the runtime's refusal or error, word for word.
 */
export async function askUsedFor(
  client: Pick<LoopbackGatewayClient, "request">,
  profileId: string,
): Promise<AccountUsedFor | { failed: string }> {
  try {
    const answer = await client.request<{ stepOpen?: boolean; planQuestion?: PlanQuestion; rows?: UsedForRow[] }>(
      "providers.usedFor",
      {
        profileId,
      },
    );
    return {
      profileId,
      stepOpen: answer?.stepOpen === true,
      ...(answer?.planQuestion ? { planQuestion: answer.planQuestion } : {}),
      rows: (answer?.rows ?? []).map(({ allowed, ...row }) => {
        const yes = allowedAnswer(allowed);
        return {
          ...row,
          label: isRoutingKind(row.kind) ? ROUTING_KIND_LABELS[row.kind] : row.kind,
          billing: isBillingPhrase(row.phrase) ? BILLING_PHRASE_LABELS[row.phrase] : row.phrase,
          ...(yes ? { allowed: yes } : {}),
        };
      }),
    };
  } catch (error) {
    return { failed: error instanceof Error ? error.message : String(error) };
  }
}

/** The same, for an answer that reads well without it (a list, a connect): undefined when the runtime could not say. */
export async function readUsedFor(
  client: Pick<LoopbackGatewayClient, "request">,
  profileId: string,
): Promise<AccountUsedFor | undefined> {
  const answer = await askUsedFor(client, profileId);
  return "failed" in answer ? undefined : answer;
}

/** What a row's `modelsOff` means, for an answer that has one. */
export function modelsOffNote(accounts: readonly AccountUsedFor[]): string | undefined {
  return accounts.some((account) => account.rows.some((row) => row.modelsOff === true))
    ? "A row with `modelsOff` is switched on for the account, but the operator's switches on that kind's own page leave none of the provider's models used automatically, so the account is not used for it by itself, except by a Search chats by meaning index already built on one of them."
    : undefined;
}

/** One line on what a just-connected account does now, from its Used for rows. */
export function connectedUsesNote(usedFor: AccountUsedFor | undefined): string {
  if (!usedFor) {
    return `What it is used for could not be read just now: ask providers(action=used_for) before telling the operator. A new account's uses that can bill start off until the operator says yes, on the card providers(action=use_for) raises in this chat or in the last step on its row on the Accounts page (${PROVIDERS_PAGE}).`;
  }
  const named = (rows: AccountUsedFor["rows"]) => rows.map((row) => `${row.label} (${row.billing})`).join(", ");
  const on = usedFor.rows.filter((row) => row.routable && row.modelsOff !== true);
  const modelsOff = usedFor.rows.filter((row) => row.routable && row.modelsOff === true);
  const held = usedFor.rows.filter((row) => !row.routable && row.held === true);
  const off = usedFor.rows.filter((row) => !row.routable && row.held !== true);
  const parts = [on.length > 0 ? `Used automatically now: ${named(on)}.` : "Nothing of it is used automatically yet."];
  if (held.length > 0) {
    parts.push(`Held off until the operator confirms them, because they can bill: ${named(held)}.`);
  }
  if (modelsOff.length > 0) {
    parts.push(`Switched on, but its models for it are not used automatically: ${named(modelsOff)}.`);
  }
  if (off.length > 0) {
    parts.push(`Only when picked: ${named(off)}.`);
  }
  if (held.length > 0 || off.length > 0) {
    parts.push(
      `When the operator wants it used for these, call providers(action=use_for, profileId, kinds): a use that cannot bill is switched on at once, and one that can bill raises a card in this chat with its terms, Allow and Not now. Offer that rather than sending them to the Accounts page (${PROVIDERS_PAGE}), where the same last step is offered on the account's row. Never switch on a use that can bill any other way.`,
    );
  }
  return parts.join(" ");
}

/** What stands while the operator has still to say whether an account that is, or was, off is on a plan. */
export function planAskedOnceOnNote(asks = "is on a plan"): string {
  return `Nothing of it is used by itself until the operator says whether this account ${asks}. Once it is back on, call providers(action=use_for, profileId): it asks them on a card in this chat.`;
}

/** One line on what an account's uses will be once it (or its provider) is back on. */
export function stayedOffUsesNote(usedFor: AccountUsedFor | undefined): string {
  if (!usedFor) {
    return "";
  }
  const named = (rows: AccountUsedFor["rows"]) => rows.map((row) => `${row.label} (${row.billing})`).join(", ");
  const on = usedFor.rows.filter((row) => row.routable && row.modelsOff !== true);
  const held = usedFor.rows.filter((row) => !row.routable && row.held === true);
  const parts: string[] = [];
  if (on.length > 0) {
    parts.push(`Once it is back on, it will be used automatically for: ${named(on)}.`);
  }
  if (held.length > 0) {
    parts.push(`Held off until the operator confirms them, because they can bill: ${named(held)}.`);
  }
  return parts.join(" ");
}
