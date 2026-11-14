import { resolvePlayerOneCodingAgentDir } from "../../agents/agent-paths.js";
import {
  clearAccountPlace,
  confirmAccountPlaces,
  placeAccountForKind,
} from "../../agents/auth-profiles/account-place.js";
import { accountUsedFor, type AccountUsedForRow } from "../../agents/auth-profiles/routability.js";
import { ensureAuthProfileStore } from "../../agents/auth-profiles/store.js";
import { emitCatalogChanged } from "../../agents/providers/events.js";
import type { AccountPlace, RoutableKind } from "../../canon/account-routability.js";
import { providerFromProfileId } from "../../canon/provider-account-subject.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  ErrorCodes,
  errorShape,
  formatValidationErrors,
  validateProvidersConfirmPlacesParams,
  validateProvidersRedeemPlaceGrantParams,
  validateProvidersSetAccountPlaceParams,
  validateProvidersUsedForParams,
} from "../protocol/index.js";
import { redeemRoutableGrant } from "../routable-keys-notice.js";
import { isOperatorCaller } from "./agent-config-writer.js";
import { currentProviderOrders, forgetProviderOrders, providerPosition } from "./kind-positions.js";
import { embeddingPlaceGate, startRebuildAfterPlace } from "./providers-embedding-gate.js";
import type { GatewayRequestHandlers } from "./types.js";

/**
 * An account's place for each kind: set it, read what an account is used for,
 * confirm the last step of adding it, and the grant an agent redeems
 * (routing experience, section 05; routable model lists plan, phase 1).
 *
 * WHO MAY MOVE ONE UP. Moving an account DOWN is open to an agent (the
 * `providers` tool's set_place). Moving one UP (a place of "routable", or null,
 * which takes it back to the default, and the default is routable) makes a
 * per-token key a failover, or an automatic use, whenever it can: the
 * operator's call, from Settings -> Providers, for ONE kind at a time. An
 * agent makes a key routable for chat only through `providers.redeemPlaceGrant`,
 * with the one-time grant the notice's chat holds; no grant covers any other kind.
 */

const placeLog = createSubsystemLogger("gateway/providers");

const OPERATOR_ONLY_UP =
  "making an account routable is the operator's: they do it in Settings -> Providers, or hand an agent the notice's grant";

const OPERATOR_ONLY_CONFIRM =
  "confirming what an account is used for is the operator's: they do it in the last step of adding it, on the Providers page";

function store() {
  return ensureAuthProfileStore(resolvePlayerOneCodingAgentDir(), { allowKeychainPrompt: false });
}

/**
 * The Used for rows with where the account's provider comes in each kind's
 * order, for a use that is on ("First choice"): the kind resolver's order, as
 * every kind's page reads it.
 */
async function withPositions(
  profileId: string,
  rows: AccountUsedForRow[],
): Promise<Array<AccountUsedForRow & { position?: number }>> {
  const provider = store().profiles?.[profileId]?.provider ?? providerFromProfileId(profileId); // secret-scan-ok -- typed runtime value, not a literal secret
  if (!provider || !rows.some((row) => row.routable)) {
    return rows;
  }
  const orders = await currentProviderOrders();
  return rows.map((row) => {
    const position = row.routable ? providerPosition(orders, row.kind, provider) : undefined;
    return position ? { ...row, position } : row;
  });
}

async function usedForRows(profileId: string): Promise<Array<AccountUsedForRow & { position?: number }>> {
  return await withPositions(profileId, accountUsedFor({ store: store(), profileId }) ?? []);
}

