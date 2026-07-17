import { describe, expect, it } from "vitest";
import { VaultCaptureStore } from "../../plugin/src/vault-capture.js";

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
