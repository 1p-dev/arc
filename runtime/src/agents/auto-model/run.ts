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
import { resolveProviderConnectivity } from "../routing/router.js";
import { readOperatorIgnoredModelKeys, readRoutingTable } from "../routing/store.js";
import { accountKindServed } from "../tools/model-billing.js";
import { accountsText, modelNamer, routingText } from "./blocks.js";
import { type AutoModelChoice, autoModelChoices } from "./candidates.js";
import { type AutoModelOutcome, chooseAutoModel } from "./choose.js";

/** What Auto shows the decision model: the eligible models once each, and the accounts and routing as text. */
export interface AutoModelInputs {
  choices: AutoModelChoice[];
  accounts: string;
  routing: string;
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
  const choices = autoModelChoices({
    providers: resolveProviderConnectivity(params.cfg).ids,
    ...(table.providerOrder ? { providerOrder: table.providerOrder } : {}),
    ignored,
    ...(params.narrowTo && params.narrowTo.length > 0 ? { only: new Set(params.narrowTo) } : {}),
    kindOf: accountKindServed,
  });
  return {
    choices,
    accounts: accountsText(choices),
    routing: routingText({
      table,
      ignored,
      nameOf: modelNamer(choices),
      ...(params.matchedRuleId ? { matchedRuleId: params.matchedRuleId } : {}),
    }),
  };
}

export async function runAutoModel(params: {
  cfg: PlayerOneConfig;
  agentDir?: string;
  prompt: string;
  /** The routing rule this chat matched, when one did. */
  matchedRuleId?: string;
  /** An Auto pick's listed models (`provider/model` keys): the choice is narrowed to them. */
  narrowTo?: readonly string[];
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
      cfg: params.cfg,
      ...(params.agentDir ? { agentDir: params.agentDir } : {}),
      ...(params.signal ? { signal: params.signal } : {}),
    },
    { judge },
  );
}
