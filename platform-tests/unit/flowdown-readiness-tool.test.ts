import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import {
  createProject,
  flowProjectEntityId,
  linkEntity,
  unlinkEntity,
} from "player-one/plugin-sdk/projects";
import type { FlowProvider } from "../../runtime/src/flowdown/store/provider-registry.js";
import type { FlowTriggerSubscription } from "../../runtime/src/flowdown/store/trigger-registry.js";
import {
  clampFlowdownEvidenceSince,
  createFlowdownCheckReadinessTool,
  isPublicCallbackUrl,
  summariseGatewayDiagnostics,
  webhookEventScope,
  type FlowdownReadinessDependencies,
} from "../../runtime/src/agents/tools/flowdown/flowdown-check-readiness.js";

let dbRoot: string;

beforeEach(() => {
  dbRoot = mkdtempSync(nodePath.join(tmpdir(), "flowdown-readiness-db-"));
  setPlayerOneDbPathForTests(nodePath.join(dbRoot, "1p.db"));
  setDbPathForTests(nodePath.join(dbRoot, "orchestration.db"));
});

afterEach(() => {
  closeDb();
  closePlayerOneDb();
  setDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  rmSync(dbRoot, { recursive: true, force: true });
});

// `webhookEventScope` reads the declaration only, but a subscription is a whole
// registry row: built here in full so a new required field is caught rather than
// cast away, and every field but the declaration is the same for both rows.
function subscription(declaration: Record<string, unknown>): FlowTriggerSubscription {
  return {
    id: "trigger-1",
    subscriptionId: "sub-1",
    flowName: "readiness",
    flowPath: "/tmp/readiness/FLOW.md",
    workspaceId: "ws_test",
    type: "webhook",
    state: "active",
    declaration,
    registeredAt: 0,
    fireCount: 0,
    nextFireAt: null,
  };
}

