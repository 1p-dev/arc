import { createHash } from "node:crypto";
import nodeFs from "node:fs";
import { isIP } from "node:net";
import nodePath from "node:path";
import { isSamePath } from "../../../canon/paths.js";
import { checkFlowExecutionProjectBinding } from "../../../flowdown/builds/execution-project.js";
import {
  deriveIssuedFlowReadinessReportId,
  saveIssuedFlowReadinessReport,
  type IssuedFlowReadinessReport,
} from "../../../flowdown/builds/readiness-registry.js";
import { getLatestSuccessfulFlowBuild, type FlowBuild } from "../../../flowdown/builds/registry.js";
import { reconcileChannelProvidersOnce } from "../../../flowdown/ingress/channel-provider-reconciler.js";
import {
  digestFlowdownIngressContract,
  FlowdownIngressInputSchema,
  parseFlowdownIngressContract,
  type ChannelIngressExpectation,
  type FlowdownIngressExpectation as IngressExpectation,
  type WebhookIngressExpectation,
} from "../../../flowdown/ingress/contract.js";
import {
  assessChannelDeliveryReadiness,
  assessChannelReadiness,
  assessWebhookReadiness,
  finaliseFlowReadinessReport,
  type ChannelDeliveryReadinessSnapshot,
  type ChannelReadinessSnapshot,
  type FlowReadinessPhase,
  type ReadinessAccountSnapshot,
  type ReadinessAdmissionSnapshot,
  type ReadinessDiagnostic,
  type ReadinessProviderSnapshot,
  type ReadinessTriggerSnapshot,
  type WebhookReadinessSnapshot,
} from "../../../flowdown/ingress/readiness.js";
import {
  channelEventMatches,
  flowTriggerSubscriptionCoveredByIngressContract,
} from "../../../flowdown/ingress/trigger-matching.js";
import { parseFlow } from "../../../flowdown/lib/parser.js";
import { getAllFlowTriggerSubscriptions } from "../../../flowdown/list.js";
import { getFlowProvider, type FlowProvider } from "../../../flowdown/store/provider-registry.js";
import { listRuns as listFlowRuns } from "../../../flowdown/store/runs.js";
import type { FlowTriggerSubscription } from "../../../flowdown/store/trigger-registry.js";
import { withLoopbackGateway } from "../../../gateway/loopback/client.js";
import { resolveWorkspaceIdForLocalPathSync } from "../../../jobs/model/coordination-context.js";
import { textFromUnknown } from "../../../shared/unknown-text.js";
import type { WorkspaceCallerContext } from "../../../workspaces/access.js";
import { resolveAgentFlowPath } from "./flowdown-lint.js";

export type { ChannelIngressExpectation, WebhookIngressExpectation } from "../../../flowdown/ingress/contract.js";

type ChannelDeliveryExpectation = {
  id: string;
  channel: string;
  accountId: string;
};

type ChannelStatusPayload = {
  channelAccounts?: Record<string, Array<Record<string, unknown>>>;
};

type ChannelAdmissionPayload = {
  decision?: "allow" | "deny" | "unknown";
  checks?: Array<{
    code?: string;
    status?: "pass" | "block" | "unknown";
    evidence?: Record<string, string | number | boolean | null>;
  }>;
};

type WebhookListPayload = {
  publicUrl?: string | null;
  endpoints?: Array<Record<string, unknown>>;
};

export const FLOWDOWN_LIVE_PROOF_MAX_AGE_MS = 15 * 60_000;
const DEFAULT_CHANNEL_ACCOUNT_ID = "default";

export type GatewayReadinessSnapshot = {
  lines: string[];
  channelStatus?: ChannelStatusPayload;
  admissions: Map<string, ChannelAdmissionPayload | undefined>;
  webhooks?: WebhookListPayload;
};

export type NaturalIngressRunEvidence = {
  id: string;
  flowName: string;
  workspaceId: string;
  buildId?: string | null;
  startedAt: string;
  inputs: Record<string, unknown>;
  triggeredBy: unknown;
};

export type FlowdownReadinessDependencies = {
  now: () => number;
  reconcileProviders: () => void;
  getProvider: (providerId: string) => FlowProvider | null;
  getSubscriptions: (workspaceId?: string) => Promise<FlowTriggerSubscription[]>;
  getLatestAcceptedBuild?: (
    workspaceId: string,
    flowName: string,
  ) =>
    | Pick<
        FlowBuild,
        | "id"
        | "workspaceId"
        | "flowName"
        | "acceptedAt"
        | "createdAt"
        | "sourceHash"
        | "flowPath"
        | "artifactAvailable"
        | "executionProjectId"
      >
    | undefined;
  /** @deprecated Test seam retained while callers move to getLatestAcceptedBuild. */
  getLatestAcceptedAt?: (workspaceId: string, flowName: string) => number | undefined;
  getRuns?: (params: { workspaceId: string; flowName: string; limit: number }) => NaturalIngressRunEvidence[];
  recordIssuedReport: (report: Omit<IssuedFlowReadinessReport, "issuedAt">) => void;
  readGateway: (params: { ingress: IngressExpectation[]; probe: boolean }) => Promise<GatewayReadinessSnapshot>;
};

