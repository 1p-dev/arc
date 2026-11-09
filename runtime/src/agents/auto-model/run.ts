/**
 * Auto for one chat, from the live stores: the connected providers, the
 * routing table and the ignored models give the choices and the text, and the
 * decision service answers (choose.ts). The run path calls this before a
 * chat's first turn when the chat was started on Auto (commands/agent.ts).
 */

import type { PlayerOneConfig } from "../../config/config.js";
import { judge } from "../../judge/service.js";
import { resolveProviderConnectivity } from "../routing/router.js";
import { readOperatorIgnoredModelKeys, readRoutingTable } from "../routing/store.js";
import { accountKindServed } from "../tools/model-billing.js";
import { accountsText, modelNamer, routingText } from "./blocks.js";
import { autoModelChoices } from "./candidates.js";
import { type AutoModelOutcome, chooseAutoModel } from "./choose.js";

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
  const table = readRoutingTable();
  const ignored = readOperatorIgnoredModelKeys();
  const choices = autoModelChoices({
    providers: resolveProviderConnectivity(params.cfg).ids,
    ...(table.providerOrder ? { providerOrder: table.providerOrder } : {}),
    ignored,
    ...(params.narrowTo && params.narrowTo.length > 0 ? { only: new Set(params.narrowTo) } : {}),
    kindOf: accountKindServed,
  });
  const nameOf = modelNamer(choices);
  return chooseAutoModel(
    {
      prompt: params.prompt,
      choices,
      accounts: accountsText(choices),
      routing: routingText({
        table,
        ignored,
        nameOf,
        ...(params.matchedRuleId ? { matchedRuleId: params.matchedRuleId } : {}),
      }),
      cfg: params.cfg,
      ...(params.agentDir ? { agentDir: params.agentDir } : {}),
      ...(params.signal ? { signal: params.signal } : {}),
    },
    { judge },
  );
}
