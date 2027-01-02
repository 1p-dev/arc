/**
 * `providers` action=use_for: finish setting an account up from the chat (Frank, 2026-11-16: "routing tools for the
 * agents should be able to do all of this when asked"). The agent names an account and the kinds the operator wants
 * it used for automatically.
 *
 * - A use that cannot bill (in a plan, included, free) is switched on at once, as the account's Used for switch does,
 *   unless it is Chat and ends the operator's free trial, or models of the account set to Pay per use start with it.
 * - A use that can bill, one held for the operator, or Chat where it ends the free trial, is the operator's yes, once,
 *   on a screen that shows what it will be used for and how it bills: the agent raises the `account-place` card in the chat, which shows the account, the kinds, the billing
 *   phrase, a typical cost from the catalogue, what the account receives and the provider's pages on its terms and
 *   data, with Allow and Not now. Nothing is written before Allow. Allow writes the places exactly as the last step of
 *   adding the account does (or its Used for panel, once that step is closed); Not now changes nothing. The agent is
 *   told the outcome in its chat.
 *
 * The card is not behind "Agents can ask to use models outside routing": that switch is about an agent choosing a
 * model the operator kept out, and this card is the operator choosing, on the terms, as the last step would.
 */

import { BILLING_PHRASE_LABELS, isBillingPhrase, phraseCanBill } from "../../canon/billing-phrase.js";
import type { PlanQuestion } from "../../canon/permission-requests.js";
import {
  formatToolAccountName,
  parseVirtualAccountProfileId,
  providerFromProfileId,
} from "../../canon/provider-account-subject.js";
import { ACCOUNT_USE_KINDS, isRoutingKind, ROUTING_KIND_LABELS, type RoutingKind } from "../../canon/routing-kinds.js";
import { type LoopbackGatewayClient, withLoopbackGateway } from "../../gateway/loopback/client.js";
import { resolveProviderDisplay } from "../providers/provider-display.js";
import { accountUseTerms } from "./account-use-terms.js";
import { askForAccess } from "./permission-request-tool.js";
import type { OperatorDeviceTurn } from "./policy/operator-devices.js";

type Row = {
  kind: string;
  place: string;
  routable: boolean;
  phrase: string;
  canBill: boolean;
  startsPerUseModels?: true;
  proposed?: string;
  held?: boolean;
};
type UsedFor = { stepOpen?: boolean; planQuestion?: PlanQuestion; chatEndsTrial?: true; rows?: Row[] };

function ok(data: Record<string, unknown>) {
  return { status: "ok", ...data };
}
function err(code: string, message: string) {
  return { status: "error", error: code, message };
}

const label = (kind: string) => (isRoutingKind(kind) ? ROUTING_KIND_LABELS[kind] : kind);
const words = (kinds: readonly string[]) => {
  const names = kinds.map(label);
  return names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
};

type ResolvedAccount = {
  profileId: string;
  provider: string;
  accountName?: string;
  email?: string;
  viaLabel?: string;
};

function readStatusDisplay(row: Record<string, unknown> | undefined): {
  accountName?: string;
  email?: string;
  viaLabel?: string;
} {
  if (!row) {
    return {};
  }
  const accountName =
    typeof row.displayName === "string" && row.displayName.trim()
      ? row.displayName.trim()
      : typeof row.accountName === "string" && row.accountName.trim()
        ? row.accountName.trim()
        : undefined;
  const email = typeof row.email === "string" && row.email.trim() ? row.email.trim() : undefined;
  const via =
    row.via && typeof row.via === "object" && !Array.isArray(row.via)
      ? (row.via as Record<string, unknown>)
      : undefined;
  const viaLabel = typeof via?.label === "string" && via.label.trim() ? via.label.trim() : undefined;
  return {
    ...(accountName ? { accountName } : {}),
    ...(email ? { email } : {}),
    ...(viaLabel ? { viaLabel } : {}),
  };
}