const defaultDependencies: FlowdownReadinessDependencies = {
  now: () => Date.now(),
  reconcileProviders: reconcileChannelProvidersOnce,
  getProvider: getFlowProvider,
  getSubscriptions: async (workspaceId) => getAllFlowTriggerSubscriptions({ workspaceId }),
  getLatestAcceptedBuild: (workspaceId, flowName) =>
    getLatestSuccessfulFlowBuild({ workspaceId, flowName }) ?? undefined,
  getRuns: (params) => listFlowRuns(params),
  recordIssuedReport: saveIssuedFlowReadinessReport,
  readGateway: readGatewayReadinessSnapshot,
};

export const FlowdownCheckReadinessInput = {
  type: "object",
  required: ["path", "ingress"],
  additionalProperties: false,
  properties: {
    path: {
      type: "string",
      description: "Path to the flow's FLOW.md file, relative to the workspace unless absolute.",
    },
    workspaceId: {
      type: "string",
      description: "Optional workspace id or slug used for path access and trigger lookup.",
    },
    phase: {
      enum: ["prebuild", "activation"],
      description:
        "Readiness gate to evaluate. Prebuild checks ingress provider, account and admission plus declared delivery accounts without requiring a registered route; activation rechecks delivery and also requires a compatible active or safely disabled ingress route. Defaults to prebuild.",
    },
    probe: {
      type: "boolean",
      description: "Run channel adapter health probes as part of channels.status. Defaults to false.",
    },
    requireRecentEvidence: {
      type: "boolean",
      description:
        "Require a real provider event to have crossed the trigger boundary. Missing evidence returns pending_live_proof.",
    },
    evidenceSince: {
      type: "string",
      description: "Earliest accepted live-evidence timestamp in ISO-8601 form. Defaults to 15 minutes ago.",
    },
    ingress: FlowdownIngressInputSchema,
    delivery: {
      type: "array",
      minItems: 1,
      maxItems: 100,
      description:
        "Exact outbound channel/account routes used by the flow. Omit only when the flow sends nothing externally. Use accountId 'default' when the contact row has no named account.",
      items: {
        type: "object",
        required: ["id", "channel"],
        additionalProperties: false,
        properties: {
          id: { type: "string" },
          channel: { type: "string" },
          accountId: {
            type: "string",
            description:
              "The exact contact-route account. Omit or pass 'default' only when the contact row has no named account.",
          },
        },
      },
    },
  },
};

