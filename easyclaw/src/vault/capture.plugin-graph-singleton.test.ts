import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { beforeAll, describe, expect, it } from "vitest";
import { buildPluginLoaderAliasMap, buildPluginLoaderJitiOptions } from "../plugins/sdk-alias.js";
import {
  VaultAgentImportStore,
  VaultCaptureStore,
  vaultAgentImportStore,
  vaultCaptureStore,
} from "./capture.js";

/**
 * The plugin loader aliases `easy/plugin-sdk/*` onto `src/**` and compiles it
 * with its own jiti instance, so these modules are evaluated a SECOND time in a
 * registry of their own. The capture stores are a rendezvous between the two
 * halves of one HTTP exchange: `http-handler.ts` opens a capture (or an agent
 * import) in one graph, the browser or the `easy-vault import` shim comes back
 * to the endpoint, and the record has to be found in the other. Two
 * module-scoped `new` calls would put the pending record in a map nothing looks
 * in, and every capture would answer "invalid or already used" -- a plausible
 * product failure, not a crash.
 *
 * These tests hold both graphs at once and assert they meet. The stores are
 * held on `resolveGlobalSingleton(Symbol.for("easy.vault.capture-stores"))` for
 * exactly that reason.
 */

type CaptureModule = typeof import("./capture.js");

const BINDING = {
  authFingerprint: "device-token-sha256",
  origin: "https://localhost:3248",
  remoteAddress: "127.0.0.1",
};

function captureIntent(promptId: string) {
  return {
    operation: "user-prompt" as const,
    projectId: "project-a",
    agentId: "worker-a",
    promptId,
    fieldId: "api-key",
    fieldLabel: "API key",
  };
}

function importIntent(runtimeIdentity: string) {
  return {
    context: {
      principalType: "agent" as const,
      principalId: "worker-a",
      agentId: "worker-a",
      projectId: "project-a",
      runtimeIdentity,
      consumer: "vault-import",
      purpose: "two-graph proof",
    },
    runtimeIdentity,
    metadata: { name: "two-graph-value" },
  };
}

describe("vault capture stores across plugin loader module graphs", () => {
  let pluginGraph: CaptureModule;

  beforeAll(async () => {
    const modulePath = fileURLToPath(import.meta.url);
    const aliasMap = buildPluginLoaderAliasMap(modulePath);
    // Guards the premise: outside a dist runtime the loader points the SDK at
    // source, which is what puts a second copy of these modules in its graph.
    expect(aliasMap["easy/plugin-sdk/easy-vault-tools"]?.replace(/\\/g, "/")).toMatch(
      /\/src\/plugin-sdk\/easy-vault-tools\.ts$/,
    );
    const jiti = createJiti(import.meta.url, {
      ...buildPluginLoaderJitiOptions(aliasMap),
      tryNative: false,
    });
    pluginGraph = (await jiti.import(
    join(dirname(fileURLToPath(import.meta.url)), "capture.ts"),
  )) as CaptureModule;
  // The capture stores left the easy-vault-tools seam with chunk 23's http
  // move; the proof compiles the module by path -- the same second evaluation
  // any transitive plugin-graph import gets.
  });

  it("loads a genuinely separate copy of the module surface", () => {
    // Without this the rest of the file would assert nothing: identical module
    // namespaces would make every convergence check trivially true.
    expect(pluginGraph.VaultCaptureStore).not.toBe(VaultCaptureStore);
    expect(pluginGraph.VaultAgentImportStore).not.toBe(VaultAgentImportStore);
  });

  it("shares one capture store, so a nonce opened in one graph is consumable in the other", () => {
    const opened = vaultCaptureStore.begin(captureIntent("prompt-core-to-plugin"), BINDING);

    const consumed = pluginGraph.vaultCaptureStore.consume(opened.nonce, BINDING);
    expect(consumed.captureId).toBe(opened.captureId);
    expect(consumed.intent).toMatchObject({ promptId: "prompt-core-to-plugin" });
    // Still one use: the other graph must see it gone.
    expect(() => vaultCaptureStore.consume(opened.nonce, BINDING)).toThrow(
      /invalid or already used/i,
    );
  });

  it("shares it in the other direction too", () => {
    const opened = pluginGraph.vaultCaptureStore.begin(
      captureIntent("prompt-plugin-to-core"),
      BINDING,
    );

    expect(vaultCaptureStore.consume(opened.nonce, BINDING).captureId).toBe(opened.captureId);
  });

  it("shares one agent-import store, capability and runtime identity included", () => {
    const opened = vaultAgentImportStore.begin(importIntent("uid:22001"));

    const consumed = pluginGraph.vaultAgentImportStore.consume(opened.capability, "uid:22001");
    expect(consumed.captureId).toBe(opened.captureId);
    expect(consumed.intent.metadata.name).toBe("two-graph-value");
    expect(() => vaultAgentImportStore.consume(opened.capability, "uid:22001")).toThrow(
      /invalid or already used/i,
    );
  });

  it("is one instance, not two that happen to agree", () => {
    expect(pluginGraph.vaultCaptureStore).toBe(vaultCaptureStore);
    expect(pluginGraph.vaultAgentImportStore).toBe(vaultAgentImportStore);
  });
});
