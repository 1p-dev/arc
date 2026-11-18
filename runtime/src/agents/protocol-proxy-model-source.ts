import { resolveGlobalSingleton } from "../shared/global-singleton.js";

/**
 * The protocol-proxy model lister, held on a slot (plugin-migration chunk 23,
 * ruling R10; the chunk-18 registry pattern).
 *
 * A reader on a light graph (the harness pool's served models, which the ACP
 * control plane loads) must not import `gateway/protocol-proxy-inference.ts`
 * statically: that drags the whole model-discovery cone -- provider catalogue,
 * bundled provider extensions -- into its graph. Only removing the NAME removes
 * the edge, so the inference module registers its lister here at its own
 * evaluation (the runtime always evaluates it: `server-methods/api-keys.ts`
 * imports it unconditionally), and readers read the slot at call time. A call
 * before registration is refused by name, never answered with an empty model
 * list -- an empty list would hand a harness no model at all.
 */

/** Type-position import only: erased at compile, no graph edge. */
type ProtocolProxyModelSource = typeof import("../gateway/protocol-proxy-inference.js").listProtocolProxyModels;

type SlotState = { source: ProtocolProxyModelSource | undefined };

const state = resolveGlobalSingleton<SlotState>(Symbol.for("player-one.agents.protocol-proxy-model-source"), () => ({
  source: undefined,
}));

export function registerProtocolProxyModelSource(source: ProtocolProxyModelSource): void {
  state.source = source;
}

export function requireProtocolProxyModelSource(): ProtocolProxyModelSource {
  if (!state.source) {
    throw new Error(
      "The protocol-proxy model source is not registered. This is a boot wiring fault " +
        "(gateway/protocol-proxy-inference.ts registers it at evaluation), not an empty catalogue.",
    );
  }
  return state.source;
}