export function createFlowdownCheckReadinessTool(
  workspaceDir: string,
  callerContext: WorkspaceCallerContext = {},
  dependencies: FlowdownReadinessDependencies = defaultDependencies,
) {
  return {
    name: "flowdown_check_readiness",
    label: "Flowdown Check Readiness",
    description:
      "Non-mutating phased Flowdown external-readiness preflight. Prebuild checks ingress provider, account and adapter-owned admission plus every declared outbound channel/account route. Activation rechecks those routes and requires compatible active or safely disabled ingress. readyForActivation means it is safe to enable; only readyForLive confirms attributable natural ingress. Trigger counters and test fires never satisfy live proof. It records only the issued redacted report needed for compile dispatch or activation, and never sends, enables, disables, registers or widens policy.",
    parameters: FlowdownCheckReadinessInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const rawPath = typeof params.path === "string" ? params.path.trim() : "";
      if (!rawPath) {
        return toolError("missing_path", "path is required");
      }

      let resolved: string;
      let workspaceRoot: string;
      try {
        const resolution = await resolveAgentFlowPath({
          rawPath,
          workspaceId: typeof params.workspaceId === "string" ? params.workspaceId : undefined,
          workspaceDir,
          context: callerContext,
        });
        resolved = resolution.resolved;
        workspaceRoot = resolution.workspaceRoot;
      } catch (error) {
        // The refusal carries its own code; the message is the sentence alone.
        return toolError("workspace_access_failed", (error as Error).message, (error as { code?: string }).code);
      }
      if (!nodeFs.existsSync(resolved)) {
        return toolError("not_found", "The selected FLOW.md file does not exist.");
      }

      const phase = parseReadinessPhase(params.phase);
      if (!phase) {
        return toolError("invalid_phase", "phase must be prebuild or activation");
      }

      let ingress: IngressExpectation[];
      try {
        ingress = parseFlowdownIngressContract(params.ingress);
      } catch (error) {
        return toolError("invalid_ingress", (error as Error).message);
      }
      const uniqueIds = new Set(ingress.map((entry) => entry.id));
      if (uniqueIds.size !== ingress.length) {
        return toolError("invalid_ingress", "ingress ids must be unique");
      }

      let delivery: ChannelDeliveryExpectation[];
      try {
        delivery = parseChannelDeliveryExpectations(params.delivery);
      } catch (error) {
        return toolError("invalid_delivery", (error as Error).message);
      }
      const uniqueDeliveryIds = new Set(delivery.map((entry) => entry.id));
      if (uniqueDeliveryIds.size !== delivery.length) {
        return toolError("invalid_delivery", "delivery ids must be unique");
      }

      const now = dependencies.now();
      let evidenceSince = now - 15 * 60_000;
      if (typeof params.evidenceSince === "string" && params.evidenceSince.trim()) {
        evidenceSince = Date.parse(params.evidenceSince);
        if (!Number.isFinite(evidenceSince)) {
          return toolError("invalid_evidence_since", "evidenceSince must be an ISO-8601 timestamp");
        }
      }
      const requireRecentEvidence = params.requireRecentEvidence === true;

      // evidenceSince is a caller preference, not authority to make old ingress
      // count as current proof. Keep the window inside a server-owned recent
      // maximum even when a caller supplies 1970 (or another ancient date).
      evidenceSince = clampFlowdownEvidenceSince({ now, requestedSince: evidenceSince });

      const content = nodeFs.readFileSync(resolved, "utf8");
      const parsed = parseFlow(content, nodePath.basename(resolved));
      const sourceHash = createHash("sha256").update(content).digest("hex");
      let workspaceId =
        resolveWorkspaceIdForLocalPathSync(workspaceRoot) ??
        (typeof params.workspaceId === "string" ? params.workspaceId.trim() : "");

      try {
        dependencies.reconcileProviders();
      } catch {
        // Missing provider rows are reported below. Readiness never mutates or
        // widens channel policy to compensate for a failed reconcile.
      }
      const [subscriptions, gateway] = await Promise.all([
        dependencies.getSubscriptions(typeof params.workspaceId === "string" ? params.workspaceId : undefined),
        dependencies.readGateway({ ingress, probe: params.probe === true }),
      ]);
      const flowSubscriptions = subscriptions.filter((subscription) => sameFlow(subscription, resolved));
      if (!workspaceId) {
        const subscriptionWorkspaceIds = [
          ...new Set(flowSubscriptions.map((subscription) => subscription.workspaceId)),
        ];
        if (subscriptionWorkspaceIds.length === 1) {
          workspaceId = subscriptionWorkspaceIds[0] ?? "";
        }
      }
      const flowName = parsed.name || nodePath.basename(nodePath.dirname(resolved));
      const acceptedBuild = workspaceId ? dependencies.getLatestAcceptedBuild?.(workspaceId, flowName) : undefined;
      // Trigger ids are stable across accepted rebuilds. Natural-ingress logs
      // from the previous artifact must not certify the replacement, so bind
      // the evidence window to the latest accepted build as well as the
      // caller's requested time window.
      const buildEvidenceFloor =
        timestampValue(acceptedBuild?.acceptedAt ?? acceptedBuild?.createdAt) ??
        Math.max(
          0,
          ...[...new Set(flowSubscriptions.map((subscription) => subscription.workspaceId))].map(
            (subscriptionWorkspaceId) => dependencies.getLatestAcceptedAt?.(subscriptionWorkspaceId, flowName) ?? 0,
          ),
        );
      evidenceSince = clampFlowdownEvidenceSince({
        now,
        requestedSince: evidenceSince,
        acceptedAt: buildEvidenceFloor,
      });

      let ingressResults = ingress.map((expectation) =>
        expectation.kind === "channel"
          ? assessChannelReadiness(
              buildChannelSnapshot({
                expectation,
                provider: dependencies.getProvider(channelProviderId(expectation)),
                subscriptions: flowSubscriptions,
                gateway,
                requireRecentEvidence,
                evidenceSince,
                acceptedBuildId: acceptedBuild?.id,
                getRuns: dependencies.getRuns,
              }),
              phase,
            )
          : assessWebhookReadiness(
              buildWebhookSnapshot({
                expectation,
                provider: expectation.providerId ? dependencies.getProvider(expectation.providerId) : null,
                subscriptions: flowSubscriptions,
                gateway,
                requireRecentEvidence,
                evidenceSince,
                acceptedBuildId: acceptedBuild?.id,
                getRuns: dependencies.getRuns,
              }),
              phase,
            ),
      );
      const deliveryResults = delivery.map((expectation) =>
        assessChannelDeliveryReadiness(buildChannelDeliverySnapshot({ expectation, gateway }), phase),
      );

      const currentActivationBuild =
        phase === "activation" &&
        acceptedBuild &&
        acceptedBuild.artifactAvailable &&
        acceptedBuild.sourceHash === sourceHash &&
        sameCanonicalPath(acceptedBuild.flowPath, resolved)
          ? acceptedBuild
          : undefined;
      const executionProjectBinding = currentActivationBuild
        ? checkFlowExecutionProjectBinding(currentActivationBuild)
        : null;
      const activationBuild = executionProjectBinding?.ok ? currentActivationBuild : undefined;
      if (phase === "activation") {
        ingressResults = ingressResults.map((entry) => ({
          ...entry,
          status: activationBuild ? entry.status : "blocked",
          readyForActivation: Boolean(activationBuild) && entry.readyForActivation,
          readyForLive: Boolean(activationBuild) && entry.readyForLive,
          checks: [
            ...entry.checks,
            {
              code: "accepted_build_current",
              status: currentActivationBuild ? "pass" : "block",
              required: true,
              message: currentActivationBuild
                ? "The activation report is bound to the current accepted build."
                : "No current accepted build matches this exact source and path.",
              evidence: { currentAcceptedBuild: Boolean(currentActivationBuild) },
            },
            {
              code: "execution_project_bound",
              status: executionProjectBinding?.ok ? "pass" : "block",
              required: true,
              message:
                executionProjectBinding?.message ?? "No current accepted build exists to provide an execution Project.",
              evidence: {
                projectId: executionProjectBinding?.projectId ?? null,
                bindingStatus: executionProjectBinding?.status ?? "missing_build",
              },
            },
          ],
        }));
      }

      const baseReport = finaliseFlowReadinessReport({
        phase,
        flowName,
        sourceHash,
        ingress: ingressResults,
        delivery: deliveryResults,
        generatedAt: new Date(now).toISOString(),
      });
      const ingressContractDigest = digestFlowdownIngressContract(ingress);
      const report = {
        ...baseReport,
        buildId: activationBuild?.id ?? null,
        reportId: deriveIssuedFlowReadinessReportId({
          reportDigest: baseReport.digest,
          sourceHash,
          ingressContractDigest,
          flowPath: resolved,
          workspaceId,
          generatedAt: baseReport.generatedAt,
          buildId: activationBuild?.id,
        }),
        ingressContractDigest,
      };
      try {
        dependencies.recordIssuedReport({
          version: 1,
          reportId: report.reportId,
          phase: report.phase,
          readyForBuild: report.readyForBuild,
          readyForActivation: report.readyForActivation,
          buildId: report.buildId,
          sourceHash: report.source.sourceHash,
          ingressContractDigest: report.ingressContractDigest,
          flowPath: resolved,
          workspaceId,
          generatedAt: report.generatedAt,
        });
      } catch {
        return toolError(
          "readiness_record_failed",
          "The readiness result could not be recorded, so it cannot authorise the requested next phase.",
        );
      }
      return { content: [{ type: "text", text: JSON.stringify(report, null, 2) }] };
    },
  };
}

