import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import { formatProviderSwitchedOffRefusal } from "../agents/model-selection.js";
import { switchedOffProviderOf } from "../agents/provider-off.js";
import { ProtocolRequestError } from "./protocol-proxy-errors.js";

/**
 * A provider the operator switched off on Accounts serves no forwarded request, whichever key asks: a harness session
 * already open, a new one, or an app's own API key. The switch is read on every request (`agents/provider-off.ts`), so
 * it holds from the next one and the provider serves again as soon as it is back on. Throws a 403 with the reason and
 * the fix: no other account, model or provider is tried in its place.
 */
export function refuseSwitchedOffProvider(params: {
  provider: string;
  modelId?: string;
  /** The accounts the request may be served on; none given asks only about the provider itself. */
  accounts?: { store: AuthProfileStore; ids: readonly string[] };
}): void {
  const off = switchedOffProviderOf(params);
  if (off) {
    throw new ProtocolRequestError(403, formatProviderSwitchedOffRefusal(off, params.modelId, params.provider));
  }
}
