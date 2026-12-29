/**
 * `player-one/plugin-sdk/person-activity`: when a person last used this install, for a hosting operator's extension.
 *
 * Core notes each person's action itself (`infra/person-activity.ts`: a chat, the app, a call, a message on a channel;
 * never background work); no plugin can note one. An operator extension registers one listener here, with its own
 * `api`, and decides what to do with the time: an ordinary plugin's `api` is answered `operator_only`
 * (`plugins/operator-callers.ts`), and the subpath is kept out of ordinary plugins' aliases (`sdk-alias.ts`). Arc itself
 * sends the time nowhere; with no listener registered (a self-hosted install) nothing leaves the process. Only the time
 * is handed over: no text, no sender, no channel.
 */
import {
  type PersonActivityListener,
  type PersonActivityRegisterResult,
  registerPersonActivityListenerFor,
} from "../infra/person-activity.js";
import { operatorExtensionCallerId } from "../plugins/operator-callers.js";

export type { PersonActivityListener, PersonActivityRegisterResult };

/**
 * Register the install's one listener, as the operator extension whose `api` this is. Refused for any other caller
 * (`operator_only`), for a second listener (`already_registered`) and for a non-function (`invalid_params`). From then
 * on it is told each person's action. Returns the handle that unregisters it.
 */
export function registerPersonActivityListener(
  api: object,
  listener: PersonActivityListener,
): PersonActivityRegisterResult {
  const pluginId = operatorExtensionCallerId(api);
  if (!pluginId) {
    return {
      ok: false,
      code: "operator_only",
      message: "Only an operator extension may register a person activity listener.",
    };
  }
  return registerPersonActivityListenerFor(pluginId, listener);
}