function parseChannelDeliveryExpectations(value: unknown): ChannelDeliveryExpectation[] {
  if (value == null) {
    return [];
  }
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error("delivery must contain at least one entry when provided");
  }
  if (value.length > 100) {
    throw new Error("delivery accepts at most 100 entries");
  }
  return value.map((raw, index) => {
    if (!isPlainObject(raw)) {
      throw new Error(`delivery[${index}] must be an object`);
    }
    const id = stringValue(raw.id)?.trim();
    const channel = stringValue(raw.channel)?.trim().toLowerCase();
    const accountId = stringValue(raw.accountId)?.trim() || DEFAULT_CHANNEL_ACCOUNT_ID;
    if (!id) {
      throw new Error(`delivery[${index}].id is required`);
    }
    if (!channel) {
      throw new Error(`delivery[${index}].channel is required`);
    }
    return { id, channel, accountId };
  });
}

async function readGatewayReadinessSnapshot(params: {
  ingress: IngressExpectation[];
  probe: boolean;
}): Promise<GatewayReadinessSnapshot> {
  const empty = (): GatewayReadinessSnapshot => ({ lines: [], admissions: new Map() });
  try {
    return await withLoopbackGateway(async (client) => {
      const snapshot = empty();
      const logs = await safeRequest<{ lines?: string[] }>(client, "logs.tail", {
        limit: 1200,
        maxBytes: 300_000,
      });
      snapshot.lines = Array.isArray(logs?.lines) ? logs.lines : [];
      snapshot.channelStatus = await safeRequest<ChannelStatusPayload>(client, "channels.status", {
        probe: params.probe,
        timeoutMs: 10_000,
      });
      for (const expectation of params.ingress) {
        if (expectation.kind !== "channel") {
          continue;
        }
        const admission = await safeRequest<ChannelAdmissionPayload>(client, "channels.ingress.check", {
          channel: expectation.channel,
          accountId: expectation.accountId,
          senderIds: expectation.senderIds,
          conversationId: expectation.conversationId,
          messageType: expectation.messageType,
        });
        snapshot.admissions.set(expectation.id, admission);
      }
      if (params.ingress.some((entry) => entry.kind === "webhook")) {
        snapshot.webhooks = await safeRequest<WebhookListPayload>(client, "webhook.list", {});
      }
      return snapshot;
    });
  } catch {
    return empty();
  }
}

async function safeRequest<T>(
  client: { request<R>(method: string, params: Record<string, unknown>): Promise<R> },
  method: string,
  params: Record<string, unknown>,
): Promise<T | undefined> {
  try {
    return await client.request<T>(method, params);
  } catch {
    return undefined;
  }
}

