/**
 * Auto for one chat, from the live stores: the connected providers, the
 * routing table and the ignored models give the choices and the text, and the
 * decision service answers (choose.ts). The run path calls this before a
 * chat's turn when the chat started on Auto or its route is an Auto pick
 * (commands/agent.ts); the models tool's recommend action reads the same
 * inputs (recommend.ts).
 */

import type { PlayerOneConfig } from "../../config/config.js";
import { judge } from "../../judge/service.js";
import { accountKindServed } from "../model-billing.js";
import { modelKey } from "../model-key.js";
import { autoProvidersInRoutingOrder, type ResolvedRoute } from "../routing/router.js";
import {
  readAllowedModelKeys,
  readNotRoutableModelKeys,
  readOperatorIgnoredModelKeys,
  readRoutingTable,
} from "../routing/store.js";
import { accountsText, modelNamer, routingText } from "./blocks.js";
import { type AutoModelChoice, autoModelChoices } from "./candidates.js";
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
}): AutoModelInputs {
  const table = readRoutingTable();
  const ignored = readOperatorIgnoredModelKeys();
  const auto = autoProvidersInRoutingOrder(params.cfg);
  const choices = autoModelChoices({
    providers: auto.providers,
    keptOutProviders: auto.keptOut,
    allowed: readAllowedModelKeys("chat"),
    ignored,
    notRoutable: readNotRoutableModelKeys(),
    ...(params.narrowTo && params.narrowTo.length > 0 ? { only: new Set(params.narrowTo) } : {}),
    kindOf: accountKindServed,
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
    }),
    ...(note ? { note } : {}),
  };
}

/**
 * What each kind of work the operator routes would serve this chat: the
 * route's first model at its entry's level, or, for a route that is an Auto
 * pick, the models it chooses among (work-routes.ts).
 */
export function autoWorkChoices(params: {
  cfg: PlayerOneConfig;
  ownRuleId?: string;
  ownScope?: string;
  routeFor: (scope: string) => ResolvedRoute;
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
  const notRoutable = readNotRoutableModelKeys();
  const { providers, keptOut: keptOutProviders } = autoProvidersInRoutingOrder(params.cfg);
  const allowed = readAllowedModelKeys("chat");
  const every = autoModelChoices({
    providers,
    keptOutProviders,
    allowed,
    ignored,
    notRoutable,
    kindOf: accountKindServed,
  });
  return routes.flatMap(({ scope, ruleId, route }): AutoWorkChoice[] => {
    if (route.autoPick) {
      const among =
        route.autoPick.models.length > 0
          ? autoModelChoices({
              providers,
              keptOutProviders,
              allowed,
              ignored,
              notRoutable,
              kindOf: accountKindServed,
              only: new Set(route.autoPick.models),
            })
          : every;
      return among.length > 0
        ? [{ scope, ruleId, serve: { among, ...(route.thinking ? { thinking: route.thinking } : {}) } }]
        : [];
    }
    const { provider, model } = route.primary;
    const thinking = route.thinking?.[modelKey(provider, model)];
    const effort = every.find((choice) =>
      choice.rows.some((row) => row.provider === provider && row.id === model),
    )?.effort;
    return [
      {
        scope,
        ruleId,
        serve: { pin: { provider, model, ...(thinking ? { thinking } : {}), ...(effort ? { effort } : {}) } },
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
  signal?: AbortSignal;
}): Promise<AutoModelOutcome> {
  const inputs = autoModelInputs({
    cfg: params.cfg,
    ...(params.matchedRuleId ? { matchedRuleId: params.matchedRuleId } : {}),
    ...(params.narrowTo ? { narrowTo: params.narrowTo } : {}),
  });
  return chooseAutoModel(
    {
      prompt: params.prompt,
      ...inputs,
      ...(params.workRoutes && params.workRoutes.length > 0 ? { workRoutes: params.workRoutes } : {}),
      ...(params.routeThinking ? { routeThinking: params.routeThinking } : {}),
      ...(params.effortBaseline ? { effortBaseline: params.effortBaseline } : {}),
      cfg: params.cfg,
      ...(params.agentDir ? { agentDir: params.agentDir } : {}),
      ...(params.signal ? { signal: params.signal } : {}),
    },
    { judge },
  );
}
