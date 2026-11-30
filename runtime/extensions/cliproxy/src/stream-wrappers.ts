import type { StreamFn } from "@earendil-works/pi-agent-core";
import { streamSimple } from "player-one/plugin-sdk/provider-stream";
import {
  applyCliProxySessionAffinity,
  createCliProxyStreamWrapper as createSharedCliProxyStreamWrapper,
  createCliProxyTraceCaptureWrapper,
  resolveCliProxyAffinityKey,
} from "player-one/plugin-sdk/router-provider";

export { applyCliProxySessionAffinity, resolveCliProxyAffinityKey };

/**
 * CLIProxyAPI transport and session-affinity stream wrapper delegating to the
 * shared leaf implementation on `player-one/plugin-sdk/router-provider`, plus
 * the capture of which router account served the turn (`X-CPA-TRACE-ID`, plan
 * B-5c). Player One Provider shares the transport wrapper but not the capture:
 * its accounts are not the operator's to map.
 */
export function createCliProxyStreamWrapper(baseStreamFn: StreamFn | undefined): StreamFn {
  return createCliProxyTraceCaptureWrapper(createSharedCliProxyStreamWrapper(baseStreamFn ?? streamSimple));
}
