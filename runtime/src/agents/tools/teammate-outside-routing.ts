/**
 * A `teammate` start that names a model outside routing, made by a manager
 * inside an arc the operator approved (sessions/arc-approval.ts): the brief and
 * directives handed down to the manager count as being told when they name the
 * model or its provider, through the one gate (agents/agent-model-choice.ts),
 * as they do for the manager's own `models(action=switch)`. The switch "Agents
 * can ask to use models outside routing" decides first: off, the pin writer
 * refuses the start. Told, one grant that the pin writer spends
 * (agents/model-pin-approval.ts, `gateway/sessions-patch.ts`), closed when the
 * start ends whether it spent it or not. Otherwise nothing changes, and the pin
 * writer says how to ask on a card.
 */

import type { PlayerOneConfig } from "../../config/config.js";
import { resolveAgentModelChoice } from "../agent-model-choice.js";
import { loadModelCatalog } from "../model-catalog.js";
import { modelKey } from "../model-key.js";
import { resolveRefFromTool } from "../model-pin-approval.js";
import { readChatRowJudge } from "../routing/chat-row-routability.js";
import { grantModelPin, hasModelPinGrant, redeemModelPinGrant } from "../routing/store.js";
import type { AgentChatRuntimeOptions } from "../team-chat/target.js";
import { outsideRoutingWarning } from "./routing-row-words.js";

/** How long a told start's grant stays good; the start closes it when it ends, spent or not. */
const TOLD_START_GRANT_MS = 5 * 60 * 1000;

/** Starts on a model outside routing, one at a time: a grant is one pin, which two starts at once would race for. */
let outsideRoutingStarts: Promise<unknown> = Promise.resolve();

/** The pin writer's rule; a store that cannot be read leaves the start to it, which fails open. */
function isRoutable(ref: { provider: string; model: string }): boolean {
  try {
    return readChatRowJudge()(ref).routable;
  } catch {
    return true;
  }
}

/** The model's catalogue name, which a brief may name it by, as `models(action=switch)` reads it. */
async function catalogueNames(ref: { provider: string; model: string }, cfg?: PlayerOneConfig): Promise<string[]> {
  try {
    const entry = (await loadModelCatalog({ config: cfg })).find(
      (row) => row.provider === ref.provider && row.id === ref.model,
    );
    return entry?.name ? [entry.name] : [];
  } catch {
    return [];
  }
}

/** Run a start: with one grant when the manager's arc brief names its model outside routing, and the warning then. */
export async function startOutsideRouting<T>(
  input: Record<string, unknown>,
  options: AgentChatRuntimeOptions | undefined,
  start: () => Promise<T>,
): Promise<{ result: T; warning?: string }> {
  const sessionKey = options?.agentSessionKey;
  const cfg = options?.config ?? options?.loadConfig?.();
  const ref = input.action === "start" && sessionKey ? resolveRefFromTool(input.model, cfg) : null;
  if (!ref || isRoutable(ref)) {
    return { result: await start() };
  }
  const run = outsideRoutingStarts.then(async () => {
    const key = modelKey(ref.provider, ref.model);
    const choice = await resolveAgentModelChoice({
      ...ref,
      names: await catalogueNames(ref, cfg),
      routable: false,
      caller: { sessionKey, cfg },
      instruction: "pins",
    }).catch(() => undefined);
    if (choice?.outcome !== "told" || hasModelPinGrant(key)) {
      return { result: await start() };
    }
    grantModelPin(key, Date.now() + TOLD_START_GRANT_MS);
    try {
      const warning = outsideRoutingWarning({ subject: key, agentsMayAsk: true, toldBy: choice.toldBy });
      return { result: await start(), warning };
    } finally {
      redeemModelPinGrant(key);
    }
  });
  outsideRoutingStarts = run.catch(() => undefined);
  return await run;
}
