import { describe, expect, it } from "vitest";
import { VaultAgentImportStore, VaultCaptureStore } from "../../plugin/src/vault-capture.js";

const intent = {
  operation: "user-prompt" as const,
  projectId: "project-a",
  agentId: "worker-a",
  promptId: "prompt-a",
  fieldId: "api-key",
  fieldLabel: "API key",
};

const binding = {
  authFingerprint: "device-token-sha256",
  origin: "https://localhost:3248",
  remoteAddress: "127.0.0.1",
};

describe("VaultCaptureStore", () => {
  it("binds a one-use nonce to browser authentication and prompt metadata", () => {
    const store = new VaultCaptureStore({ now: () => 1_000 });
    const opened = store.begin(intent, binding);

    expect(JSON.stringify(opened)).not.toContain("API key material");
    expect(store.consume(opened.nonce, binding)).toMatchObject({
      captureId: opened.captureId,
      intent,
    });
    expect(() => store.consume(opened.nonce, binding)).toThrow(/already used|invalid/i);
  });

  it("consumes a nonce when the caller binding is wrong", () => {
    const store = new VaultCaptureStore({ now: () => 1_000 });
    const opened = store.begin(intent, binding);

    expect(() =>
      store.consume(opened.nonce, { ...binding, authFingerprint: "another-device" }),
    ).toThrow(/binding/i);
    expect(() => store.consume(opened.nonce, binding)).toThrow(/already used|invalid/i);
  });

  it("expires captures and bounds pending state", () => {
    let now = 1_000;
    const store = new VaultCaptureStore({ now: () => now, ttlMs: 100, maxPending: 1 });
    const opened = store.begin(intent, binding);
    expect(() => store.begin(intent, binding)).toThrow(/too many/i);

    now = 1_100;
    expect(() => store.consume(opened.nonce, binding)).toThrow(/invalid|expired/i);
    expect(store.size).toBe(0);
    expect(store.begin(intent, binding).nonce).toMatch(/^capture:/u);
  });
});

describe("VaultAgentImportStore", () => {
  const importIntent = {
    context: {
      principalType: "agent" as const,
      principalId: "worker-a",
      agentId: "worker-a",
      projectId: "project-a",
      runtimeIdentity: "uid:22001",
      consumer: "vault-import",
      purpose: "store command-generated secret material",
    },
    runtimeIdentity: "uid:22001",
    metadata: {
      name: "generated-api-key",
      kind: "api-key" as const,
      tags: ["generated", "generated"],
    },
  };

  it("binds a one-use capability to agent, project and runtime identity", () => {
    const store = new VaultAgentImportStore({ now: () => 1_000 });
    const opened = store.begin(importIntent);

    expect(opened.capability).toMatch(/^agent-import:/u);
    expect(JSON.stringify(opened)).not.toContain("generated-api-key");
    expect(store.consume(opened.capability, "uid:22001")).toMatchObject({
      captureId: opened.captureId,
      intent: {
        context: expect.objectContaining({ agentId: "worker-a", projectId: "project-a" }),
        metadata: { name: "generated-api-key", kind: "api-key", tags: ["generated"] },
      },
    });
    expect(() => store.consume(opened.capability, "uid:22001")).toThrow(
      /already used|invalid/i,
    );
  });

  it("consumes mismatched capabilities and expires pending imports", () => {
    let now = 1_000;
    const store = new VaultAgentImportStore({ now: () => now, ttlMs: 100 });
    const mismatched = store.begin(importIntent);
    expect(() => store.consume(mismatched.capability, "uid:22002")).toThrow(/identity/i);
    expect(() => store.consume(mismatched.capability, "uid:22001")).toThrow(
      /already used|invalid/i,
    );

    const expired = store.begin(importIntent);
    now = 1_100;
    expect(() => store.consume(expired.capability, "uid:22001")).toThrow(/invalid|expired/i);
    expect(store.size).toBe(0);
  });

  it("rejects invalid item metadata before issuing a capability", () => {
    const store = new VaultAgentImportStore();
    expect(() =>
      store.begin({ ...importIntent, metadata: { ...importIntent.metadata, name: "../bad" } }),
    ).toThrow(/name is invalid/i);
    expect(store.size).toBe(0);
  });
});
