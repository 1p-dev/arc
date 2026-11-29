import type { StreamFn } from "@earendil-works/pi-agent-core";
import { streamSimple } from "player-one/plugin-sdk/provider-stream";
import {
  applyCliProxySessionAffinity,
  createCliProxyStreamWrapper as createSharedCliProxyStreamWrapper,
  resolveCliProxyAffinityKey,
} from "player-one/plugin-sdk/router-provider";

export { applyCliProxySessionAffinity, resolveCliProxyAffinityKey };

/**
 * CLIProxyAPI transport and session-affinity stream wrapper delegating to the
 * shared leaf implementation on `player-one/plugin-sdk/router-provider`.
 */
export function createCliProxyStreamWrapper(baseStreamFn: StreamFn | undefined): StreamFn {
  return createSharedCliProxyStreamWrapper(baseStreamFn ?? streamSimple);
}
