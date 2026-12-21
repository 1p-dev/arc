/**
 * Auto for one chat, from the live stores: the connected providers, the
 * routing table and the ignored models give the choices and the text, and the
 * decision service answers (choose.ts). The run path calls this before a
 * chat's turn when the chat started on Auto or its route is an Auto pick
 * (commands/agent.ts); the models tool's recommend action reads the same
 * inputs (recommend.ts).
 */

import { splitTrailingThinkingLevel } from "../../canon/chain-entry.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { judge } from "../../judge/service.js";
import { accountKindServed } from "../model-billing.js";
import { modelKey } from "../model-key.js";
import { splitTrailingAuthProfile } from "../model-ref-profile.js";
import { autoProvidersInRoutingOrder, type ResolvedRoute } from "../routing/router.js";
import type { ResolvedPoolRef } from "../routing/session-pool-rule.js";
import { readOperatorIgnoredModelKeys, readRoutingTable, readUnavailableModelKeys } from "../routing/store.js";
import { accountsText, modelNamer, routingText } from "./blocks.js";
import { type AutoModelChoice, autoModelChoices, autoModelRowsForProvider } from "./candidates.js";
import { type AutoChooseParams, type AutoModelOutcome, type AutoWorkChoice, chooseAutoModel } from "./choose.js";
import { autoWorkRoutes } from "./work-routes.js";

/** What Auto shows the decision model: the eligible models once each, the accounts and routing as text, and the operator's note. */
export interface AutoModelInputs {
  choices: AutoModelChoice[];
  accounts: string;
  routing: string;
  note?: string;
}

export function autoModelInputs(params: {
  cfg: PlayerOneConfig;
  /** The routing rule the chat matched, when one did. */
  matchedRuleId?: string;
  /** An Auto pick's listed models (`provider/model` keys): the choice is narrowed to them. */
  narrowTo?: readonly string[];
  /** Active pool scope: Auto never switches pools or picks models outside this pool. */
  resolvedPool?: ResolvedPoolRef;
  poolId?: string;
  agentId?: string;
  projectId?: string;
}): AutoModelInputs {
  const table = readRoutingTable();
  const ignored = readOperatorIgnoredModelKeys();
  const unavailable = readUnavailableModelKeys();
  const poolScope =
    params.resolvedPool || params.poolId || params.agentId || params.projectId
      ? {
          ...(params.resolvedPool ? { resolvedPool: params.resolvedPool } : {}),
          ...(params.poolId ? { poolId: params.poolId } : {}),
          ...(params.agentId ? { agentId: params.agentId } : {}),
          ...(params.projectId ? { projectId: params.projectId } : {}),
        }
      : undefined;
  const auto = autoProvidersInRoutingOrder(params.cfg, poolScope);
  const only = params.narrowTo && params.narrowTo.length > 0 ? new Set(params.narrowTo) : undefined;
  const choices = autoModelChoices({
    providers: auto.providers,
    routable: auto.routable,
    readyProfiles: auto.readyProfiles,
    ignored,
    unavailable,
    ...(only ? { only } : {}),
    kindOf: accountKindServed,
    rowsOf: (provider) => autoModelRowsForProvider(provider, ...(only ? [{ only }] : [])),
  });
  const note = table.autoNote?.trim();
  return {
    choices,
    accounts: accountsText(choices),
    routing: routingText({
      table,
      ignored,
      nameOf: modelNamer(choices),
      ...(params.matchedRuleId ? { matchedRuleId: params.matchedRuleId } : {}),
      ...(auto.pool ? { poolName: auto.pool.name } : {}),
      ...(auto.effectiveProviderOrder ? { providerOrder: auto.effectiveProviderOrder } : {}),
    }),
    ...(note ? { note } : {}),
  };
}

/**
 * A route's chain entry (`provider/model`, as the router answers it, an account on it left off: Auto pins a model)
 * as a row, or undefined for one it cannot read.
 */
function parseRouteRef(ref: string): { provider: string; model: string; profileId?: string } | undefined {
  const { ref: withoutThinking } = splitTrailingThinkingLevel(ref.trim());
  const { model: bare, profile } = splitTrailingAuthProfile(withoutThinking);
  const slash = bare.indexOf("/");
  if (slash <= 0 || slash >= bare.length - 1) {
    return undefined;
  }
  const profileId = profile?.trim() || undefined;
  return {
    provider: bare.slice(0, slash),
    model: bare.slice(slash + 1),
    ...(profileId ? { profileId } : {}),
  };
}

