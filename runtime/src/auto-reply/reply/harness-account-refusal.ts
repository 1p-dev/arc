/**
 * The answer to a command that names an account beside a harness chat's model (`<provider/model>@<account>`): `/model`
 * (`directive-handling.harness-model.ts`), `/acp model` and `/acp set model` (`commands-acp/runtime-options.ts`).
 */

import { harnessDefinitionOf, harnessRunsOnOwnSignIn } from "../../canon/harnesses/index.js";

/** The harness's name as people read it. */
export function harnessNameOf(harness: string | undefined): string {
  return harnessDefinitionOf(harness)?.displayName ?? harness ?? "its harness";
}

/**
 * Why a harness chat is not set to the account a command names, ending with what does work: `modelCommand`, which sets
 * the model alone, or a new chat for a harness that keeps one model for the session.
 */
export function harnessAccountRefusal(harness: string | undefined, modelCommand: string): string {
  const name = harnessNameOf(harness);
  const why = harnessRunsOnOwnSignIn(harness)
    ? `this chat runs on ${name}'s own sign-in, so it can't be set to an account.`
    : `a chat on ${name} can't be set to one account. Its accounts come from its account pool (Admin, Harnesses).`;
  const instead =
    harnessDefinitionOf(harness)?.models.switchMidSession === false
      ? `${name} keeps its model for the whole session: start a new chat to use another.`
      : `To change only the model, send ${modelCommand}`;
  return `Nothing was changed: ${why} ${instead}`;
}
