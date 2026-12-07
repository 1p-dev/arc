import { BILLING_PHRASE_LABELS, isBillingPhrase } from "../../canon/billing-phrase.js";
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
  /** Why a use is off: held by the last step, needs_ok (it bills and waits for the operator's yes), plan_covers, placed_off, not_used_in_arc (the account is off in Arc: used for nothing). */
  why?: string;
  /** The operator's yes to this use, when recorded: who, when (ms), from where and how it billed then. */
  allowed?: { by: string; at: number; via: string; phrase: string };
};

/** The operator's yes as an agent reads it: who said it, on which day, and from where. */
export type AllowedAnswer = { by: string; on: string; via: string };

/** An account's Used for answer, as the Accounts page draws it. */
export type AccountUsedFor = {
  profileId: string;
  /** The last step of adding the account is open: its uses that can bill are held off until the operator confirms them. */
  stepOpen: boolean;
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
    const answer = await client.request<{ stepOpen?: boolean; rows?: UsedForRow[] }>("providers.usedFor", {
      profileId,
    });
    return {
      profileId,
      stepOpen: answer?.stepOpen === true,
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

/** One line on what a just-connected account does now, from its Used for rows. */
export function connectedUsesNote(usedFor: AccountUsedFor | undefined): string {
  if (!usedFor) {
    return `What it is used for could not be read just now: ask providers(action=used_for) before telling the operator. A new account's uses that can bill start off until the operator says yes, on the card providers(action=use_for) raises in this chat or in the last step on its row on the Accounts page (${PROVIDERS_PAGE}).`;
  }
  const named = (rows: AccountUsedFor["rows"]) => rows.map((row) => `${row.label} (${row.billing})`).join(", ");
  const on = usedFor.rows.filter((row) => row.routable);
  const held = usedFor.rows.filter((row) => !row.routable && row.held === true);
  const off = usedFor.rows.filter((row) => !row.routable && row.held !== true);
  const parts = [on.length > 0 ? `Used automatically now: ${named(on)}.` : "Nothing of it is used automatically yet."];
  if (held.length > 0) {
    parts.push(`Held off until the operator confirms them, because they can bill: ${named(held)}.`);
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
