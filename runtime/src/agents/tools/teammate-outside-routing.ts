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
import { knownCanBill } from "../availability/known-can-bill.js";
import { loadModelCatalog } from "../model-catalog.js";
import { modelKey } from "../model-key.js";
import { resolveRefFromTool } from "../model-pin-approval.js";
import { readChatRowJudge } from "../routing/chat-row-routability.js";
import { grantModelPin, hasModelPinGrant, redeemModelPinGrant } from "../routing/store.js";
import type { AgentChatRuntimeOptions } from "../team-chat/target.js";
import { outsideRoutingWarning } from "./routing-row-words.js";

/** How long a told start's grant stays good, as the `models` switch's; the start closes it when it ends. */
const TOLD_START_GRANT_MS = 2 * 60 * 1000;

/** Told starts on one model, one at a time: a grant is one pin, which two starts at once would race for. */
const toldStarts = new Map<string, Promise<unknown>>();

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
  const choice = await resolveAgentModelChoice({
    ...ref,
    names: await catalogueNames(ref, cfg),
    routable: false,
    caller: { sessionKey, cfg },
    instruction: "pins",
  }).catch(() => undefined);
  if (choice?.outcome !== "told") {
    return { result: await start() };
  }
  const key = modelKey(ref.provider, ref.model);
  const warning = outsideRoutingWarning({
    subject: key,
    agentsMayAsk: true,
    toldBy: choice.toldBy,
    canBill: knownCanBill("chat", ref),
  });
  const run = (toldStarts.get(key) ?? Promise.resolve()).then(async () => {
    // The operator's yes on a card already waits for this pin: the pin writer spends it.
    if (hasModelPinGrant(key)) {
      return { result: await start(), warning };
    }
    grantModelPin(key, Date.now() + TOLD_START_GRANT_MS);
    try {
      return { result: await start(), warning };
    } finally {
      redeemModelPinGrant(key);
    }
  });
  const settled = run.catch(() => undefined);
  toldStarts.set(key, settled);
  void settled.then(() => {
    if (toldStarts.get(key) === settled) {
      toldStarts.delete(key);
    }
  });
  return await run;
}