/** The one account the call names: `profileId`, or the only stored account of `provider`. */
async function resolveAccount(
  client: LoopbackGatewayClient,
  params: Record<string, unknown>,
): Promise<ResolvedAccount | { error: ReturnType<typeof err> }> {
  const profileId = typeof params.profileId === "string" ? params.profileId.trim() : "";
  const wanted = typeof params.provider === "string" ? params.provider.trim().toLowerCase() : "";
  if (profileId) {
    const provider = providerFromProfileId(profileId) ?? profileId;
    if (parseVirtualAccountProfileId(profileId)) {
      try {
        const status = await client.request<{ providers?: Array<Record<string, unknown>> }>("onboard.status", {});
        const row = (status?.providers ?? []).find((entry) => String(entry.id) === profileId);
        return { profileId, provider, ...readStatusDisplay(row) };
      } catch {
        return { profileId, provider };
      }
    }
    return { profileId, provider };
  }
  if (!wanted) {
    return { error: err("invalid_params", "use_for needs `profileId` (an account from action=list) or `provider`.") };
  }
  const status = await client.request<{ providers?: Array<Record<string, unknown>> }>("onboard.status", {});
  const matched = (status?.providers ?? []).filter(
    (row) => row.source === "profile" && String(row.provider).toLowerCase() === wanted,
  );
  const ids = matched.map((row) => String(row.id));
  const [only] = matched;
  if (ids.length === 1 && only && ids[0]) {
    return { profileId: ids[0], provider: wanted, ...readStatusDisplay(only) };
  }
  return {
    error:
      ids.length === 0
        ? err("not_found", `No stored account of provider "${wanted}". Connect one first, or use action=list.`)
        : err("invalid_params", `${wanted} has several accounts (${ids.join(", ")}): pass the one as profileId.`),
  };
}

/** The account's display label for approval cards: human display name + `via <label>` for `:via:` profiles. */
export function formatUseForAccountName(
  profileId: string,
  provider: string,
  display?: { accountName?: string; email?: string; viaLabel?: string },
): string {
  const shown = resolveProviderDisplay(provider);
  return formatToolAccountName({
    profileId,
    provider,
    providerDisplayName: (shown.accountsByTitle && shown.productTitle) || shown.name,
    accountName: display?.accountName,
    email: display?.email,
    viaLabel: display?.viaLabel,
  });
}