function buildChannelSnapshot(params: {
  expectation: ChannelIngressExpectation;
  provider: FlowProvider | null;
  subscriptions: FlowTriggerSubscription[];
  gateway: GatewayReadinessSnapshot;
  requireRecentEvidence: boolean;
  evidenceSince: number;
  acceptedBuildId?: string;
  getRuns?: FlowdownReadinessDependencies["getRuns"];
}): ChannelReadinessSnapshot {
  const accountRows = params.gateway.channelStatus?.channelAccounts?.[params.expectation.channel];
  const accountRow = accountRows?.find((row) => row.accountId === params.expectation.accountId);
  const account = accountSnapshot(accountRow);
  const admission = admissionSnapshot(params.gateway.admissions.get(params.expectation.id));
  const messageFor = (senderId: string) => ({
    channel: params.expectation.channel,
    accountId: params.expectation.accountId,
    senderId,
    chatId: params.expectation.conversationId,
    conversationId: params.expectation.conversationId,
    messageType: params.expectation.messageType ?? "text",
    text: params.expectation.sampleText ?? "",
  });
  const triggers = params.subscriptions.map((subscription) => ({
    id: subscription.id,
    state: subscription.state,
    compatible: flowTriggerSubscriptionCoveredByIngressContract(subscription, params.expectation),
    fireCount: subscription.fireCount,
    lastFiredAt: subscription.lastFiredAt,
    hasRun: Boolean(subscription.lastRunId),
    hasError: Boolean(subscription.lastError),
  })) satisfies ReadinessTriggerSnapshot[];
  const compatibleSubscriptions = params.subscriptions.filter((subscription) =>
    flowTriggerSubscriptionCoveredByIngressContract(subscription, params.expectation),
  );
  return {
    id: params.expectation.id,
    channel: params.expectation.channel,
    provider: providerSnapshot(params.provider),
    account,
    admission,
    triggers,
    naturalIngressAt: latestDurableNaturalIngressAt({
      subscriptions: compatibleSubscriptions,
      acceptedBuildId: params.acceptedBuildId,
      evidenceSince: params.evidenceSince,
      getRuns: params.getRuns,
      naturalReasons: ["message_received"],
    }),
    triggerCoverageComplete: params.expectation.senderIds.every((senderId) =>
      params.subscriptions.some(
        (subscription) =>
          (subscription.state === "active" || subscription.state === "disabled") &&
          flowTriggerSubscriptionCoveredByIngressContract(subscription, params.expectation) &&
          channelEventMatches(subscription, messageFor(senderId)),
      ),
    ),
    diagnostics: summariseGatewayDiagnostics(params.gateway.lines, params.expectation, params.evidenceSince, {
      subscriptionIds: triggers.filter((trigger) => trigger.compatible).map((trigger) => trigger.id),
    }),
    requireRecentEvidence: params.requireRecentEvidence,
    evidenceSince: params.evidenceSince,
  };
}

function buildChannelDeliverySnapshot(params: {
  expectation: ChannelDeliveryExpectation;
  gateway: GatewayReadinessSnapshot;
}): ChannelDeliveryReadinessSnapshot {
  const accountRows = params.gateway.channelStatus?.channelAccounts?.[params.expectation.channel];
  const accountRow = accountRows?.find((row) => row.accountId === params.expectation.accountId);
  return {
    ...params.expectation,
    account: accountSnapshot(accountRow),
  };
}

function buildWebhookSnapshot(params: {
  expectation: WebhookIngressExpectation;
  provider: FlowProvider | null;
  subscriptions: FlowTriggerSubscription[];
  gateway: GatewayReadinessSnapshot;
  requireRecentEvidence: boolean;
  evidenceSince: number;
  acceptedBuildId?: string;
  getRuns?: FlowdownReadinessDependencies["getRuns"];
}): WebhookReadinessSnapshot {
  const candidates = params.subscriptions.filter(isWebhookSubscription);
  const compatible = candidates.filter((subscription) =>
    flowTriggerSubscriptionCoveredByIngressContract(subscription, params.expectation),
  );
  const active = compatible.filter((subscription) => subscription.state === "active");
  const activatable = compatible.filter(
    (subscription) => subscription.state === "active" || subscription.state === "disabled",
  );
  const evidenceSubscription = active
    .slice()
    .toSorted((left, right) => (right.lastFiredAt ?? 0) - (left.lastFiredAt ?? 0))[0];
  const endpoints = Array.isArray(params.gateway.webhooks?.endpoints) ? params.gateway.webhooks.endpoints : [];
  const endpoint = endpoints.find((row) => row.name === params.expectation.name && row.enabled !== false);
  const endpointAuth = isPlainObject(endpoint?.auth) ? endpoint.auth : {};
  const declaration = compatible[0]?.declaration ?? {};
  const authMode = parseAuthMode(endpointAuth.mode) ?? inferredWebhookAuthMode(declaration);
  const hasSecretRef = Boolean(stringValue(endpointAuth.secretRef) || declaration.signingSecretRef);
  return {
    id: params.expectation.id,
    providerRequested: Boolean(params.expectation.providerId),
    provider: providerSnapshot(params.provider),
    publicUrlPresent: isPublicCallbackUrl(params.gateway.webhooks?.publicUrl),
    subscription: {
      exists: candidates.length > 0,
      active: active.length > 0,
      activatable: activatable.length > 0,
      compatible: compatible.length > 0,
      fireCount: evidenceSubscription?.fireCount ?? 0,
      lastFiredAt: evidenceSubscription?.lastFiredAt,
      hasError: compatible.some((subscription) => Boolean(subscription.lastError)) || Boolean(endpoint?.lastError),
      authMode,
      hasSecretRef,
    },
    requiredAuth: params.expectation.requireAuth,
    eventScope: webhookEventScope(compatible, params.expectation.expectedEventTypes),
    naturalIngressAt: latestDurableNaturalIngressAt({
      subscriptions: compatible,
      acceptedBuildId: params.acceptedBuildId,
      evidenceSince: params.evidenceSince,
      getRuns: params.getRuns,
      naturalReasons: ["webhook_received"],
    }),
    diagnostics: summariseGatewayDiagnostics(params.gateway.lines, params.expectation, params.evidenceSince, {
      subscriptionIds: compatible.map((subscription) => subscription.id),
    }),
    requireRecentEvidence: params.requireRecentEvidence,
    evidenceSince: params.evidenceSince,
  };
}