export const providerPlacesHandlers: GatewayRequestHandlers = {
  "providers.setAccountPlace": async ({ params, respond, client }) => {
    if (!validateProvidersSetAccountPlaceParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid providers.setAccountPlace params: ${formatValidationErrors(
            validateProvidersSetAccountPlaceParams.errors,
          )}`,
        ),
      );
      return;
    }
    const { profileId, place } = params as { profileId: string; place: AccountPlace | null };
    const kind: RoutableKind = params.kind ?? "chat";
    if (place !== "not_routable" && !isOperatorCaller(client)) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, OPERATOR_ONLY_UP));
      return;
    }
    // Memory search is bound: switching it off where an index stands asks first, and rebuilds that index once confirmed.
    const asked: Partial<Record<RoutableKind, AccountPlace | null>> = {};
    asked[kind] = place;
    try {
      const gate = embeddingPlaceGate({
        profileId,
        places: asked,
        operator: isOperatorCaller(client),
        confirmRebuild: params.confirmRebuild,
        confirmedIndexes: params.confirmedIndexes,
      });
      if (!gate.proceed) {
        respond(false, undefined, gate.error);
        return;
      }
      const agentDir = resolvePlayerOneCodingAgentDir();
      let clearedAllowed: string[] = [];
      if (place === null) {
        await clearAccountPlace({ profileId, kind, agentDir });
      } else {
        const written = await placeAccountForKind({ profileId, kind, place, agentDir });
        if (!written.found) {
          respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `unknown provider account: ${profileId}`));
          return;
        }
        clearedAllowed = written.clearedAllowed;
      }
      forgetProviderOrders();
      await startRebuildAfterPlace(gate.rebuild);
      emitCatalogChanged("providers.setAccountPlace");
      placeLog.info(
        `evt=account_place provider=${providerFromProfileId(profileId) ?? "unknown"} kind=${kind} place=${place ?? "default"} cleared_allowed=${clearedAllowed.length}`,
      );
      respond(true, { ok: true, profileId, kind, place, clearedAllowed }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },

  // What an account is used for, kind by kind, with how each use bills.
  "providers.usedFor": async ({ params, respond }) => {
    if (!validateProvidersUsedForParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid providers.usedFor params: ${formatValidationErrors(validateProvidersUsedForParams.errors)}`,
        ),
      );
      return;
    }
    const { profileId } = params;
    try {
      const rows = accountUsedFor({ store: store(), profileId });
      if (!rows) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `unknown provider account: ${profileId}`));
        return;
      }
      const stepOpen = store().accountKindPlaces?.[profileId]?.stepOpenAt !== undefined;
      respond(true, { ok: true, profileId, stepOpen, rows: await withPositions(profileId, rows) }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },

  // The last step of adding an account: the person's switches are stored and the
  // step closes. It is the operator's alone: switching a use on (one that can
  // bill, or one the operator moved down) is their yes, and an account an agent
  // connected stays held, with the step offered again, until they confirm it.
  "providers.confirmPlaces": async ({ params, respond, client }) => {
    if (!isOperatorCaller(client)) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, OPERATOR_ONLY_CONFIRM));
      return;
    }
    if (!validateProvidersConfirmPlacesParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid providers.confirmPlaces params: ${formatValidationErrors(validateProvidersConfirmPlacesParams.errors)}`,
        ),
      );
      return;
    }
    const { profileId } = params;
    try {
      const current = accountUsedFor({ store: store(), profileId });
      if (!current) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `unknown provider account: ${profileId}`));
        return;
      }
      const places: Partial<Record<RoutableKind, AccountPlace>> = {};
      for (const entry of params.places) {
        places[entry.kind] = entry.place;
      }
      const gate = embeddingPlaceGate({
        profileId,
        places,
        operator: true,
        confirmRebuild: params.confirmRebuild,
        confirmedIndexes: params.confirmedIndexes,
      });
      if (!gate.proceed) {
        respond(false, undefined, gate.error);
        return;
      }
      const result = await confirmAccountPlaces({ profileId, places, agentDir: resolvePlayerOneCodingAgentDir() });
      if (!result.found) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `unknown provider account: ${profileId}`));
        return;
      }
      forgetProviderOrders();
      await startRebuildAfterPlace(gate.rebuild);
      emitCatalogChanged("providers.confirmPlaces");
      placeLog.info(
        `evt=account_places_confirmed provider=${providerFromProfileId(profileId) ?? "unknown"} closed=${result.closed} on=${
          Object.values(result.places).filter((place) => place === "routable").length
        }`,
      );
      respond(true, { ok: true, profileId, closed: result.closed, rows: await usedForRows(profileId) }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },

  // An agent may not move an API key into the routable list on its own: it
  // billed per token whenever a subscription is at its limit. The chat the
  // routable-keys notice's button opens holds a one-time grant for exactly the
  // accounts the notice named; this redeems it and places the account, for chat.
  "providers.redeemPlaceGrant": async ({ params, respond }) => {
    if (!validateProvidersRedeemPlaceGrantParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid providers.redeemPlaceGrant params: ${formatValidationErrors(
            validateProvidersRedeemPlaceGrantParams.errors,
          )}`,
        ),
      );
      return;
    }
    const { profileId, grant } = params as { profileId: string; grant: string };
    try {
      // Check first, use it up only once the account is placed: an unknown account
      // must not burn the grant.
      if (!(await redeemRoutableGrant({ token: grant, profileId, dryRun: true }))) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            "that grant does not cover this account: the operator makes a key routable with the notice's button or on the Providers page",
          ),
        );
        return;
      }
      const written = await placeAccountForKind({
        profileId,
        kind: "chat",
        place: "routable",
        agentDir: resolvePlayerOneCodingAgentDir(),
      });
      if (!written.found) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `unknown provider account: ${profileId}`));
        return;
      }
      await redeemRoutableGrant({ token: grant, profileId });
      forgetProviderOrders();
      emitCatalogChanged("providers.redeemPlaceGrant");
      placeLog.info(
        `evt=account_place provider=${providerFromProfileId(profileId) ?? "unknown"} kind=chat place=routable via=grant`,
      );
      respond(true, { ok: true, profileId, place: "routable" }, undefined);
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(err)));
    }
  },
};
