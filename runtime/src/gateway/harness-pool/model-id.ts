/**
 * A harness's model, named the way the harness knows it.
 *
 * The OpenAI surface takes a qualified `provider/model` id and nothing else (`llm-endpoint.md`, "The model list"),
 * because a bare id is ambiguous across providers. A harness's key is not ambiguous: its pool names the providers its
 * models come from (`providers.ts`). And a harness that lists its models from the endpoint knows them by its own bare
 * names: Codex keeps the models it bundles that the endpoint lists, matched with the provider dropped, so the model
 * Arc picks for it, and the one it sends, is `gpt-6-luna`, not `openai-codex/gpt-6-luna`. So a bare id from a
 * harness's key is read in its pool's first provider, and the harness never has to know which provider or account
 * serves it. Any other caller, and any qualified id, is left exactly as sent.
 */

import type { PlayerOneConfig } from "../../config/config.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { HarnessCaller } from "./caller.js";
import { readHarnessPoolProviders } from "./providers.js";

const log = createSubsystemLogger("gateway/harness-pool");

/** The model a request from `caller` names, qualified when it is a harness's bare id; otherwise `model` itself. */
export function qualifyHarnessModel(
  model: string,
  caller: HarnessCaller | undefined,
  cfg: PlayerOneConfig | undefined,
  readProviders: (harness: string, cfg: PlayerOneConfig | undefined) => string[] = readHarnessPoolProviders,
): string {
  const bare = model.trim();
  if (!caller?.harness || !bare || bare.includes("/")) {
    return model;
  }
  try {
    const provider = readProviders(caller.harness, cfg)[0];
    return provider ? `${provider}/${bare}` : model;
  } catch (error) {
    log.warn(`evt=harness-pool-model-unqualified harness=${caller.harness} error=${String(error)}`);
    return model;
  }
}