function latestDurableNaturalIngressAt(params: {
  subscriptions: FlowTriggerSubscription[];
  acceptedBuildId?: string;
  evidenceSince: number;
  getRuns?: FlowdownReadinessDependencies["getRuns"];
  naturalReasons: readonly string[];
}): number | undefined {
  if (!params.acceptedBuildId || !params.getRuns || params.subscriptions.length === 0) {
    return undefined;
  }
  let latestAt: number | undefined;
  const firstSubscription = params.subscriptions[0];
  const subscriptionIds = new Set(params.subscriptions.map((entry) => entry.id));
  const runs = params.getRuns({
    workspaceId: firstSubscription.workspaceId,
    flowName: firstSubscription.flowName,
    limit: 100,
  });
  for (const run of runs) {
    if (run.buildId !== params.acceptedBuildId) {
      continue;
    }
    const triggeredBy = isPlainObject(run.triggeredBy) ? run.triggeredBy : {};
    if (triggeredBy.kind !== "trigger" || !subscriptionIds.has(textFromUnknown(triggeredBy.ref ?? ""))) {
      continue;
    }
    const trigger = isPlainObject(run.inputs.trigger) ? run.inputs.trigger : {};
    if (!params.naturalReasons.includes(stringValue(trigger.reason) ?? "")) {
      continue;
    }
    const startedAt = timestampValue(run.startedAt);
    if (!startedAt || startedAt < params.evidenceSince) {
      continue;
    }
    latestAt = latestAt ? Math.max(latestAt, startedAt) : startedAt;
  }
  return latestAt;
}

function providerSnapshot(provider: FlowProvider | null): ReadinessProviderSnapshot | undefined {
  return provider ? { id: provider.id, state: provider.state, hasError: Boolean(provider.lastError) } : undefined;
}

function accountSnapshot(row: Record<string, unknown> | undefined): ReadinessAccountSnapshot | undefined {
  if (!row) {
    return undefined;
  }
  return {
    exists: true,
    enabled: booleanValue(row.enabled),
    configured: booleanValue(row.configured),
    running: booleanValue(row.running),
    connected: booleanValue(row.connected),
    healthState: stringValue(row.healthState),
    hasError: Boolean(stringValue(row.lastError)),
    lastInboundAt: numberValue(row.lastInboundAt),
  };
}

function admissionSnapshot(payload: ChannelAdmissionPayload | undefined): ReadinessAdmissionSnapshot | undefined {
  if (!payload || !payload.decision || !Array.isArray(payload.checks)) {
    return undefined;
  }
  return {
    decision: payload.decision,
    checks: payload.checks.flatMap((entry) =>
      entry.code && entry.status ? [{ code: entry.code, status: entry.status, evidence: entry.evidence }] : [],
    ),
  };
}

