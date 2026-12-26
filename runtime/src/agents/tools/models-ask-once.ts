/**
 * `models(action=ask_pin, kind=<kind>)`: ask the operator, on a card, to let an
 * agent name a model used only when picked for ONE call of that kind (an
 * image, a decision, a PDF or image description, a spoken line). The one-call
 * gate (agents/one-call-model.ts) refuses such a call with the way here; the
 * operator's yes covers one call within `MODEL_PIN_GRANT_MINUTES`, which that
 * call spends. The card reuses the model pin's, saying "once for <kind>", and
 * names the kind's page, where adding the model makes it easy next time.
 */

import { MODEL_PIN_GRANT_MINUTES } from "../../canon/permission-requests.js";
import { loadConfig } from "../../config/config.js";
import { withLoopbackGateway } from "../../gateway/loopback/client.js";
import type { PurposeListRow } from "../../gateway/server-methods/model-purpose-lists.js";
import type { ModelPurposesPayload } from "../../gateway/server-methods/model-purposes.js";
import { resolveAgentModelChoice } from "../agent-model-choice.js";
import { knownCanBill } from "../availability/known-can-bill.js";
import { accountKindServed } from "../model-billing.js";
import { oneCallGrantHolders, oneCallGrantKey } from "../one-call-grant.js";
import {
  oneCallBillingRefusal,
  oneCallDispatchName,
  oneCallNextTime,
  oneCallRowsAreProviders,
  oneCallUncheckedRefusal,
} from "../one-call-model.js";
import {
  type KindRowState,
  LISTED_KIND_PAGES,
  type ListedKind,
  type NamedRow,
  namedRowOf,
  turnedOffRefusal,
} from "../routing/kind-resolver.js";
import { kindAccountFacts } from "../routing/kind-sources.js";
import { hasModelPinGrant, isRoutingStoreReadable } from "../routing/store.js";
import { kindListsOf, purposesCaller } from "./models-kinds.js";
import { askForAccess } from "./permission-request-tool.js";
import type { OperatorDeviceTurn } from "./policy/operator-devices.js";
import {
  instructionNotCountedNote,
  outsideRoutingSwitchOffRefusal,
  outsideRoutingWarning,
} from "./routing-row-words.js";

type Answer = Record<string, unknown>;
const ok = (data: Answer): Answer => ({ status: "ok", ...data });
const err = (code: string, message: string): Answer => ({ status: "error", error: code, message });

/** A list row as the kind's order states it, so the one lookup (`namedRowOf`) reads the page's lists too. */
function stateOf(row: PurposeListRow): KindRowState {
  return {
    row: { key: row.key, provider: row.provider },
    placed: row.placed,
    decidedBy: row.decidedBy,
    ...(row.needsOk ? { needsOk: true as const } : {}),
    ...(row.needsOkAccount ? { needsOkAccount: row.needsOkAccount } : {}),
    ...(row.accountBills ? { accountBills: true as const } : {}),
    ...(row.billingAccount ? { billingAccount: row.billingAccount } : {}),
  };
}

