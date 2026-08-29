import { describe, expect, it } from "vitest";
import {
  assessChannelDeliveryReadiness,
  assessChannelReadiness,
  assessWebhookReadiness,
  finaliseFlowReadinessReport,
  type ChannelReadinessSnapshot,
  type WebhookReadinessSnapshot,
} from "../../easyclaw/src/flowdown/ingress/readiness.js";

const now = Date.parse("2026-07-30T12:00:00.000Z");

function channelSnapshot(
  overrides: Partial<ChannelReadinessSnapshot> = {},
): ChannelReadinessSnapshot {
  return {
    id: "inbound-email",
    channel: "email",
    provider: { id: "channel-message-email-primary", state: "active", hasError: false },
    account: {
      exists: true,
      enabled: true,
      configured: true,
      running: true,
      connected: true,
      healthState: "healthy",
      hasError: false,
      lastInboundAt: now - 1_000,
    },
    admission: {
      decision: "allow",
      checks: [
        {
          code: "email_sender_allowed",
          status: "pass",
          evidence: {
            senderCount: 1,
            allowlistEntryCount: 2,
            unsafeIdentity: "sender@example.com",
          },
        },
      ],
    },
    triggers: [
      {
        id: "trigger-1",
        state: "active",
        compatible: true,
        fireCount: 0,
        hasRun: false,
        hasError: false,
      },
    ],
    diagnostics: [],
    requireRecentEvidence: false,
    evidenceSince: now - 60_000,
    ...overrides,
  };
}

function webhookSnapshot(
  overrides: Partial<WebhookReadinessSnapshot> = {},
): WebhookReadinessSnapshot {
  return {
    id: "github-webhook",
    providerRequested: false,
    publicUrlPresent: true,
    subscription: {
      exists: true,
      active: true,
      activatable: true,
      compatible: true,
      fireCount: 0,
      hasError: false,
      authMode: "hmac",
      hasSecretRef: true,
    },
    requiredAuth: "hmac",
    eventScope: "compatible",
    diagnostics: [],
    requireRecentEvidence: false,
    evidenceSince: now - 60_000,
    ...overrides,
  };
}