export function summariseGatewayDiagnostics(
  lines: readonly string[],
  expectation: IngressExpectation,
  evidenceSince: number,
  attribution: { subscriptionIds: string[] } = { subscriptionIds: [] },
): ReadinessDiagnostic[] {
  const counts = new Map<string, { count: number; latestAt?: number }>();
  const record = (code: string, at?: number) => {
    const current = counts.get(code) ?? { count: 0 };
    current.count += 1;
    if (at && (!current.latestAt || at > current.latestAt)) {
      current.latestAt = at;
    }
    counts.set(code, current);
  };
  for (const line of lines.slice(-1200)) {
    const parsed = parseLogLine(line);
    if (parsed.at && parsed.at < evidenceSince) {
      continue;
    }
    if (expectation.kind === "channel") {
      const channelPattern = escapeRegExp(expectation.channel);
      const encodedChannelPattern = escapeRegExp(encodeURIComponent(expectation.channel));
      const accountPattern = escapeRegExp(encodeURIComponent(expectation.accountId));
      const subscriptionPattern = encodedAlternation(attribution.subscriptionIds);
      if (
        subscriptionPattern &&
        new RegExp(
          `\\[flowdown\\] natural_ingress reason=message_received channel=${encodedChannelPattern} accountId=${accountPattern} subscription=(?:${subscriptionPattern})(?:\\s|$)`,
          "i",
        ).test(parsed.text)
      ) {
        record("flow_trigger_natural_fired", parsed.at);
        continue;
      }
      if (expectation.channel === "email") {
        const plainAccountPattern = escapeRegExp(expectation.accountId);
        if (new RegExp(`\\[email-channel\\].*\\baccount=${plainAccountPattern}(?:\\s|$)`, "i").test(parsed.text)) {
          const outcome = parsed.text.match(/pipeline outcome=(accept|autoreply|reject)\b/i)?.[1]?.toLowerCase();
          if (outcome === "reject") {
            record("email_pipeline_rejected", parsed.at);
          } else if (outcome === "accept" || outcome === "autoreply") {
            record("email_pipeline_accepted", parsed.at);
          } else if (/imap fetched\b/i.test(parsed.text)) {
            record("email_imap_fetched", parsed.at);
          } else if (/disconnected|monitor error|connection error/i.test(parsed.text)) {
            record("email_connection_error", parsed.at);
          }
          continue;
        }
      }
      if (new RegExp(`\\[flowdown\\] message_received channel=${channelPattern}\\b`, "i").test(parsed.text)) {
        const fired = Number(parsed.text.match(/\bfired=(\d+)/i)?.[1] ?? 0);
        const matched = Number(parsed.text.match(/\bmatched=(\d+)/i)?.[1] ?? 0);
        record(
          fired > 0
            ? "flow_trigger_dispatch_observed_unattributed"
            : matched > 0
              ? "flow_trigger_matched"
              : "flow_trigger_near_miss",
          parsed.at,
        );
      }
    } else {
      const namePattern = escapeRegExp(expectation.name);
      const encodedNamePattern = escapeRegExp(encodeURIComponent(expectation.name));
      const subscriptionPattern = encodedAlternation(attribution.subscriptionIds);
      if (
        subscriptionPattern &&
        new RegExp(
          `\\[flowdown\\] natural_ingress reason=webhook_received webhook=${encodedNamePattern} subscription=(?:${subscriptionPattern})(?:\\s|$)`,
          "i",
        ).test(parsed.text)
      ) {
        record("webhook_natural_fired", parsed.at);
        continue;
      }
      if (!new RegExp(`webhook.*${namePattern}|${namePattern}.*webhook`, "i").test(parsed.text)) {
        continue;
      }
      record(/reject|denied|error|failed/i.test(parsed.text) ? "webhook_rejected" : "webhook_observed", parsed.at);
    }
  }
  return [...counts.entries()]
    .toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([code, value]) => ({
      code,
      count: value.count,
      ...(value.latestAt ? { latestAt: value.latestAt } : {}),
    }));
}

function parseLogLine(line: string): { text: string; at?: number } {
  try {
    const parsed = JSON.parse(line) as Record<string, unknown>;
    const text = stringValue(parsed.msg) ?? stringValue(parsed.message) ?? line;
    return { text, at: timestampValue(parsed.time ?? parsed.timestamp) };
  } catch {
    const timestamp = line.match(/^\s*\[?(\d{4}-\d{2}-\d{2}T[^\]\s]+)/)?.[1];
    return { text: line, at: timestamp ? timestampValue(timestamp) : undefined };
  }
}

/**
 * Is this subscription a trigger of the flow at `resolved`?
 *
 * `subscription.flowPath` is PERSISTED -- written when the trigger registered,
 * under whichever spelling of the config home was current then -- and
 * `resolved` is derived now. `path.resolve` normalises separators and `..` and
 * never touches a symlink, so on an alias-rooted host the two strings differ
 * for one file: activation readiness reported `flow_trigger_exists: block`
 * with triggerCount 0 while `flow_triggers_list` returned 1 for the same flow
 * (mai, 2026-09-14). The canon API knows the two spellings name one file.
 */
function sameFlow(subscription: FlowTriggerSubscription, resolved: string): boolean {
  return isSamePath(subscription.flowPath, resolved);
}

function channelProviderId(expectation: ChannelIngressExpectation): string {
  return `channel-message-${expectation.channel}-${expectation.accountId}`;
}

function isWebhookSubscription(subscription: FlowTriggerSubscription): boolean {
  const eventType = stringValue(subscription.declaration.eventType)?.toLowerCase();
  return subscription.type === "webhook" || eventType === "webhook.fired";
}

