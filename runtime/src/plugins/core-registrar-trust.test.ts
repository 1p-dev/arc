/**
 * THE FLIP's trust wiring (deploy-76 blocker, verify-75 D1): the two
 * trusted-plugin gates -- engram and memory-spaces -- used to key on a LOADED
 * plugin with id `team-orchestration`, resolved from the active registry at
 * activation. After the flip no such plugin exists, so the trusted slot was
 * set to undefined and every gated call refused
 * (`engram_runtime_plugin_not_authorized`,
 * `memory_space_provider_plugin_not_authorized`) -- live on mai at deploy 75:
 * the boot inventory scan failed and memory_systems.* answered refusals.
 *
 * Re-keyed on the runtime's OWN registrar: the trusted identity is the core
 * registrar's, minted by the runtime (never from a plugin record), present
 * from process start. This suite is the wiring-level pin, written to FAIL on
 * the pre-fix head:
 *
 *  1. the runtime the flip's installer builds (`createPluginRuntime()`) is
 *     authorised at BOTH gates;
 *  2. a foreign plugin identity is still refused at both gates -- the gate
 *     still gates;
 *  3. the per-plugin claim path (inbound_claim) runs the CORE hooks for a
 *     binding that names the retired plugin id -- conversation bindings
 *     written before the flip (and the lock module's rows) carry
 *     `team-orchestration`, and the muzzle must still claim their inbounds.
 */
import { afterEach, describe, expect, it } from "vitest";
import { createPluginRuntime } from "./runtime/index.js";
import { getCoreRegistrarIdentity, getPluginInstanceIdentity } from "./plugin-instance.js";
import { createPluginScopedEngramRuntime } from "../engram/adapter-registry.js";
import {
  clearEngramCoreBridgeForTest,
  registerEngramCoreBridge,
  type RegisteredEngramCoreBridge,
} from "../engram/adapter-registry.js";
import { createPluginScopedMemorySpacesRuntime } from "../memory-spaces/provider.js";
import { createHookRunner } from "./hooks.js";
import { createEmptyPluginRegistry } from "./registry.js";
import type { PluginHookRegistration } from "./types.js";

const foreignRecord = { id: "some-marketplace-plugin", source: "path" };

afterEach(() => {
  clearEngramCoreBridgeForTest();
});

describe("the core registrar is the trusted identity (THE FLIP)", () => {
  it("authorises the flip installer's runtime at the engram gate", async () => {
    const release = registerEngramCoreBridge({
      getEngramMemoryStates: () => [],
      triggerEngramSleep: () => ({ ok: true }),
      updateEngramMemorySettings: () => ({ ok: true }),
      deleteEngramMemorySpace: () => Promise.resolve({ ok: true }),
    } as unknown as RegisteredEngramCoreBridge);
    try {
      const runtime = createPluginRuntime();
      await expect(runtime.engram.getMemoryStates([])).resolves.toEqual([]);
    } finally {
      release();
    }
  });

  it("authorises the flip installer's runtime at the memory-spaces gate", () => {
    const runtime = createPluginRuntime();
    // registerProvider is the exact call that failed at boot on deploy 75.
    const unregister = runtime.memorySpaces.registerProvider({
      id: "trust-pin-probe",
    } as never);
    expect(typeof unregister).toBe("function");
    unregister();
  });

  it("still refuses a foreign plugin identity at both gates", async () => {
    const foreign = getPluginInstanceIdentity(foreignRecord);
    const engram = createPluginScopedEngramRuntime(foreign);
    expect(() => engram.getMemoryStates([])).toThrow(
      "engram_runtime_plugin_not_authorized",
    );
    const memorySpaces = createPluginScopedMemorySpacesRuntime(foreign);
    expect(() => memorySpaces.registerProvider({ id: "x" } as never)).toThrow(
      "memory_space_provider_plugin_not_authorized",
    );
  });

  it("runs CORE inbound_claim hooks for a binding that names the retired plugin id", async () => {
    const core = getCoreRegistrarIdentity();
    const claims: unknown[] = [];
    const coreHook = {
      pluginId: core.pluginId,
      hookName: "inbound_claim",
      source: "core",
      handler: (event: unknown) => {
        claims.push(event);
        return { handled: true };
      },
    } as unknown as PluginHookRegistration;
    const runner = createHookRunner(createEmptyPluginRegistry(), {
      coreHooks: () => [coreHook],
    });
    const outcome = await runner.runInboundClaimForPluginOutcome(
      "team-orchestration",
      { conversationId: "conv-1" } as never,
      {} as never,
    );
    expect(outcome.status).toBe("handled");
    expect(claims).toHaveLength(1);
  });
});
