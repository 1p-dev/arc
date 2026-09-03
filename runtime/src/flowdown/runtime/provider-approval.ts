/**
 * Whether a provider is ready for an operator to approve, and why.
 *
 * Split out of `plugin/src/flowProviderRuntime.ts`: the summary is decidable
 * from the provider record, its files on disk and the run/event stores, so it
 * had no business staying behind the plugin api that the rest of that module
 * still needs.
 *
 * The readiness rule is `every check is not "block"`, so a `warn` is advice and
 * a `block` is a refusal. That distinction is the whole point of the shape --
 * an operator is told what is missing rather than handed a bare false.
 */
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import { getAllFlowTriggerSubscriptions } from "../list.js";
import {
  getFlowProvider,
  listFlowProviderEvents,
  type FlowProvider,
  type FlowProviderEvent,
  type FlowProviderRun,
} from "../store/provider-registry.js";
import type { FlowTriggerSubscription } from "../store/trigger-registry.js";
import { listProviderSupervisorRuns } from "./provider-supervisor.js";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export type ProviderApprovalSeverity = "pass" | "warn" | "block";

export interface ProviderApprovalCheck {
  id: string;
  label: string;
  severity: ProviderApprovalSeverity;
  message: string;
}

export interface ProviderApprovalMatchingFlow {
  id: string;
  flowName: string;
  flowPath: string;
  state: string;
  type: string;
  matchedEventTypes: string[];
}

export interface ProviderApprovalSummary {
  provider: FlowProvider;
  ready: boolean;
  checks: ProviderApprovalCheck[];
  matchingFlows: ProviderApprovalMatchingFlow[];
  recentRuns: FlowProviderRun[];
  recentEvents: FlowProviderEvent[];
  eventTypes: string[];
  requiredCredentials: string[];
  allowedHosts: string[];
  hasProviderScript: boolean;
  hasBuildReport: boolean;
  hasSuccessfulSample: boolean;
}