export function webhookEventScope(
  subscriptions: FlowTriggerSubscription[],
  expected: string[],
): "compatible" | "mismatch" | "unknown" {
  if (subscriptions.length === 0) {
    return "mismatch";
  }
  if (expected.length === 0) {
    return "unknown";
  }
  const declared = subscriptions.flatMap((subscription) => {
    const filter = isPlainObject(subscription.declaration.filter) ? subscription.declaration.filter : {};
    return [
      ...stringArray(filter.eventTypes),
      ...stringArray(subscription.declaration.eventTypes),
      optionalString(filter.eventType),
    ].filter((value): value is string => Boolean(value));
  });
  if (expected.includes("*") || declared.length === 0 || declared.includes("*")) {
    return "compatible";
  }
  const normalised = new Set(declared.map((value) => value.toLowerCase()));
  return expected.every((value) => normalised.has(value.toLowerCase())) ? "compatible" : "mismatch";
}

function inferredWebhookAuthMode(declaration: Record<string, unknown>): "path" | "hmac" | "bearer" | undefined {
  if (declaration.signingSecretRef || declaration.signingHeader || declaration.signingAlgorithm) {
    return "hmac";
  }
  return "path";
}

function parseAuthMode(value: unknown): "path" | "hmac" | "bearer" | undefined {
  return value === "path" || value === "hmac" || value === "bearer" ? value : undefined;
}

function parseReadinessPhase(value: unknown): FlowReadinessPhase | undefined {
  if (value == null) {
    return "prebuild";
  }
  return value === "prebuild" || value === "activation" ? value : undefined;
}

export function isPublicCallbackUrl(value: unknown): boolean {
  const raw = stringValue(value);
  if (!raw) {
    return false;
  }
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      return false;
    }
    return !isBlockedPublicCallbackHost(url.hostname);
  } catch {
    return false;
  }
}

// The runtime owns a fuller SSRF classifier, but that internal helper is not
// available through the plugin's runtime contract. Keep callback readiness
// fail-closed for literal private/special-use networks and local DNS names.
function isBlockedPublicCallbackHost(value: string): boolean {
  const host = value
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "");
  if (!host) {
    return true;
  }
  if (
    host === "localhost" ||
    host === "localhost.localdomain" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".localdomain") ||
    host.endsWith(".internal")
  ) {
    return true;
  }
  const family = isIP(host);
  if (family === 4) {
    return isBlockedIpv4(host);
  }
  if (family === 6) {
    return isBlockedIpv6(host);
  }
  // A single-label DNS name is local/search-domain dependent, not a stable
  // public callback address.
  return !host.includes(".");
}

function isBlockedIpv4(value: string): boolean {
  const [a, b, c] = value.split(".").map(Number);
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 192 && b === 0 && c === 2) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224
  );
}

function isBlockedIpv6(value: string): boolean {
  const normalised = value.toLowerCase();
  if (normalised === "::" || normalised === "::1") {
    return true;
  }
  // IPv4-mapped literals are never needed for a public callback address and
  // can otherwise disguise a private IPv4 target in hexadecimal form.
  if (normalised.startsWith("::ffff:")) {
    return true;
  }
  const [firstPart = "0", secondPart = "0"] = normalised.split(":");
  const first = Number.parseInt(firstPart || "0", 16);
  const second = Number.parseInt(secondPart || "0", 16);
  return (
    (first & 0xfe00) === 0xfc00 || // fc00::/7 unique-local
    (first & 0xffc0) === 0xfe80 || // fe80::/10 link-local
    (first & 0xff00) === 0xff00 || // ff00::/8 multicast
    first === 0x0064 || // IPv4/IPv6 translation prefixes
    first === 0x0100 || // 100::/64 discard-only
    (first === 0x2001 && second <= 0x01ff) || // IETF special-use /23
    (first === 0x2001 && second === 0x0db8) || // documentation
    first === 0x2002 || // deprecated 6to4
    first === 0x3fff || // documentation
    first === 0x5f00 // segment-routing SIDs
  );
}

export function clampFlowdownEvidenceSince(params: {
  now: number;
  requestedSince: number;
  acceptedAt?: number;
}): number {
  return Math.max(params.requestedSince, params.now - FLOWDOWN_LIVE_PROOF_MAX_AGE_MS, params.acceptedAt ?? 0);
}

function timestampValue(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value < 10_000_000_000 ? value * 1000 : value;
  }
  if (typeof value !== "string") {
    return undefined;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * One accepted build's PERSISTED path against a path resolved now. Two
 * spellings of the config home are one directory, so the canon API answers
 * this, not a byte comparison.
 */
function sameCanonicalPath(left: string, right: string): boolean {
  return isSamePath(left, right);
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value
        .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
        .map((entry) => entry.trim())
    : [];
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function booleanValue(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function encodedAlternation(values: readonly string[]): string {
  return values.map((value) => escapeRegExp(encodeURIComponent(value))).join("|");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function toolError(error: string, message: string, code?: string) {
  return {
    content: [{ type: "text", text: JSON.stringify({ error, ...(code ? { code } : {}), message }) }],
  };
}