export async function executeAskOnce(params: {
  kind: ListedKind;
  requested: string;
  reason: string;
  instruction?: string;
  sessionKey: string;
  agentId: string;
  operatorDeviceTurn: OperatorDeviceTurn | undefined;
}): Promise<Answer> {
  const { kind } = params;
  // The same checks and the same name as the gate (one-call-model.ts), so the row asked about is the one it refused.
  const account = kindAccountFacts({ kind });
  if (!isRoutingStoreReadable() || !account.storeReadable()) {
    return err("unchecked", oneCallUncheckedRefusal(kind, params.requested));
  }
  const named = oneCallDispatchName(kind, params.requested, loadConfig());
  const lists = await withLoopbackGateway(async (client) =>
    kindListsOf(
      await client.request<ModelPurposesPayload>("models.purposes", {
        ...purposesCaller(params.sessionKey, params.operatorDeviceTurn?.runId ?? undefined),
      }),
      kind,
    ),
  );
  const rows = lists ? [...lists.routable, ...lists.notRoutable, ...lists.off] : [];
  const found: NamedRow = lists
    ? namedRowOf(
        {
          routable: lists.routable.map(stateOf),
          notRoutable: lists.notRoutable.map(stateOf),
          off: lists.off.map(stateOf),
        },
        named,
        { account, rowsAreProviders: oneCallRowsAreProviders(kind) },
      )
    : { state: "unknown" };
  if (!("row" in found)) {
    return found.state === "routable"
      ? ok({
          asked: false,
          model: params.requested,
          note: `${params.requested} is used automatically here, so naming it for one call needs no approval: make the call.`,
        })
      : err("unknown_model", `${params.requested} is not a row of the ${LISTED_KIND_PAGES[kind]} list.`);
  }
  // A listed row, or the name the gate judged by its provider's account (no row lists it: a model dispatch takes on
  // that provider, or a connection discovered live).
  const listed = rows.find((candidate) => candidate.key === found.row.row.key);
  const key = found.row.row.key;
  const row = listed ?? {
    key,
    provider: found.row.row.provider,
    ...(key.includes("/") ? { id: key.slice(key.indexOf("/") + 1) } : {}),
    name: key,
  };
  if (found.state === "off") {
    return err("turned_off", turnedOffRefusal(kind, row.key));
  }
  // Kept out by an account that can bill and is not allowed for the kind: the way is the account's yes, never a
  // one-call card (the coordinator's ruling under Frank's, 2026-11-16).
  if (found.state === "bills") {
    return err("needs_ok", oneCallBillingRefusal(kind, found.row));
  }
  const choice = await resolveAgentModelChoice({
    provider: row.provider,
    ...(row.id ? { model: row.id } : {}),
    names: [row.name],
    routable: false,
    caller: { runId: params.operatorDeviceTurn?.runId ?? undefined, sessionKey: params.sessionKey },
    ...(params.instruction ? { instruction: params.instruction } : {}),
    honourExplicitPickWhenSwitchOff: true,
  });
  const nextTime = oneCallNextTime(kind, row.key);
  const canBill = knownCanBill(kind, { provider: row.provider, model: row.id ?? "" });
  if (choice.outcome === "refused") {
    return err(
      "outside_routing_off",
      `${outsideRoutingSwitchOffRefusal(row.key, { canBill, page: LISTED_KIND_PAGES[kind] })} ${nextTime}`,
    );
  }
  const warning = outsideRoutingWarning({
    subject: row.key,
    agentsMayAsk: choice.agentsMayAsk,
    ...(choice.toldBy ? { toldBy: choice.toldBy } : {}),
    canBill,
  });
  if (
    oneCallGrantHolders(params.sessionKey, params.agentId).some((holder) =>
      hasModelPinGrant(oneCallGrantKey(kind, row.key, holder)),
    )
  ) {
    return ok({
      asked: false,
      model: row.key,
      warning,
      note: `The operator's yes to one call on ${row.key} is waiting: make the call now. ${nextTime}`,
    });
  }
  if (choice.outcome === "told") {
    return ok({
      asked: false,
      model: row.key,
      warning,
      note: `No card is needed: ${choice.toldBy ?? "the operator's recorded words"} names ${row.key}. Make the call in this turn. ${nextTime}`,
    });
  }
  const accountKind = accountKindServed(row.provider);
  const asked = await askForAccess({
    requesterId: params.agentId,
    change: {
      kind: "model-pin",
      provider: row.provider,
      model: row.id ?? row.provider,
      label: row.name,
      ...(accountKind ? { accountKind } : {}),
      routingKind: kind,
      rowKey: row.key,
      page: LISTED_KIND_PAGES[kind],
      ...(canBill === false ? { cannotBill: true as const } : {}),
    },
    reason: params.reason,
    sessionKey: params.sessionKey,
    operatorDeviceTurn: params.operatorDeviceTurn ?? { sessionKey: params.sessionKey, agentId: params.agentId },
  });
  if (!asked.ok) {
    return { ...err("ask_pin_refused", asked.message), warning };
  }
  const notCounted = instructionNotCountedNote(params.instruction ? choice.notTold : undefined);
  return ok({
    asked: true,
    pending: true,
    model: row.key,
    kind,
    requestId: asked.requestId,
    question: asked.question,
    ...(asked.alreadyAsked ? { alreadyAsked: true } : {}),
    warning,
    note: [
      asked.message,
      `A yes covers one call on ${row.key} within ${MODEL_PIN_GRANT_MINUTES} minutes.`,
      notCounted,
      nextTime,
    ]
      .filter(Boolean)
      .join(" "),
  });
}