export async function buildProviderApprovalSummary(providerId: string): Promise<ProviderApprovalSummary> {
  const provider = getFlowProvider(providerId);
  if (!provider) {
    throw new Error(`provider not found: ${providerId}`);
  }

  // Channel-adapter providers are operator-approved by virtue of being
  // present in `openclaw.json`. Short-circuit the approval
  // dance — there is no compiled artifact to sample, no build report to
  // verify, no allowed-hosts list to police; the Easy channel
  // adapter handles the wire and emits `channel.message`.
  if (provider.managedBy === "channel-adapter") {
    const eventTypes = stringList(provider.manifest.eventTypes);
    const matchingFlows = await providerMatchingFlows(provider, eventTypes);
    return {
      provider,
      ready: true,
      checks: [
        {
          id: "channel-adapter",
          label: "Channel adapter",
          severity: "pass",
          message:
            "Channel-adapter providers are approved by their presence in openclaw.json. Edit the channel config to enable or disable.",
        },
      ],
      matchingFlows,
      recentRuns: [],
      recentEvents: listFlowProviderEvents({ providerId, limit: 10 }),
      eventTypes,
      requiredCredentials: [],
      allowedHosts: [],
      hasProviderScript: false,
      hasBuildReport: false,
      hasSuccessfulSample: false,
    };
  }

  const eventTypes = stringList(provider.manifest.eventTypes);
  const requiredCredentials = credentialNames(provider);
  const allowedHosts = stringList(provider.manifest.allowedHosts);
  const providerDir = nodePath.dirname(provider.path);
  const hasProviderScript = nodeFs.existsSync(nodePath.join(providerDir, "provider.mjs"));
  const hasBuildReport = nodeFs.existsSync(nodePath.join(providerDir, "build-report.md"));
  const recentRuns = listProviderSupervisorRuns({ providerId, limit: 10 });
  const recentEvents = listFlowProviderEvents({ providerId, limit: 10 });
  const hasSuccessfulSample = recentRuns.some(
    (run) => run.status === "completed" && isPlainObject(run.command) && run.command.dryRun === true,
  );
  const matchingFlows = await providerMatchingFlows(provider, eventTypes);
  const hasExecutable = hasProviderScript || hasRunnableArtifact(provider);
  const checks: ProviderApprovalCheck[] = [];

  const description = (provider.description ?? "").trim();
  checks.push({
    id: "description",
    label: "Description",
    severity: description.length >= 40 ? "pass" : "block",
    message:
      description.length >= 40
        ? "The provider has a useful operator-facing description."
        : "Add a plain-English provider description before approval.",
  });

  checks.push({
    id: "event-types",
    label: "Events",
    severity: eventTypes.length > 0 ? "pass" : "block",
    message:
      eventTypes.length > 0
        ? `Declares ${eventTypes.length} event type${eventTypes.length === 1 ? "" : "s"}.`
        : "Declare the event types this provider can emit.",
  });

  if (provider.kind === "webhook") {
    checks.push({
      id: "artifact",
      label: "Runtime entry point",
      severity: hasExecutable ? "pass" : "warn",
      message: hasExecutable
        ? "A runnable provider artifact exists."
        : "No provider program was found. That is acceptable only when an external webhook endpoint emits events.",
    });
  } else {
    checks.push({
      id: "artifact",
      label: "Runtime entry point",
      severity: hasExecutable ? "pass" : "block",
      message: hasExecutable
        ? "A runnable provider artifact exists."
        : "Add provider.mjs or an artifact command before approval.",
    });
  }

  if (hasExecutable) {
    checks.push({
      id: "build-report",
      label: "Build report",
      severity: hasBuildReport ? "pass" : "warn",
      message: hasBuildReport
        ? "A provider build report is present."
        : "Add build-report.md so reviewers can see what was built and checked.",
    });
    checks.push({
      id: "sample",
      label: "Dry-run sample",
      severity: hasSuccessfulSample ? "pass" : "block",
      message: hasSuccessfulSample
        ? "A dry-run sample completed successfully."
        : "Run a dry-run sample successfully before activating the provider.",
    });
  }

  checks.push({
    id: "credentials",
    label: "Credentials",
    severity: requiredCredentials.length > 0 ? "pass" : "warn",
    message:
      requiredCredentials.length > 0
        ? `Declares ${requiredCredentials.length} credential requirement${requiredCredentials.length === 1 ? "" : "s"}.`
        : "No credential requirements are declared. Confirm this provider does not need secrets.",
  });

  checks.push({
    id: "allowed-hosts",
    label: "Network access",
    severity: allowedHosts.length > 0 || !hasExecutable ? "pass" : "warn",
    message:
      allowedHosts.length > 0
        ? `Limits network access to ${allowedHosts.length} host${allowedHosts.length === 1 ? "" : "s"}.`
        : hasExecutable
          ? "No allowed hosts are declared. Confirm network access is intentionally unrestricted or local-only."
          : "No local provider program needs network host declarations.",
  });

  checks.push({
    id: "matching-flow",
    label: "Flow binding",
    severity: matchingFlows.length > 0 ? "pass" : "warn",
    message:
      matchingFlows.length > 0
        ? `Matches ${matchingFlows.length} active flow trigger${matchingFlows.length === 1 ? "" : "s"}.`
        : "No active flow trigger currently matches this provider.",
  });

  return {
    provider,
    ready: checks.every((check) => check.severity !== "block"),
    checks,
    matchingFlows,
    recentRuns,
    recentEvents,
    eventTypes,
    requiredCredentials,
    allowedHosts,
    hasProviderScript,
    hasBuildReport,
    hasSuccessfulSample,
  };
}