export async function executeUseFor(
  params: Record<string, unknown>,
  ctx: {
    agentId: string;
    sessionKey: string;
    operatorDeviceTurn?: OperatorDeviceTurn;
    /** The caller's exec runs in a sandbox: it raises no card, whose words and answers name the account. */
    sandboxed?: boolean;
  },
) {
  return await withLoopbackGateway(async (client) => {
    const account = await resolveAccount(client, params);
    if ("error" in account) {
      return account.error;
    }
    const { profileId, provider } = account;
    let usedFor: UsedFor | undefined;
    try {
      usedFor = await client.request<UsedFor>("providers.usedFor", { profileId });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return message.includes("unknown provider account")
        ? err("not_found", `No account "${profileId}". Use action=list to see the account ids.`)
        : err("providers_failed", `The runtime could not say what it is used for: ${message}`);
    }
    const rows = usedFor?.rows ?? [];
    const served = rows.map((row) => row.kind);
    const asked = Array.isArray(params.kinds)
      ? params.kinds.filter((kind): kind is string => typeof kind === "string").map((kind) => kind.trim())
      : typeof params.kind === "string" && params.kind.trim()
        ? [params.kind.trim()]
        : // Left out: what the last step of adding it would switch on.
          rows.filter((row) => !row.routable && (row.proposed ?? row.place) === "routable").map((row) => row.kind);
    if (asked.length === 0) {
      return err(
        "invalid_params",
        `Pass kinds: the uses to switch on, from what ${profileId} serves (${served.map((kind) => `${kind} (${label(kind)})`).join(", ") || "nothing"}).`,
      );
    }
    const unknown = asked.filter((kind) => !isRoutingKind(kind) || !served.includes(kind));
    if (unknown.length > 0) {
      return err(
        "invalid_params",
        `${profileId} does not serve ${unknown.join(", ")}. It serves ${served.map((kind) => `${kind} (${label(kind)})`).join(", ") || "nothing"}; kinds are ${ACCOUNT_USE_KINDS.join(", ")}.`,
      );
    }
    const kinds = [...new Set(asked)] as RoutingKind[];
    const toSwitch = rows.filter((row) => kinds.includes(row.kind as RoutingKind) && !row.routable);
    const alreadyOn = kinds.filter((kind) => rows.find((row) => row.kind === kind)?.routable);
    if (toSwitch.length === 0) {
      return ok({
        profileId,
        alreadyOn,
        note: `${profileId} is already used automatically for ${words(alreadyOn)}. Nothing to do. If one of its models still waits for the operator's OK, that model needs a yes of its own: ask with models(action=allow, model, kind, reason).`,
      });
    }
    const endsTrial = usedFor?.chatEndsTrial === true && toSwitch.some((row) => row.kind === "chat");
    if (!endsTrial && !toSwitch.some((row) => row.canBill || row.held || row.startsPerUseModels)) {
      // Nothing here can add to a bill: switched on at once, as the Used for switch does.
      for (const row of toSwitch) {
        await client.request("providers.setAccountPlace", { profileId, kind: row.kind, place: "routable" });
      }
      const after = await client.request<UsedFor>("providers.usedFor", { profileId });
      return ok({
        profileId,
        switchedOn: toSwitch.map((row) => row.kind),
        usedFor: after?.rows ?? [],
        note: `Arc now uses ${profileId} by itself for ${words(toSwitch.map((row) => row.kind))}. None of it can add to a bill. It applies from the next call.`,
      });
    }
    if (ctx.sandboxed === true) {
      return err(
        "sandboxed",
        `${toSwitch.some((row) => row.canBill) ? "This use can bill, so it" : "This use"} needs the operator's yes on a card, which a sandboxed session cannot raise. Nothing was changed: ask the operator to switch it on in the account's Used for panel on Accounts.`,
      );
    }
    const switching = toSwitch.map((row) => row.kind as RoutingKind);
    const asksPlan = usedFor?.planQuestion;
    const isSwitching = (kind: string) => switching.some((use) => use === kind);
    const phrase = (toSwitch.find((row) => row.canBill) ?? (asksPlan || endsTrial ? toSwitch[0] : undefined))?.phrase;
    const terms = accountUseTerms(provider, switching);
    const stayOff = rows
      .filter((row) => !row.routable && !switching.includes(row.kind as RoutingKind))
      .map((row) => row.kind);
    const name = formatUseForAccountName(profileId, provider, account);
    const reason =
      typeof params.reason === "string" && params.reason.trim()
        ? params.reason.trim()
        : `Finishing the setup of ${name}, as you asked.`;
    const asking = await askForAccess({
      requesterId: ctx.agentId,
      change: {
        kind: "account-place",
        routingKind: switching[0],
        routingKinds: switching,
        profileId,
        provider,
        label: name,
        ...(isBillingPhrase(phrase) ? { phrase } : {}),
        ...(terms.costs.length > 0 ? { costs: terms.costs } : {}),
        sends: terms.sends,
        ...(terms.terms ? { terms: terms.terms } : {}),
        ...(terms.dataUse ? { dataUse: terms.dataUse } : {}),
        ...(stayOff.length > 0 ? { stayOff } : {}),
        ...(endsTrial ? { endsTrial: true as const } : {}),
        ...(asksPlan
          ? {
              planQuestion: {
                on: asksPlan.on,
                off: asksPlan.off,
                ...(asksPlan.words ? { words: asksPlan.words } : {}),
                onKinds: asksPlan.onKinds.filter(isSwitching),
                offKinds: asksPlan.offKinds.filter(isSwitching),
                ...(asksPlan.coveredBy
                  ? {
                      coveredBy: Object.fromEntries(
                        Object.entries(asksPlan.coveredBy).filter(([kind]) => isSwitching(kind)),
                      ),
                    }
                  : {}),
              },
            }
          : {}),
      },
      reason,
      sessionKey: ctx.sessionKey,
      operatorDeviceTurn: ctx.operatorDeviceTurn ?? { sessionKey: ctx.sessionKey, agentId: ctx.agentId },
    });
    // As the card decides it: no cost for an account that can't bill, unless it asks about a plan.
    const showsCost =
      terms.costs.length > 0 && (asksPlan !== undefined || !isBillingPhrase(phrase) || phraseCanBill(phrase));
    if (!asking.ok) {
      return err(asking.denial ? "operator_only" : "ask_refused", asking.message);
    }
    return ok({
      profileId,
      kinds: switching,
      asked: true,
      pending: true,
      requestId: asking.requestId,
      question: asking.question,
      ...(asking.alreadyAsked ? { alreadyAsked: true } : {}),
      billing: isBillingPhrase(phrase) ? BILLING_PHRASE_LABELS[phrase] : phrase,
      terms,
      note: `${asking.message} The card in this chat shows the operator what ${name} will be used for, ${showsCost ? "how it bills, a typical cost and its terms" : "how it bills and its terms"}${asksPlan ? `, and asks whether it ${asksPlan.words?.asks ?? "is on a plan"}` : ""}${endsTrial ? ", and says that switching Chat on ends their Player One free trial" : ""}, with Allow and Not now. Nothing changes until they answer, and you are told the answer here. Do not send them to the Accounts page for this.`,
    });
  });
}
