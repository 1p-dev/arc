/**
 * The check a change of a harness chat's model passes, against the list `harnessChatModels` gives it, and how a bare id
 * written for it is read. Pure.
 */

import { harnessDefinitionOf } from "../../canon/harnesses/index.js";
import type { HarnessChatModels } from "./chat-models.js";
import { displayHarnessModelRef, isHarnessModelRef } from "./model-ref.js";
import { harnessStartModelRef } from "./own-chat-models.js";

/**
 * Why a harness chat may not change to `ref`, or undefined when it may: a ref that is no `provider/model` of a model
 * id's shape and length, a chat whose list is empty or could not be read (nothing is taken on trust then, from the
 * operator or an agent: an agent may name only a model of its list), a harness that keeps its model for the session,
 * or a model outside the list.
 */
export function harnessChatModelRefusal(models: HarnessChatModels, ref: string): string | undefined {
  const name = harnessDefinitionOf(models.harness)?.displayName ?? models.harness;
  if (!isHarnessModelRef(ref)) {
    return `Model not changed: name the model as provider/model, as ${name}'s list in this chat spells it.`;
  }
  if (models.source === "unreadable") {
    return `Model not changed: the models this chat on ${name} can use cannot be read now. Try again in a moment.`;
  }
  if (models.modelFixed && !models.models.includes(ref)) {
    const fixed = displayHarnessModelRef(models.models[0]);
    return `Model not changed: ${name} keeps the model a session starts on for the whole session${fixed ? `, here ${fixed}` : ""}. Start a new chat to use another.`;
  }
  if (models.models.length === 0) {
    return `Model not changed: this chat on ${name} has no models to choose from now.`;
  }
  if (models.models.includes(ref)) {
    return undefined;
  }
  const shownRef = displayHarnessModelRef(ref) ?? "that model";
  const allowed = [
    ...new Set(models.models.map(displayHarnessModelRef).filter((item): item is string => Boolean(item))),
  ];
  return allowed.length > 0
    ? `Model not changed: ${shownRef} is not one of the models this chat on ${name} can use (${allowed.join(", ")}).`
    : `Model not changed: ${shownRef} is not one of the models this chat on ${name} can use.`;
}

/**
 * A model written for a harness chat, as its list spells it: a bare id is the one model of the list it names, and a model
 * of the harness's own list named another way is the harness's own ref (`harnessStartModelRef`). Unchanged otherwise.
 */
export function harnessChatModelRef(models: HarnessChatModels, raw: string): string {
  const ref = raw.trim();
  if (ref.includes("/")) {
    return harnessStartModelRef(models.harness, ref);
  }
  const matches = models.models.filter((candidate) => candidate.slice(candidate.indexOf("/") + 1) === ref);
  return matches.length === 1 ? matches[0] : ref;
}
