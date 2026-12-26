/**
 * The one line a harness chat gets when a routing rule named a model for the harness its agent already runs on, and
 * another model answers. Such a rule chooses where a chat runs, not which model an agent on that harness uses: the
 * agent's own model stands. The start keeps the rule's model on the chat's row (`SessionEntry.ignoredRuleModel`), and
 * the chat's first reply, which knows the model that answered, takes it off again and writes the line
 * (`commands/acp-turn-writer.ts`).
 *
 * The line is a `harness-model` system entry: the operator's page draws it, and no channel or peer is sent it.
 */

import { resolveSessionStorePathForAcp } from "../../acp/runtime/session-meta.js";
import {
  type HarnessDefinition,
  harnessDefinitionOf,
  harnessOwnModelCatalogue,
  harnessOwnModelOf,
  harnessOwnModelValue,
} from "../../canon/harnesses/index.js";
import { curatedCanonicalModelId, curatedRowsForProvider, makerModelId } from "../../catalog/curated-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { SessionStore } from "../../config/sessions.js";
import type { IgnoredRuleModel } from "../../config/sessions/types.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { splitTrailingAuthProfile } from "../model-ref-profile.js";

const log = createSubsystemLogger("harness-chat-model");

/**
 * The one model a ref stands for: without the account it may name (`provider/model@account`), as the catalogue row its
 * harness shows it as, and by that row's own id for any other id of it.
 */
function modelOf(definition: HarnessDefinition, ref: string): { provider: string; id: string; own?: string } {
  const bare = splitTrailingAuthProfile(ref).model;
  const own = harnessOwnModelValue(definition, bare);
  const shown = harnessOwnModelCatalogue(definition, bare) ?? bare;
  const slash = shown.indexOf("/");
  const provider = slash > 0 ? shown.slice(0, slash) : "";
  const id = slash > 0 ? shown.slice(slash + 1) : shown;
  return { provider, id: provider ? curatedCanonicalModelId(provider, id) : id, ...(own ? { own } : {}) };
}

/** The model itself, whichever provider or harness spells it. */
function modelKeyOf(definition: HarnessDefinition, ref: string): string {
  return makerModelId(modelOf(definition, ref).id);
}

/** The model's name as a person reads it: the catalogue's, else the harness's own, else its id. */
function modelNameOf(definition: HarnessDefinition, ref: string): string {
  const { provider, id, own } = modelOf(definition, ref);
  const row = provider ? curatedRowsForProvider(provider).find((entry) => entry.id === id) : undefined;
  return row?.name ?? (own ? harnessOwnModelOf(definition, own)?.name : undefined) ?? id;
}

/**
 * The line, or undefined when the rule names the model that answers, or when neither the agent's own model nor a
 * default answers (its own model stood aside for another). `answering` is a `provider/model` ref.
 */
export function ignoredRuleModelLine(ignored: IgnoredRuleModel, answering: string): string | undefined {
  const definition = harnessDefinitionOf(ignored.harness);
  if (!definition) {
    return undefined;
  }
  const answers = modelKeyOf(definition, answering);
  if (answers === modelKeyOf(definition, ignored.model)) {
    return undefined;
  }
  if (ignored.agentModel && modelKeyOf(definition, ignored.agentModel) !== answers) {
    return undefined;
  }
  const whose = ignored.agentModel ? "this agent's own model" : "its default model";
  const harness = definition.displayName;
  return (
    `${harness} is answering with ${modelNameOf(definition, answering)}, ${whose}. ` +
    `A routing rule names ${modelNameOf(definition, ignored.model)}, but it isn't used because the agent already runs on ${harness}. ` +
    "To use it, set it as the agent's model."
  );
}

/** Keep the rule's model on a chat that just started. One that can't be kept costs the chat its line, never the start. */
export async function keepIgnoredRuleModel(params: {
  cfg: PlayerOneConfig;
  sessionKey: string;
  ignored: IgnoredRuleModel;
}): Promise<void> {
  try {
    const { storePath } = resolveSessionStorePathForAcp({ cfg: params.cfg, sessionKey: params.sessionKey });
    await SessionStore.update(storePath, params.sessionKey, async () => ({ ignoredRuleModel: params.ignored }));
  } catch (error) {
    log.warn(`evt=ignored_rule_model_not_kept session=${params.sessionKey} error=${String(error)}`);
  }
}

/**
 * Take the rule's model off the chat's row, so its line is written at most once. Undefined when there is none, or when
 * a model was picked for the chat since it started: the chat then answers with that pick, not with the agent's model.
 */
export async function takeIgnoredRuleModel(params: {
  storePath: string;
  sessionKey: string;
}): Promise<IgnoredRuleModel | undefined> {
  let taken: IgnoredRuleModel | undefined;
  await SessionStore.update(params.storePath, params.sessionKey, async (entry) => {
    if (!entry.ignoredRuleModel) {
      return null;
    }
    taken = entry.acp?.modelPinned ? undefined : entry.ignoredRuleModel;
    return { ignoredRuleModel: undefined };
  });
  return taken;
}