function profilesFromChoices(choices: readonly AutoModelChoice[]): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const choice of choices) {
    for (const row of choice.rows) {
      if (row.profileId) {
        const key = modelKey(row.provider, row.id);
        if (!out[key]) {
          out[key] = row.profileId;
        }
      }
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * What each kind of work the operator routes would serve this chat: the
 * route's first model the rule lets run by itself, at its entry's level, or, for a route that is an Auto
 * pick, the models it chooses among (work-routes.ts).
 */
export function autoWorkChoices(params: {
  cfg: PlayerOneConfig;
  ownRuleId?: string;
  ownScope?: string;
  routeFor: (scope: string) => ResolvedRoute;
  resolvedPool?: ResolvedPoolRef;
  poolId?: string;
  agentId?: string;
  projectId?: string;
}): AutoWorkChoice[] {
  const table = readRoutingTable();
  const routes = autoWorkRoutes({
    table,
    ...(params.ownRuleId ? { ownRuleId: params.ownRuleId } : {}),
    ...(params.ownScope ? { ownScope: params.ownScope } : {}),
    routeFor: params.routeFor,
  });
  if (routes.length === 0) {
    return [];
  }
  const ignored = readOperatorIgnoredModelKeys();
  const unavailable = readUnavailableModelKeys();
  const poolScope =
    params.resolvedPool || params.poolId || params.agentId || params.projectId
      ? {
          ...(params.resolvedPool ? { resolvedPool: params.resolvedPool } : {}),
          ...(params.poolId ? { poolId: params.poolId } : {}),
          ...(params.agentId ? { agentId: params.agentId } : {}),
          ...(params.projectId ? { projectId: params.projectId } : {}),
        }
      : undefined;
  const { providers, routable, readyProfiles } = autoProvidersInRoutingOrder(params.cfg, poolScope);
  const every = autoModelChoices({
    providers,
    routable,
    readyProfiles,
    ignored,
    unavailable,
    kindOf: accountKindServed,
    rowsOf: (provider) => autoModelRowsForProvider(provider),
  });
  return routes.flatMap(({ scope, ruleId, route }): AutoWorkChoice[] => {
    if (route.autoPick) {
      const only = route.autoPick.models.length > 0 ? new Set(route.autoPick.models) : undefined;
      const among = only
        ? autoModelChoices({
            providers,
            routable,
            readyProfiles,
            ignored,
            unavailable,
            kindOf: accountKindServed,
            only,
            rowsOf: (provider) => autoModelRowsForProvider(provider, { only }),
          })
        : every;
      const profiles = profilesFromChoices(among);
      return among.length > 0
        ? [
            {
              scope,
              ruleId,
              serve: {
                among,
                ...(route.thinking ? { thinking: route.thinking } : {}),
                ...(profiles ? { profiles } : {}),
              },
            },
          ]
        : [];
    }
    // Auto pins only what the rule lets run by itself: a route's first model the operator wrote on purpose, but
    // blocked or on a kept-out account, is passed over for the route's next model the rule lets run, and a route
    // with none is not offered.
    const primaryKey = modelKey(route.primary.provider, route.primary.model);
    const primaryEntry = route.primaryProfileId ? `${primaryKey}@${route.primaryProfileId}` : primaryKey;
    const pinned = [primaryEntry, ...route.fallbacks]
      .map((ref) => parseRouteRef(ref))
      .find(
        (ref) =>
          ref !== undefined &&
          !ignored.has(modelKey(ref.provider, ref.model)) &&
          !unavailable.has(modelKey(ref.provider, ref.model)) &&
          routable({
            provider: ref.provider,
            model: ref.model,
            ...(ref.profileId ? { allowedProfileIds: [ref.profileId] } : {}),
          }),
      );
    if (!pinned) {
      return [];
    }
    const { provider, model, profileId } = pinned;
    const thinking = route.thinking?.[modelKey(provider, model)];
    const effort = every.find((choice) =>
      choice.rows.some((row) => row.provider === provider && row.id === model),
    )?.effort;
    return [
      {
        scope,
        ruleId,
        serve: {
          pin: {
            provider,
            model,
            ...(profileId ? { profileId } : {}),
            ...(thinking ? { thinking } : {}),
            ...(effort ? { effort } : {}),
          },
        },
      },
    ];
  });
}

export async function runAutoModel(params: {
  cfg: PlayerOneConfig;
  agentDir?: string;
  prompt: string;
  /** The routing rule this chat matched, when one did. */
  matchedRuleId?: string;
  /** An Auto pick's listed models (`provider/model` keys): the choice is narrowed to them. */
  narrowTo?: readonly string[];
  /** The operator's routes for kinds of work the request may be (autoWorkChoices). */
  workRoutes?: readonly AutoWorkChoice[];
  /** The levels the chat's own route's entries carry, by model key. */
  routeThinking?: AutoChooseParams["routeThinking"];
  /** Routing's level for a model, below the chat's own (choose.ts). */
  effortBaseline?: AutoChooseParams["effortBaseline"];
  /** Active pool scope: Auto never switches pools or picks models outside this pool. */
  resolvedPool?: ResolvedPoolRef;
  poolId?: string;
  agentId?: string;
  projectId?: string;
  signal?: AbortSignal;
}): Promise<AutoModelOutcome> {
  const inputs = autoModelInputs({
    cfg: params.cfg,
    ...(params.matchedRuleId ? { matchedRuleId: params.matchedRuleId } : {}),
    ...(params.narrowTo ? { narrowTo: params.narrowTo } : {}),
    ...(params.resolvedPool ? { resolvedPool: params.resolvedPool } : {}),
    ...(params.poolId ? { poolId: params.poolId } : {}),
    ...(params.agentId ? { agentId: params.agentId } : {}),
    ...(params.projectId ? { projectId: params.projectId } : {}),
  });
  const routeProfiles = profilesFromChoices(inputs.choices);
  return chooseAutoModel(
    {
      prompt: params.prompt,
      ...inputs,
      ...(params.workRoutes && params.workRoutes.length > 0 ? { workRoutes: params.workRoutes } : {}),
      ...(params.routeThinking ? { routeThinking: params.routeThinking } : {}),
      ...(routeProfiles ? { routeProfiles } : {}),
      ...(params.effortBaseline ? { effortBaseline: params.effortBaseline } : {}),
      cfg: params.cfg,
      ...(params.agentDir ? { agentDir: params.agentDir } : {}),
      ...(params.signal ? { signal: params.signal } : {}),
    },
    { judge },
  );
}