async function providerMatchingFlows(
  provider: FlowProvider,
  eventTypes: string[],
): Promise<ProviderApprovalMatchingFlow[]> {
  const subscriptions = await getAllFlowTriggerSubscriptions({ workspaceId: provider.workspaceId });
  const out: ProviderApprovalMatchingFlow[] = [];
  for (const subscription of subscriptions) {
    if (subscription.state !== "active") {
      continue;
    }
    const matchedEventTypes = eventTypes.filter((eventType) =>
      subscriptionMatchesProviderEvent(subscription, provider, eventType, {}),
    );
    if (matchedEventTypes.length === 0) {
      continue;
    }
    out.push({
      id: subscription.id,
      flowName: subscription.flowName,
      flowPath: subscription.flowPath,
      state: subscription.state,
      type: subscription.type,
      matchedEventTypes,
    });
  }
  return out;
}

export function rejectChannelAdapterLifecycle(provider: FlowProvider, op: string): void {
  if (provider.managedBy !== "channel-adapter") {
    return;
  }
  throw new Error(
    `flow.providers.${op} is not supported for channel-adapter providers. ${provider.name} is supervised by the Easy channel adapter; manage it via openclaw.json (or the operator-channel-config tool).`,
  );
}

function hasRunnableArtifact(provider: FlowProvider): boolean {
  const artifact = isPlainObject(provider.artifact) ? provider.artifact : {};
  const command = typeof artifact.command === "string" && artifact.command.trim();
  const args = Array.isArray(artifact.args) && artifact.args.some((item) => typeof item === "string" && item.trim());
  return Boolean(command || args);
}

function credentialNames(provider: FlowProvider): string[] {
  const value = provider.manifest.credentialBindings ?? provider.manifest.requiredCredentials;
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .map((item) => {
      if (typeof item === "string") {
        return item.trim();
      }
      if (isPlainObject(item) && typeof item.name === "string") {
        return item.name.trim();
      }
      return "";
    })
    .filter(Boolean);
}

export function subscriptionMatchesProviderEvent(
  subscription: FlowTriggerSubscription,
  provider: FlowProvider,
  eventType: string,
  payload: unknown,
): boolean {
  if (subscription.type !== "event" && subscription.type !== "webhook" && subscription.type !== "poller") {
    return false;
  }
  const declaration = subscription.declaration;
  if (typeof declaration.providerId === "string" && declaration.providerId !== provider.id) {
    return false;
  }
  if (typeof declaration.provider === "string" && declaration.provider !== provider.name) {
    return false;
  }
  if (typeof declaration.eventType === "string") {
    return declaration.eventType === eventType || declaration.eventType === "*";
  }
  if (
    Array.isArray(declaration.eventTypes) &&
    declaration.eventTypes.every((item: unknown) => typeof item === "string")
  ) {
    return declaration.eventTypes.includes(eventType) || declaration.eventTypes.includes("*");
  }

  if (declaration.source === "compiled-build") {
    return false;
  }

  const description =
    typeof declaration.description === "string"
      ? declaration.description.toLowerCase()
      : JSON.stringify(declaration).toLowerCase();
  const typeTokens = eventType
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  if (typeTokens.some((token) => token.length > 2 && description.includes(token))) {
    return true;
  }

  if (eventType.startsWith("email.") && /\b(email|mail|inbox|message)\b/.test(description)) {
    return true;
  }
  if (eventType.startsWith("file.") && /\b(file|folder|document|upload)\b/.test(description)) {
    return true;
  }
  if (eventType.startsWith("calendar.") && /\b(calendar|meeting|event)\b/.test(description)) {
    return true;
  }
  if (eventType.startsWith("webhook.") && /\b(webhook|callback|notification)\b/.test(description)) {
    return true;
  }

  const payloadRecord = isPlainObject(payload) ? payload : {};
  const mailbox = typeof payloadRecord.mailbox === "string" ? payloadRecord.mailbox.toLowerCase() : "";
  if (mailbox && description.includes(mailbox)) {
    return true;
  }

  return false;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    : [];
}