describe("flowdown_check_readiness tool", () => {
  it("requires webhook subscriptions to cover every expected event type", () => {
    const pushOnly = subscription({ filter: { eventTypes: ["push"] } });

    expect(webhookEventScope([pushOnly], ["push", "pull_request"])).toBe("mismatch");
    expect(webhookEventScope([
      pushOnly,
      subscription({ eventTypes: ["pull_request"] }),
    ], ["push", "pull_request"])).toBe("compatible");
  });

  it("does not classify private or local callback URLs as public", () => {
    expect(isPublicCallbackUrl("https://10.0.0.1/hooks/github")).toBe(false);
    expect(isPublicCallbackUrl("https://169.254.169.254/hooks/github")).toBe(false);
    expect(isPublicCallbackUrl("https://gateway.local/hooks/github")).toBe(false);
    expect(isPublicCallbackUrl("https://[fc00::1]/hooks/github")).toBe(false);
    expect(isPublicCallbackUrl("https://[::ffff:a00:1]/hooks/github")).toBe(false);
    expect(isPublicCallbackUrl("https://8.8.8.8/hooks/github")).toBe(true);
    expect(isPublicCallbackUrl("https://hooks.example.com/github")).toBe(true);
  });

  it("does not let an ancient evidenceSince request certify an old ingress event", () => {
    const now = Date.parse("2026-07-30T12:00:00.000Z");
    const expectation = {
      id: "github-mail",
      kind: "channel" as const,
      channel: "email",
      accountId: "primary",
      senderIds: ["notifications@github.com"], // pii-ok: public GitHub notification sender.
    };
    const evidenceSince = clampFlowdownEvidenceSince({
      now,
      requestedSince: Date.parse("1970-01-01T00:00:00.000Z"),
    });
    const diagnostics = summariseGatewayDiagnostics(
      [
        JSON.stringify({
          time: now - 30 * 24 * 60 * 60_000,
          msg: "[flowdown] natural_ingress reason=message_received channel=email accountId=primary subscription=trigger-1 run=months-old-run",
        }),
      ],
      expectation,
      evidenceSince,
      { subscriptionIds: ["trigger-1"] },
    );

    expect(evidenceSince).toBe(now - 15 * 60_000);
    expect(diagnostics.map((entry) => entry.code)).not.toContain("flow_trigger_natural_fired");
  });

  it("accepts only attributable natural-ingress log evidence", () => {
    const now = Date.parse("2026-07-30T12:00:00.000Z");
    const expectation = {
      id: "github-mail",
      kind: "channel" as const,
      channel: "email",
      accountId: "primary",
      senderIds: ["notifications@github.com"], // pii-ok: public GitHub notification sender.
    };
    const syntheticOnly = summariseGatewayDiagnostics(
      [
        JSON.stringify({
          time: now - 1_000,
          msg: "[flowdown] message_received channel=email matched=1 fired=1",
        }),
      ],
      expectation,
      now - 60_000,
      { subscriptionIds: ["trigger-1"] },
    );
    const natural = summariseGatewayDiagnostics(
      [
        JSON.stringify({
          time: now - 1_000,
          msg: "[flowdown] natural_ingress reason=message_received channel=email accountId=primary subscription=trigger-1 run=run-1",
        }),
      ],
      expectation,
      now - 60_000,
      { subscriptionIds: ["trigger-1"] },
    );

    expect(syntheticOnly.map((entry) => entry.code)).not.toContain("flow_trigger_natural_fired");
    expect(natural).toContainEqual({
      code: "flow_trigger_natural_fired",
      count: 1,
      latestAt: now - 1_000,
    });
  });

  it("returns redacted evidence without treating a recent synthetic fire as live proof", async () => {
    const repoRoot = nodePath.resolve(process.cwd(), "..");
    const flowPath = nodePath.join(repoRoot, "runtime", "assets", "flowdown", "test", "bad-formatting", "FLOW.md");
    const sourceHash = createHash("sha256").update(readFileSync(flowPath, "utf8")).digest("hex");
    const sender = "notifications@github.com"; // pii-ok: public GitHub notification sender.
    const now = Date.parse("2026-07-30T12:00:00.000Z");
    const provider = {
      id: "channel-message-email-primary",
      state: "active",
      lastError: null,
    } as FlowProvider;
    const subscription = {
      id: "trigger-1",
      subscriptionId: "trigger-1",
      flowName: "bad-formatting",
      flowPath,
      workspaceId: "workspace-1",
      type: "event",
      state: "active",
      declaration: {
        eventType: "channel.message",
        filter: {
          source: "channel",
          channel: "email",
          accountId: "primary",
          from: [sender],
          messageType: "text",
        },
      },
      registeredAt: now - 60_000,
      fireCount: 1,
      lastFiredAt: now - 1_000,
      lastRunId: "synthetic-run",
      nextFireAt: null,
    } satisfies FlowTriggerSubscription;
    const readGateway = vi.fn<FlowdownReadinessDependencies["readGateway"]>(async () => ({
      lines: [
        JSON.stringify({
          time: now - 1_000,
          msg: "[flowdown] natural_ingress reason=message_received channel=email accountId=primary subscription=trigger-1 run=old-build-run",
        }),
        JSON.stringify({
          time: now - 100,
          msg: `[email-channel] pipeline outcome=reject stage=sender reason=sender not in allowFrom: ${sender} account=primary`,
        }),
      ],
      channelStatus: {
        channelAccounts: {
          email: [
            {
              accountId: "primary",
              enabled: true,
              configured: true,
              running: true,
              connected: true,
              healthState: "healthy",
            },
          ],
          whatsapp: [
            {
              accountId: "default",
              enabled: true,
              configured: true,
              running: true,
              connected: true,
              healthState: "healthy",
            },
          ],
        },
      },
      admissions: new Map([
        [
          "github-mail",
          {
            decision: "allow" as const,
            checks: [
              {
                code: "email_sender_allowed",
                status: "pass" as const,
                evidence: { senderCount: 1, unsafeIdentity: sender },
              },
            ],
          },
        ],
      ]),
    }));
    const recordIssuedReport = vi.fn<FlowdownReadinessDependencies["recordIssuedReport"]>();
    const executionProject = createProject({ name: "Readiness execution" });
    linkEntity(
      "flow",
      flowProjectEntityId("workspace-1", "bad-formatting"),
      executionProject.id,
    );
    const dependencies: FlowdownReadinessDependencies = {
      now: () => now,
      reconcileProviders: vi.fn(),
      getProvider: () => provider,
      getSubscriptions: async () => [subscription],
      getLatestAcceptedBuild: () => ({
        id: "flow_build_current",
        workspaceId: "workspace-1",
        flowName: "bad-formatting",
        acceptedAt: new Date(now - 500).toISOString(),
        createdAt: new Date(now - 1_000).toISOString(),
        sourceHash,
        flowPath,
        artifactAvailable: true,
        executionProjectId: executionProject.id,
      }),
      recordIssuedReport,
      readGateway,
    };
    const tool = createFlowdownCheckReadinessTool(repoRoot, {}, dependencies);

    const result = await tool.execute("call-1", {
      path: flowPath,
      phase: "activation",
      requireRecentEvidence: true,
      ingress: [
        {
          id: "github-mail",
          kind: "channel",
          channel: "email",
          accountId: "primary",
          senderId: sender,
          messageType: "text",
        },
      ],
      delivery: [
        {
          id: "operator-whatsapp",
          channel: "whatsapp",
        },
      ],
    });
    const text = result.content[0]?.text ?? "";
    const report = JSON.parse(text) as Record<string, unknown>;
    const firstIngress = (report.ingress as Array<Record<string, unknown>>)[0];
    const diagnosticCheck = (firstIngress?.checks as Array<Record<string, unknown>>).find(
      (check) => check.code === "gateway_diagnostics_checked",
    );

    expect(report.phase).toBe("activation");
    expect(report.status).toBe("pending_live_proof");
    expect(report.readyForBuild).toBe(true);
    expect(report.readyForActivation).toBe(true);
    expect(report.liveProofRequired).toBe(true);
    expect(report.liveProofSatisfied).toBe(false);
    expect(report.readyForLive).toBe(false);
    expect(report.reportId).toEqual(expect.stringMatching(/^[a-f0-9]{64}$/));
    expect(report.ingressContractDigest).toEqual(expect.stringMatching(/^[a-f0-9]{64}$/));
    expect(report.buildId).toBe("flow_build_current");
    expect(report.delivery).toEqual([
      expect.objectContaining({
        id: "operator-whatsapp",
        channel: "whatsapp",
        accountId: "default",
        status: "ready",
        readyForActivation: true,
      }),
    ]);
    expect(readGateway).toHaveBeenCalledOnce();
    expect(recordIssuedReport).toHaveBeenCalledWith(expect.objectContaining({
      phase: "activation",
      readyForActivation: true,
      buildId: "flow_build_current",
      reportId: report.reportId,
      sourceHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      ingressContractDigest: report.ingressContractDigest,
      flowPath,
      generatedAt: report.generatedAt,
    }));
    expect(text).not.toContain(sender);
    expect(text).toContain("gateway_diagnostics_checked");
    expect(text).toContain("email_sender_allowed");
    expect(text).toContain("execution_project_bound");
    expect(diagnosticCheck?.evidence).toMatchObject({ evidenceCount: 1, rejectionCount: 1 });

    unlinkEntity(
      "flow",
      flowProjectEntityId("workspace-1", "bad-formatting"),
      executionProject.id,
    );
    const staleBindingResult = await tool.execute("call-2", {
      path: flowPath,
      phase: "activation",
      ingress: [{
        id: "github-mail",
        kind: "channel",
        channel: "email",
        accountId: "primary",
        senderId: sender,
        messageType: "text",
      }],
    });
    const staleBindingReport = JSON.parse(
      staleBindingResult.content[0]?.text ?? "",
    ) as Record<string, unknown>;
    expect(staleBindingReport.readyForActivation).toBe(false);
    expect(staleBindingReport.buildId).toBeNull();
    expect(staleBindingResult.content[0]?.text).toContain("flow_not_linked");
  });

  it("uses the accepted run record as durable natural-ingress proof", async () => {
    const repoRoot = nodePath.resolve(process.cwd(), "..");
    const flowPath = nodePath.join(repoRoot, "runtime", "assets", "flowdown", "test", "bad-formatting", "FLOW.md");
    const sourceHash = createHash("sha256").update(readFileSync(flowPath, "utf8")).digest("hex");
    const sender = "notifications@github.com"; // pii-ok: public GitHub notification sender.
    const now = Date.parse("2026-07-31T16:06:30.000Z");
    const buildId = "flow_build_current";
    const subscription = {
      id: "trigger-1",
      subscriptionId: "trigger-1",
      flowName: "bad-formatting",
      flowPath,
      workspaceId: "workspace-1",
      type: "event",
      state: "active",
      declaration: {
        eventType: "channel.message",
        filter: {
          source: "channel",
          channel: "email",
          accountId: "primary",
          from: [sender],
          messageType: "text",
        },
      },
      registeredAt: now - 60_000,
      fireCount: 1,
      lastFiredAt: now - 1_000,
      lastRunId: "natural-run",
      nextFireAt: null,
    } satisfies FlowTriggerSubscription;
    const executionProject = createProject({ name: "Durable readiness execution" });
    linkEntity(
      "flow",
      flowProjectEntityId("workspace-1", "bad-formatting"),
      executionProject.id,
    );
    let runReason = "message_received";
    const dependencies: FlowdownReadinessDependencies = {
      now: () => now,
      reconcileProviders: vi.fn(),
      getProvider: () => ({
        id: "channel-message-email-primary",
        state: "active",
        lastError: null,
      } as FlowProvider),
      getSubscriptions: async () => [subscription],
      getLatestAcceptedBuild: () => ({
        id: buildId,
        workspaceId: "workspace-1",
        flowName: "bad-formatting",
        acceptedAt: new Date(now - 5_000).toISOString(),
        createdAt: new Date(now - 10_000).toISOString(),
        sourceHash,
        flowPath,
        artifactAvailable: true,
        executionProjectId: executionProject.id,
      }),
      getRuns: () => [{
        id: "natural-run",
        flowName: "bad-formatting",
        workspaceId: "workspace-1",
        buildId,
        startedAt: new Date(now - 1_000).toISOString(),
        inputs: { trigger: { reason: runReason } },
        triggeredBy: { kind: "trigger", ref: "trigger-1" },
      }],
      recordIssuedReport: vi.fn(),
      readGateway: async () => ({
        lines: [],
        channelStatus: {
          channelAccounts: {
            email: [{
              accountId: "primary",
              enabled: true,
              configured: true,
              running: true,
              connected: true,
              healthState: "healthy",
            }],
          },
        },
        admissions: new Map([[
          "github-mail",
          {
            decision: "allow" as const,
            checks: [{ code: "email_sender_allowed", status: "pass" as const }],
          },
        ]]),
      }),
    };
    const tool = createFlowdownCheckReadinessTool(repoRoot, {}, dependencies);
    const input = {
      path: flowPath,
      phase: "activation",
      requireRecentEvidence: true,
      ingress: [{
        id: "github-mail",
        kind: "channel",
        channel: "email",
        accountId: "primary",
        senderId: sender,
        messageType: "text",
      }],
    };

    const naturalResult = await tool.execute("natural", input);
    const naturalReport = JSON.parse(naturalResult.content[0]?.text ?? "") as Record<string, unknown>;
    const naturalIngress = (naturalReport.ingress as Array<Record<string, unknown>>)[0];
    const naturalEvidence = ((naturalIngress?.checks ?? []) as Array<Record<string, unknown>>).find(
      (check) => check.code === "channel_live_evidence",
    );
    expect(naturalReport.status).toBe("ready");
    expect(naturalReport.liveProofSatisfied).toBe(true);
    expect(naturalReport.readyForLive).toBe(true);
    expect(naturalEvidence?.evidence).toMatchObject({
      recentNaturalTriggerFire: true,
      durableNaturalRun: true,
    });

    runReason = "test_fire";
    const syntheticResult = await tool.execute("synthetic", input);
    const syntheticReport = JSON.parse(
      syntheticResult.content[0]?.text ?? "",
    ) as Record<string, unknown>;
    expect(syntheticReport.status).toBe("pending_live_proof");
    expect(syntheticReport.liveProofSatisfied).toBe(false);
    expect(syntheticReport.readyForLive).toBe(false);
  });
});
