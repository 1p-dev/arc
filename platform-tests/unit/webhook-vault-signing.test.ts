import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import { verifyHmacIfConfigured } from "../../runtime/src/gateway/player-one-registrations/webhooks/webhookIngress.js";
import type { FlowTriggerSubscription } from "../../runtime/src/flowdown/store/trigger-registry.js";

function subscription(declaration: Record<string, unknown>): FlowTriggerSubscription {
  return {
    id: "flow_trigger_test",
    subscriptionId: "flow_trigger_test",
    flowName: "signed-flow",
    flowPath: "flows/signed/FLOW.md",
    workspaceId: "workspace-test",
    type: "event",
    state: "active",
    declaration,
    registeredAt: 1,
    fireCount: 0,
    nextFireAt: null,
  };
}

describe("vault-backed webhook signing", () => {
  it("verifies HMAC through an integration-only vault resolver and clears its buffer", async () => {
    const body = Buffer.from("payload");
    const secret = Buffer.from("webhook-secret");
    const signature = createHmac("sha256", secret).update(body).digest("hex");
    const resolve = vi.fn(async () => secret);

    await expect(
      verifyHmacIfConfigured(
        subscription({
          signingSecretRef: { source: "vault", provider: "player-one", id: "item-1" },
          signingHeader: "x-signature",
        }),
        body,
        { "x-signature": signature },
        resolve,
      ),
    ).resolves.toEqual({ ok: true });

    expect(resolve).toHaveBeenCalledWith(
      expect.objectContaining({ flowName: "signed-flow" }),
      { source: "vault", provider: "player-one", id: "item-1" },
    );
    expect(secret.every((byte) => byte === 0)).toBe(true);
  });

  // Rulings 45 and 46: a flow compiled before the rename stored its declaration
  // with the old provider on the ref (flow_builds.compileReport, never
  // converted). The declaration is hashed into the trigger id, so it stays as
  // compiled and the ref is read through the legacy registry where it is used.
  it.each(["easy", "openclaw"])(
    "verifies a signed webhook whose old-compiled declaration carries a %s ref",
    async (provider) => {
      const body = Buffer.from("payload");
      const secret = Buffer.from("webhook-secret");
      const signature = createHmac("sha256", secret).update(body).digest("hex");
      const resolve = vi.fn(async () => secret);
      const declaration = {
        signingSecretRef: { source: "vault", provider, id: "item-1" },
        signingHeader: "x-signature",
      };
      const compiled = JSON.stringify(declaration);

      await expect(
        verifyHmacIfConfigured(subscription(declaration), body, { "x-signature": signature }, resolve),
      ).resolves.toEqual({ ok: true });

      expect(resolve).toHaveBeenCalledWith(
        expect.objectContaining({ flowName: "signed-flow" }),
        { source: "vault", provider: "player-one", id: "item-1" },
      );
      // Read, never rewritten: the declaration the trigger id hashes is untouched.
      expect(JSON.stringify(declaration)).toBe(compiled);
    },
  );

  it("still refuses an old-provider ref with a wrong signature", async () => {
    const resolve = vi.fn(async () => Buffer.from("webhook-secret"));
    await expect(
      verifyHmacIfConfigured(
        subscription({
          signingSecretRef: { source: "vault", provider: "easy", id: "item-1" },
          signingHeader: "x-signature",
        }),
        Buffer.from("payload"),
        { "x-signature": "0".repeat(64) },
        resolve,
      ),
    ).resolves.toMatchObject({ ok: false });
  });

  it("does not take an operator's env ref aliased 'easy' for a vault ref", async () => {
    // Only a native vault ref is renamed; an env ref's provider is an alias.
    const resolve = vi.fn();
    await expect(
      verifyHmacIfConfigured(
        subscription({ signingSecretRef: { source: "env", provider: "easy", id: "WEBHOOK_SECRET" } }),
        Buffer.from("payload"),
        {},
        resolve,
      ),
    ).resolves.toEqual({ ok: false, reason: "signingSecretRef is invalid" });
    expect(resolve).not.toHaveBeenCalled();
  });

  it("fails closed for legacy ENV signing even when the variable still exists", async () => {
    process.env.LEGACY_WEBHOOK_SECRET = "must-not-be-read";
    const resolve = vi.fn();
    try {
      await expect(
        verifyHmacIfConfigured(
          subscription({ signingSecretEnv: "LEGACY_WEBHOOK_SECRET" }),
          Buffer.from("payload"),
          {},
          resolve,
        ),
      ).resolves.toEqual({
        ok: false,
        reason: "legacy signingSecretEnv requires heal-vault-migration",
      });
      expect(resolve).not.toHaveBeenCalled();
    } finally {
      delete process.env.LEGACY_WEBHOOK_SECRET;
    }
  });

  it("warns with the flow, item id, and webhook approval steps when Vault denies the signing secret", async () => {
    const warn = vi.fn();
    const denied = Object.assign(new Error("Vault access denied"), {
      name: "VaultAccessDeniedError",
      reason: "policy_denied",
    });
    const resolve = vi.fn(async () => {
      throw denied;
    });

    await expect(
      verifyHmacIfConfigured(
        subscription({
          name: "github-hook",
          signingSecretRef: { source: "vault", provider: "player-one", id: "item-1" },
          signingHeader: "x-signature",
        }),
        Buffer.from("payload"),
        { "x-signature": "0".repeat(64) },
        resolve,
        { warn },
      ),
    ).resolves.toEqual({
      ok: false,
      reason: "hmac_verification_unavailable_sha256",
    });

    expect(warn).toHaveBeenCalledTimes(1);
    const logged = String(warn.mock.calls[0]?.[0] ?? "");
    expect(logged).toContain("signed-flow");
    expect(logged).toContain("item-1");
    expect(logged).toContain("flow-webhook:workspace-test:signed-flow:github-hook");
    expect(logged).toContain("Vault requests or the Inbox");
  });

  it("omits the approval hint when HMAC verification fails for a non-denial error", async () => {
    const warn = vi.fn();
    const resolve = vi.fn(async () => {
      throw new Error("Vault is locked");
    });

    await expect(
      verifyHmacIfConfigured(
        subscription({
          name: "github-hook",
          signingSecretRef: { source: "vault", provider: "player-one", id: "item-1" },
          signingHeader: "x-signature",
        }),
        Buffer.from("payload"),
        { "x-signature": "0".repeat(64) },
        resolve,
        { warn },
      ),
    ).resolves.toEqual({
      ok: false,
      reason: "hmac_verification_unavailable_sha256",
    });

    expect(warn).toHaveBeenCalledTimes(1);
    const logged = String(warn.mock.calls[0]?.[0] ?? "");
    expect(logged).toContain("signed-flow");
    expect(logged).toContain("item-1");
    expect(logged).not.toContain("Vault requests or the Inbox");
  });
});
