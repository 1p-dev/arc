/**
 * Who answered, on a reply frame to a client that is not a Player One peer.
 *
 * A PUBLIC LINK'S CLIENT (the web widget, an SDK, any A2A client) is shown the
 * agent's words and, so it can say who said them, the author: kind and name,
 * under the one Player One key, as the paired route's envelope carries them. Only
 * that. The paired envelope also carries the causal chain, the peer's own
 * context id and a subject digest, which are internals a stranger has no use
 * for, so the open door deletes the envelope the shared generator writes and
 * puts this in its place (`open/request-handler.ts`). The name is the published
 * agent's, which the link's own card already shows; no handle, no id.
 *
 * A leaf over `metadata-key.ts`, because the open route must provably not
 * reach the envelope reader (`open/route-graph.test.ts`).
 */

import { A2A_PLAYER_ONE_METADATA_KEY, A2A_PLAYER_ONE_WIRE_VERSION } from "./metadata-key.js";

export function writeA2aReplyAuthorMetadata(publishedAgentName: string): Record<string, unknown> {
  return {
    [A2A_PLAYER_ONE_METADATA_KEY]: {
      v: A2A_PLAYER_ONE_WIRE_VERSION,
      author: { kind: "agent", displayName: publishedAgentName },
    },
  };
}
