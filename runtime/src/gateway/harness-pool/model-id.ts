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
 *
 * And a harness names models by its own release's names, which can be older than the rows the endpoint serves: Claude
 * Code 2.1 behind a gateway asks for `claude-opus-4-8`, `claude-sonnet-5` and `claude-haiku-4-5-20251001` (roll 120 on
 * mai and a runner probe, 2026-11-17). Told an id it does not know, it falls back to a profile whose `system`-role
 * message Anthropic refuses, so the ids it knows are the ones it must send. For a harness's key the endpoint reads such
 * an id as the row the catalogue says replaced it (`superseded`), when it serves that row: the harness keeps its own
 * handling of the model it asked for, as a client's `behavesAs` mapping would, and is served the current one.
 */

import { curatedSuccessor } from "../../catalog/curated-models.js";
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

/**
 * The row the endpoint serves in place of `requested`, a model the catalogue says was replaced (`curatedSuccessor`), or
 * undefined when it names no replaced model or the endpoint does not serve the replacement.
 */
export function servedSuccessorOf(
  requested: string,
  served: ReadonlyArray<{ provider: string; id: string }>,
): { provider: string; id: string } | undefined {
  const providers = [...new Set(served.map((model) => model.provider))];
  for (const provider of providers) {
    const successor = curatedSuccessor(provider, requested);
    if (successor && served.some((model) => model.provider === provider && model.id === successor)) {
      return { provider, id: successor };
    }
  }
  return undefined;
}
