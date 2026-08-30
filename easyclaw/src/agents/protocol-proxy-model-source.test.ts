/**
 * The protocol-proxy model source slot (plugin-migration chunk 23, ruling
 * R10). Pinned: a read before registration is refused BY NAME -- an empty
 * model list would stage a kimi harness config that silently lacks every
 * proxy model -- and evaluating the inference module registers the real
 * lister, which is the ordering the gateway guarantees
 * (server-methods/api-keys.ts evaluates it unconditionally).
 */
import { describe, expect, it } from "vitest";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import {
  registerProtocolProxyModelSource,
  requireProtocolProxyModelSource,
} from "./protocol-proxy-model-source.js";

const SLOT = Symbol.for("easy.agents.protocol-proxy-model-source");

describe("the protocol-proxy model source slot", () => {
  it("refuses by name before registration, and serves the registered lister after", async () => {
    const state = resolveGlobalSingleton<{ source: unknown }>(SLOT, () => ({ source: undefined }));
    const saved = state.source;
    try {
      state.source = undefined;
      expect(() => requireProtocolProxyModelSource()).toThrow(
        /protocol-proxy model source is not registered/,
      );

      const lister = (async () => []) as never;
      registerProtocolProxyModelSource(lister);
      expect(requireProtocolProxyModelSource()).toBe(lister);
    } finally {
      state.source = saved;
    }
  });

  it("is registered by the inference module's own evaluation", async () => {
    const { listProtocolProxyModels } = await import("../gateway/protocol-proxy-inference.js");
    expect(requireProtocolProxyModelSource()).toBe(listProtocolProxyModels);
  });
});