describe("Flowdown ingress readiness", () => {
  it("blocks an outbound route that names a channel account which does not exist", () => {
    const missing = assessChannelDeliveryReadiness({
      id: "operator-whatsapp",
      channel: "whatsapp",
      accountId: "main",
    });
    const ready = assessChannelDeliveryReadiness({
      id: "operator-whatsapp",
      channel: "whatsapp",
      accountId: "default",
      account: {
        exists: true,
        enabled: true,
        configured: true,
        running: true,
        connected: true,
        healthState: "healthy",
        hasError: false,
      },
    });

    expect(missing).toMatchObject({
      status: "blocked",
      readyForBuild: false,
      readyForActivation: false,
    });
    expect(missing.checks).toContainEqual(expect.objectContaining({
      code: "delivery_account_missing",
      status: "block",
    }));
    expect(ready).toMatchObject({
      status: "ready",
      readyForBuild: true,
      readyForActivation: false,
    });
  });

  it("passes healthy static channel checks without claiming live proof", () => {
    const result = assessChannelReadiness(channelSnapshot({ triggers: [] }), "prebuild");

    expect(result.status).toBe("ready");
    expect(result.readyForBuild).toBe(true);
    expect(result.readyForActivation).toBe(false);
    expect(result.checks.find((check) => check.code === "flow_trigger_exists")).toMatchObject({
      status: "pending",
      required: false,
    });
    expect(result.checks.some((check) => check.status === "block")).toBe(false);
    expect(result.checks.find((check) => check.code === "channel_live_evidence")).toMatchObject({
      status: "pending",
      required: false,
    });
    expect(JSON.stringify(result)).not.toContain("sender@example.com");
  });

  it("blocks disabled accounts and adapter-owned sender denials", () => {
    const result = assessChannelReadiness(
      channelSnapshot({
        account: {
          exists: true,
          enabled: false,
          configured: true,
          running: false,
          connected: false,
          hasError: false,
        },
        admission: {
          decision: "deny",
          checks: [{ code: "email_sender_disallowed", status: "block" }],
        },
      }),
      "prebuild",
    );

    expect(result.status).toBe("blocked");
    expect(result.checks.map((check) => check.code)).toEqual(
      expect.arrayContaining(["channel_account_enabled", "email_sender_disallowed"]),
    );
  });

  it("allows a disabled prebuild but blocks activation when a channel lacks admission semantics", () => {
    const prebuild = assessChannelReadiness(channelSnapshot({ admission: undefined }), "prebuild");
    const activation = assessChannelReadiness(
      channelSnapshot({ admission: undefined }),
      "activation",
    );

    expect(prebuild.readyForBuild).toBe(true);
    expect(prebuild.checks.find((check) => check.code === "channel_admission_unavailable"))
      .toMatchObject({ status: "unknown", required: false });
    expect(activation.status).toBe("blocked");
    expect(activation.readyForActivation).toBe(false);
    expect(activation.checks.find((check) => check.code === "channel_admission_unavailable"))
      .toMatchObject({ status: "unknown", required: true });
  });

  it("blocks trigger/account incompatibility", () => {
    const result = assessChannelReadiness(
      channelSnapshot({
        triggers: [
          {
            id: "trigger-1",
            state: "active",
            compatible: false,
            fireCount: 0,
            hasRun: false,
            hasError: false,
          },
        ],
      }),
      "activation",
    );

    expect(result.status).toBe("blocked");
    expect(result.checks.find((check) => check.code === "flow_trigger_compatible")?.status).toBe(
      "block",
    );
  });

  it("accepts a compatible disabled trigger for activation", () => {
    const result = assessChannelReadiness(
      channelSnapshot({
        triggers: [
          {
            id: "trigger-1",
            state: "disabled",
            compatible: true,
            fireCount: 0,
            hasRun: false,
            hasError: false,
          },
        ],
      }),
      "activation",
    );

    expect(result.status).toBe("ready");
    expect(result.readyForActivation).toBe(true);
    expect(result.liveProofSatisfied).toBe(false);
    expect(result.readyForLive).toBe(false);
    expect(result.checks.find((check) => check.code === "flow_trigger_activatable")?.status).toBe(
      "pass",
    );
  });

  it("does not treat a recent test-fire counter as real ingress proof", () => {
    const pending = assessChannelReadiness(
      channelSnapshot({
        requireRecentEvidence: true,
        triggers: [
          {
            id: "trigger-1",
            state: "active",
            compatible: true,
            fireCount: 1,
            lastFiredAt: now - 1_000,
            hasRun: true,
            hasError: false,
          },
        ],
        diagnostics: [],
      }),
      "activation",
    );
    const ready = assessChannelReadiness(
      channelSnapshot({
        requireRecentEvidence: true,
        diagnostics: [{ code: "flow_trigger_natural_fired", count: 1, latestAt: now - 1_000 }],
      }),
      "activation",
    );

    expect(pending.status).toBe("pending_live_proof");
    expect(pending.readyForBuild).toBe(true);
    expect(pending.readyForActivation).toBe(true);
    expect(pending.liveProofRequired).toBe(true);
    expect(pending.liveProofSatisfied).toBe(false);
    expect(pending.readyForLive).toBe(false);
    expect(ready.status).toBe("ready");
    expect(ready.readyForActivation).toBe(true);
    expect(ready.liveProofSatisfied).toBe(true);
    expect(ready.readyForLive).toBe(true);
  });

  it("keeps external webhook registration unknown for static checks and blocks scope mismatches", () => {
    const staticResult = assessWebhookReadiness(
      webhookSnapshot({
        subscription: {
          exists: false,
          active: false,
          activatable: false,
          compatible: false,
          fireCount: 0,
          hasError: false,
          hasSecretRef: false,
        },
        eventScope: "mismatch",
      }),
      "prebuild",
    );
    const mismatch = assessWebhookReadiness(
      webhookSnapshot({ eventScope: "mismatch" }),
      "activation",
    );

    expect(staticResult.status).toBe("ready");
    expect(staticResult.readyForBuild).toBe(true);
    expect(staticResult.readyForActivation).toBe(false);
    expect(staticResult.checks.some((check) => check.status === "block")).toBe(false);
    expect(
      staticResult.checks.find((check) => check.code === "webhook_external_registration"),
    ).toMatchObject({ status: "unknown", required: false });
    expect(mismatch.status).toBe("blocked");
  });

  it("requires a recent real webhook delivery when live proof is requested", () => {
    const pending = assessWebhookReadiness(
      webhookSnapshot({ requireRecentEvidence: true }),
      "activation",
    );
    const ready = assessWebhookReadiness(
      webhookSnapshot({
        requireRecentEvidence: true,
        diagnostics: [{ code: "webhook_natural_fired", count: 1, latestAt: now - 1_000 }],
      }),
      "activation",
    );

    expect(pending.status).toBe("pending_live_proof");
    expect(pending.readyForActivation).toBe(true);
    expect(pending.readyForLive).toBe(false);
    expect(ready.status).toBe("ready");
    expect(ready.readyForLive).toBe(true);
  });

  it("produces a stable digest independent of report generation time", () => {
    const ingress = [assessChannelReadiness(channelSnapshot())];
    const first = finaliseFlowReadinessReport({
      phase: "prebuild",
      flowName: "Example",
      sourceHash: "abc123",
      ingress,
      generatedAt: "2026-07-30T12:00:00.000Z",
    });
    const second = finaliseFlowReadinessReport({
      phase: "prebuild",
      flowName: "Example",
      sourceHash: "abc123",
      ingress,
      generatedAt: "2026-07-30T12:05:00.000Z",
    });

    expect(first.digest).toBe(second.digest);
    expect(first.reportId).toBe(first.digest);
    expect(first.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(first.readyForBuild).toBe(true);
    expect(first.readyForActivation).toBe(false);
    expect(first.readyForLive).toBe(false);
  });
});
