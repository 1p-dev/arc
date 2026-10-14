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
});
