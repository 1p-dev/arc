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
 * And a harness left to itself names models by its own release's names, which the endpoint may not serve: Claude Code
 * 2.1 behind a gateway asks for `claude-opus-4-8` (roll 120 on mai). A routed harness is handed the served ids (the
 * acpx plugin's `harness-endpoint.ts`); for any id it names all the same that the endpoint does not serve, a harness's
 * key is served the model its session was started on (`harnessSessionModelOfKey`), logged
 * `evt=harness-model-mapped`, rather than refused: a harness that cannot name a served model must still answer. A
 * served id it names is always served as named.
 */

import { normalizeProviderId } from "../../agents/provider-id.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { ProtocolRequestError } from "../protocol-proxy-errors.js";
import { logProxyEventOnce } from "../protocol-proxy-log-events.js";
import type { HarnessCaller } from "./caller.js";
import { readHarnessPoolProviders } from "./providers.js";
import {
  outsideProfileRefusal,
  profiledSessionOfKey,
  sessionMainOfKey,
  sessionProviderOfBareId,
  sessionProviders,
} from "./session-serving.js";

const log = createSubsystemLogger("gateway/harness-pool");

/**
 * The model a request from `caller` names, as the endpoint reads it; otherwise `model` itself. A bare id from a
 * harness's key is qualified: by the served model of that id its session was given, else in its session's provider,
 * else in its pool's first. A key bound to a routing profile is held to it (`session-serving.ts`): a model of a provider
 * outside its profile is served as its session's own model, logged `evt=harness-model-mapped`, so a session never
 * reaches another profile's models by naming them; with no session model to serve, it is refused (403).
 */
export function qualifyHarnessModel(
  model: string,
  caller: HarnessCaller | undefined,
  cfg: PlayerOneConfig | undefined,
  readProviders: (harness: string, cfg: PlayerOneConfig | undefined) => string[] = readHarnessPoolProviders,
): string {
  const bare = model.trim();
  if (!caller?.harness || !bare) {
    return model;
  }
  const session = profiledSessionOfKey(caller.keyId);
  let qualified = model;
  // An id's first part names a provider only when it is one of the session's own providers and that provider serves
  // the rest: `openai-codex/gpt-6.2-sol` on a profile with ChatGPT's models. Anything else with a slash in it is read
  // as a served id, by that row's provider: OpenRouter's ids carry their maker in front (`openai/gpt-6-sol`,
  // `anthropic/claude-opus-5.5`, `z-ai/glm-5`), and Codex and Copilot send them so (re-review of lane W, B), so a
  // known provider's name there is no provider of the session's.
  const head = bare.includes("/") ? bare.slice(0, bare.indexOf("/")) : undefined;
  const namesProvider =
    head !== undefined &&
    session !== undefined &&
    sessionProviders(session).has(normalizeProviderId(head)) &&
    session.served.some(
      (candidate) =>
        candidate.id === bare.slice(head.length + 1) &&
        normalizeProviderId(candidate.provider ?? session.provider ?? "") === normalizeProviderId(head),
    );
  const servedAs = namesProvider ? undefined : session?.served.find((candidate) => candidate.id === bare);
  // A model named with an account is read on the provider it was named for, whoever else serves one of that id.
  const { named } = caller;
  const servedProvider =
    named?.id === bare ? named.provider : servedAs ? (servedAs.provider ?? session?.provider) : undefined;
  if (servedProvider) {
    qualified = `${servedProvider}/${bare}`;
  } else if (!bare.includes("/")) {
    try {
      const provider =
        named?.provider ?? (session && sessionProviderOfBareId(session, bare)) ?? readProviders(caller.harness, cfg)[0];
      qualified = provider ? `${provider}/${bare}` : model;
    } catch (error) {
      log.warn(`evt=harness-pool-model-unqualified harness=${caller.harness} error=${String(error)}`);
      return model;
    }
  }
  const provider = qualified.includes("/") ? qualified.slice(0, qualified.indexOf("/")) : undefined;
  const outside = provider ? outsideProfileRefusal(caller.keyId, provider) : undefined;
  if (outside) {
    const main = named ? `${named.provider}/${named.id}` : sessionMainOfKey(caller.keyId);
    if (!main) {
      // With no model of its own to serve in its place, a model outside the profile is refused, as the strict route
      // refuses it: the session is never served another provider of its list by naming one.
      throw new ProtocolRequestError(403, outside);
    }
    logHarnessModelMapped({ keyId: caller.keyId, asked: bare, served: main });
    return main;
  }
  return qualified;
}

/**
 * Logs, once per key and id for a while, that a harness's key named a model the endpoint does not serve and was served
 * its session's model: the id the harness sent is its own text, so it is quoted and cut short.
 */
export function logHarnessModelMapped(params: { keyId: string; asked: string; served: string }): void {
  const asked = JSON.stringify(params.asked.slice(0, 128));
  logProxyEventOnce("harness-model-mapped", `${params.keyId}:${asked}`, {
    asked,
    served: params.served,
    key: params.keyId,
  });
}
