import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileCredential, ResolvedOAuthCredential } from "./types.js";

const { __testing, publishAuthProfileCredentialUpdate, subscribeToAuthProfileCredentialUpdates } =
  await import("./runtime-credential-updates.js");

function credential(provider = "anthropic"): ResolvedOAuthCredential {
  return {
    type: "oauth",
    provider,
    access: "fresh-access",
    refresh: "fresh-refresh",
    expires: Date.now() + 60_000,
  };
}

function storedCredential(provider = "anthropic"): AuthProfileCredential {
  return credential(provider);
}

describe("runtime auth profile credential updates", () => {
  beforeEach(() => {
    __testing.reset();
  });

  it("updates every matching subscriber and isolates profile, provider, and store", () => {
    const storeA = path.join(process.cwd(), ".tmp", "agent-a");
    const storeB = path.join(process.cwd(), ".tmp", "agent-b");
    const first = vi.fn();
    const second = vi.fn();
    const sibling = vi.fn();
    const otherStore = vi.fn();
    const otherProvider = vi.fn();

    subscribeToAuthProfileCredentialUpdates({
      storeIdentity: storeA,
      provider: "anthropic",
      profileIds: ["anthropic:primary"],
      onUpdate: first,
    });
    subscribeToAuthProfileCredentialUpdates({
      storeIdentity: storeA,
      provider: "ANTHROPIC",
      profileIds: ["anthropic:primary"],
      onUpdate: second,
    });
    subscribeToAuthProfileCredentialUpdates({
      storeIdentity: storeA,
      provider: "anthropic",
      profileIds: ["anthropic:sibling"],
      onUpdate: sibling,
    });
    subscribeToAuthProfileCredentialUpdates({
      storeIdentity: storeB,
      provider: "anthropic",
      profileIds: ["anthropic:primary"],
      onUpdate: otherStore,
    });
    subscribeToAuthProfileCredentialUpdates({
      storeIdentity: storeA,
      provider: "openai-codex",
      profileIds: ["anthropic:primary"],
      onUpdate: otherProvider,
    });

    const result = publishAuthProfileCredentialUpdate({
      storeIdentity: storeA,
      profileId: "anthropic:primary",
      credential: credential(), // secret-scan-ok: fake test credential
      storedCredential: storedCredential(), // secret-scan-ok: fake test credential
    });

    expect(result).toMatchObject({ matched: 2, updated: 2, failed: 0 });
    expect(first).toHaveBeenCalledOnce();
    expect(second).toHaveBeenCalledOnce();
    expect(sibling).not.toHaveBeenCalled();
    expect(otherStore).not.toHaveBeenCalled();
    expect(otherProvider).not.toHaveBeenCalled();
  });

  it("isolates a broken subscriber and unregisters idempotently", () => {
    const agentDir = path.join(process.cwd(), ".tmp", "agent-a");
    const healthy = vi.fn();
    subscribeToAuthProfileCredentialUpdates({
      storeIdentity: agentDir,
      provider: "anthropic",
      profileIds: ["anthropic:primary"],
      onUpdate: () => {
        throw new Error("stale run");
      },
    });
    const unsubscribe = subscribeToAuthProfileCredentialUpdates({
      storeIdentity: agentDir,
      provider: "anthropic",
      profileIds: ["anthropic:primary"],
      onUpdate: healthy,
    });

    const first = publishAuthProfileCredentialUpdate({
      storeIdentity: agentDir,
      profileId: "anthropic:primary",
      credential: credential(), // secret-scan-ok: fake test credential
      storedCredential: storedCredential(), // secret-scan-ok: fake test credential
    });
    expect(first).toMatchObject({ matched: 2, updated: 1, failed: 1 });
    expect(healthy).toHaveBeenCalledOnce();

    unsubscribe();
    unsubscribe();
    publishAuthProfileCredentialUpdate({
      storeIdentity: agentDir,
      profileId: "anthropic:primary",
      credential: credential(), // secret-scan-ok: fake test credential
      storedCredential: storedCredential(), // secret-scan-ok: fake test credential
    });
    expect(healthy).toHaveBeenCalledOnce();
  });
});
