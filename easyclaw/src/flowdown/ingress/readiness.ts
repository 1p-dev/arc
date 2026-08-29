import { createHash } from "node:crypto";

export type FlowReadinessStatus = "ready" | "blocked" | "pending_live_proof";
export type FlowReadinessCheckStatus = "pass" | "block" | "pending" | "unknown";
export type FlowReadinessPhase = "prebuild" | "activation";

export type FlowReadinessCheck = {
  code: string;
  status: FlowReadinessCheckStatus;
  required: boolean;
  message: string;
  evidence?: Record<string, string | number | boolean | null>;
};

export type FlowReadinessIngressResult = {
  id: string;
  kind: "channel" | "webhook";
  status: FlowReadinessStatus;
  readyForBuild: boolean;
  readyForActivation: boolean;
  liveProofRequired: boolean;
  liveProofSatisfied: boolean;
  readyForLive: boolean;
  checks: FlowReadinessCheck[];
};

export type FlowReadinessDeliveryResult = {
  id: string;
  channel: string;
  accountId: string;
  status: "ready" | "blocked";
  readyForBuild: boolean;
  readyForActivation: boolean;
  checks: FlowReadinessCheck[];
};

export type FlowReadinessReport = {
  version: 1;
  phase: FlowReadinessPhase;
  status: FlowReadinessStatus;
  readyForBuild: boolean;
  readyForActivation: boolean;
  liveProofRequired: boolean;
  liveProofSatisfied: boolean;
  readyForLive: boolean;
  source: {
    flowName: string;
    sourceHash: string;
  };
  ingress: FlowReadinessIngressResult[];
  delivery: FlowReadinessDeliveryResult[];
  reportId: string;
  digest: string;
  generatedAt: string;
};

export type ReadinessDiagnostic = {
  code: string;
  count: number;
  latestAt?: number;
};

export type ReadinessProviderSnapshot = {
  id: string;
  state: string;
  hasError: boolean;
};

export type ReadinessAccountSnapshot = {
  exists: boolean;
  enabled?: boolean;
  configured?: boolean;
  running?: boolean;
  connected?: boolean;
  healthState?: string;
  hasError: boolean;
  lastInboundAt?: number;
};

export type ReadinessAdmissionSnapshot = {
  decision: "allow" | "deny" | "unknown";
  checks: Array<{
    code: string;
    status: "pass" | "block" | "unknown";
    evidence?: Record<string, string | number | boolean | null>;
  }>;
};

export type ReadinessTriggerSnapshot = {
  id: string;
  state: string;
  compatible: boolean;
  fireCount: number;
  lastFiredAt?: number;
  hasRun: boolean;
  hasError: boolean;
};

export type ChannelReadinessSnapshot = {
  id: string;
  channel: string;
  provider?: ReadinessProviderSnapshot;
  account?: ReadinessAccountSnapshot;
  admission?: ReadinessAdmissionSnapshot;
  triggers: ReadinessTriggerSnapshot[];
  triggerCoverageComplete?: boolean;
  naturalIngressAt?: number;
  diagnostics: ReadinessDiagnostic[];
  requireRecentEvidence: boolean;
  evidenceSince: number;
};

export type ChannelDeliveryReadinessSnapshot = {
  id: string;
  channel: string;
  accountId: string;
  account?: ReadinessAccountSnapshot;
};

export type WebhookReadinessSnapshot = {
  id: string;
  providerRequested: boolean;
  provider?: ReadinessProviderSnapshot;
  publicUrlPresent: boolean;
  subscription: {
    exists: boolean;
    active: boolean;
    activatable: boolean;
    compatible: boolean;
    fireCount: number;
    lastFiredAt?: number;
    hasError: boolean;
    authMode?: "path" | "hmac" | "bearer";
    hasSecretRef: boolean;
  };
  requiredAuth?: "path" | "hmac" | "bearer";
  eventScope: "compatible" | "mismatch" | "unknown";
  naturalIngressAt?: number;
  diagnostics: ReadinessDiagnostic[];
  requireRecentEvidence: boolean;
  evidenceSince: number;
};

function check(
  code: string,
  status: FlowReadinessCheckStatus,
  message: string,
  required = true,
  evidence?: Record<string, string | number | boolean | null>,
): FlowReadinessCheck {
  return { code, status, required, message, ...(evidence ? { evidence } : {}) };
}

export function statusForReadinessChecks(
  checks: readonly FlowReadinessCheck[],
): FlowReadinessStatus {
  if (
    checks.some(
      (entry) => entry.required && (entry.status === "block" || entry.status === "unknown"),
    )
  ) {
    return "blocked";
  }
  if (checks.some((entry) => entry.required && entry.status === "pending")) {
    return "pending_live_proof";
  }
  return "ready";
}

function providerChecks(provider: ReadinessProviderSnapshot | undefined): FlowReadinessCheck[] {
  if (!provider) {
    return [check("provider_missing", "block", "The selected ingress provider is not registered.")];
  }
  const checks = [
    check(
      "provider_active",
      provider.state === "active" ? "pass" : "block",
      provider.state === "active"
        ? "The selected ingress provider is active."
        : "The selected ingress provider is not active.",
      true,
      { active: provider.state === "active" },
    ),
  ];
  if (provider.hasError) {
    checks.push(
      check(
        "provider_error",
        "block",
        "The selected ingress provider has a recorded runtime error.",
      ),
    );
  }
  return checks;
}

function accountHealthStatus(
  channel: string,
  account: ReadinessAccountSnapshot,
): FlowReadinessCheckStatus {
  const health = account.healthState?.trim().toLowerCase();
  const healthyState =
    health && ["healthy", "ok", "running", "connected", "ready"].includes(health);
  if (account.hasError) return "block";
  if (account.connected === true || healthyState) return "pass";
  if (channel === "email") return "block";
  if (account.running === true && account.connected !== false) return "pass";
  if (account.running === false || account.connected === false) return "block";
  return "unknown";
}

function channelAccountChecks(params: {
  channel: string;
  account: ReadinessAccountSnapshot | undefined;
  purpose: "ingress" | "delivery";
}): FlowReadinessCheck[] {
  const prefix = params.purpose === "ingress" ? "channel_account" : "delivery_account";
  const purpose = params.purpose === "ingress" ? "receive events" : "send messages";
  const account = params.account;
  if (!account?.exists) {
    return [
      check(
        `${prefix}_missing`,
        "block",
        `The selected channel account does not exist in live channel status for ${purpose}.`,
      ),
    ];
  }

  const enabledStatus: FlowReadinessCheckStatus =
    account.enabled === true ? "pass" : account.enabled === false ? "block" : "unknown";
  const configuredStatus: FlowReadinessCheckStatus =
    account.configured === true ? "pass" : account.configured === false ? "block" : "unknown";
  const healthStatus = accountHealthStatus(params.channel, account);
  return [
    check(
      `${prefix}_enabled`,
      enabledStatus,
      enabledStatus === "pass"
        ? "The selected channel account is enabled."
        : enabledStatus === "block"
          ? "The selected channel account is disabled."
          : "The selected channel account's enabled state is unavailable.",
    ),
    check(
      `${prefix}_configured`,
      configuredStatus,
      configuredStatus === "pass"
        ? "The selected channel account is configured."
        : configuredStatus === "block"
          ? "The selected channel account is not configured."
          : "The selected channel account's configured state is unavailable.",
    ),
    check(
      `${prefix}_healthy`,
      healthStatus,
      healthStatus === "pass"
        ? `The selected channel account is healthy enough to ${purpose}.`
        : `The selected channel account is not confirmed healthy enough to ${purpose}.`,
      true,
      {
        running: account.running ?? null,
        connected: account.connected ?? null,
      },
    ),
  ];
}

function diagnosticCheck(diagnostics: readonly ReadinessDiagnostic[]): FlowReadinessCheck {
  const total = diagnostics.reduce((sum, entry) => sum + entry.count, 0);
  const rejectionCount = diagnostics
    .filter((entry) => entry.code.includes("reject") || entry.code.includes("near_miss"))
    .reduce((sum, entry) => sum + entry.count, 0);
  return check(
    "gateway_diagnostics_checked",
    total > 0 ? "pass" : "unknown",
    total > 0
      ? "Bounded gateway diagnostics were found for this ingress."
      : "No attributable lines were found in the bounded gateway log tail.",
    false,
    { evidenceCount: total, rejectionCount },
  );
}

function safeAdmissionEvidence(
  evidence: Record<string, string | number | boolean | null> | undefined,
): Record<string, number | boolean | null> | undefined {
  if (!evidence) return undefined;
  const safe = Object.fromEntries(
    Object.entries(evidence).filter(
      (entry): entry is [string, number | boolean | null] =>
        typeof entry[1] === "number" || typeof entry[1] === "boolean" || entry[1] === null,
    ),
  );
  return Object.keys(safe).length > 0 ? safe : undefined;
}

function safeAdmissionCode(code: string): string {
  return /^[a-z][a-z0-9_.-]{0,79}$/.test(code) ? code : "channel_admission_result";
}

function requiredChecksPass(checks: readonly FlowReadinessCheck[]): boolean {
  return checks.every((entry) => !entry.required || entry.status === "pass");
}

function activationCheckStatus(
  status: Exclude<FlowReadinessCheckStatus, "pending">,
  activationRequired: boolean,
): FlowReadinessCheckStatus {
  return activationRequired || status === "pass" ? status : "pending";
}

function hasRecentDiagnostic(
  diagnostics: readonly ReadinessDiagnostic[],
  code: string,
  evidenceSince: number,
): boolean {
  return diagnostics.some(
    (entry) =>
      entry.code === code &&
      entry.count > 0 &&
      Boolean(entry.latestAt && entry.latestAt >= evidenceSince),
  );
}

export function assessChannelReadiness(
  snapshot: ChannelReadinessSnapshot,
  phase: FlowReadinessPhase = "prebuild",
): FlowReadinessIngressResult {
  const checks = providerChecks(snapshot.provider);
  const activationRequired = phase === "activation";
  checks.push(
    ...channelAccountChecks({
      channel: snapshot.channel,
      account: snapshot.account,
      purpose: "ingress",
    }),
  );

  if (!snapshot.admission) {
    checks.push(
      check(
        "channel_admission_unavailable",
        "unknown",
        "Inbound admission could not be checked through the channel adapter.",
        activationRequired,
      ),
    );
  } else if (snapshot.admission.checks.length === 0) {
    checks.push(
      check(
        "channel_admission_unavailable",
        "unknown",
        "The channel adapter returned no inbound admission checks.",
        activationRequired,
      ),
    );
  } else {
    for (const entry of snapshot.admission.checks) {
      checks.push(
        check(
          safeAdmissionCode(entry.code),
          entry.status,
          entry.status === "pass"
            ? "The channel adapter admits the expected inbound identities."
            : entry.status === "block"
              ? "The channel adapter rejects at least one expected inbound identity."
              : "The channel adapter could not determine whether the expected inbound identities are admitted.",
          entry.status === "block" || activationRequired,
          safeAdmissionEvidence(entry.evidence),
        ),
      );
    }
    const hasDecisionCheck = snapshot.admission.checks.some(
      (entry) => entry.status === "block" || entry.status === "unknown",
    );
    if (!hasDecisionCheck && snapshot.admission.decision !== "allow") {
      checks.push(
        check(
          "channel_admission_decision",
          snapshot.admission.decision === "deny" ? "block" : "unknown",
          snapshot.admission.decision === "deny"
            ? "The channel adapter denies this inbound expectation."
            : "The channel adapter did not return a conclusive admission decision.",
          snapshot.admission.decision === "deny" || activationRequired,
        ),
      );
    }
  }

  const buildChecks = [...checks];
  const activatable = snapshot.triggers.filter(
    (trigger) => trigger.state === "active" || trigger.state === "disabled",
  );
  const compatible = activatable.filter((trigger) => trigger.compatible);
  const coverageComplete = snapshot.triggerCoverageComplete ?? compatible.length > 0;
  checks.push(
    check(
      "flow_trigger_exists",
      activationCheckStatus(snapshot.triggers.length > 0 ? "pass" : "block", activationRequired),
      snapshot.triggers.length > 0
        ? "A registered inbound trigger exists for this flow."
        : "No registered inbound trigger exists yet for this flow.",
      activationRequired,
      { triggerCount: snapshot.triggers.length },
    ),
  );
  if (snapshot.triggers.length > 0) {
    checks.push(
      check(
        "flow_trigger_activatable",
        activationCheckStatus(activatable.length > 0 ? "pass" : "block", activationRequired),
        activatable.length > 0
          ? "At least one registered flow trigger is active or safely disabled for activation."
          : "The flow's registered inbound triggers are not in an activatable state.",
        activationRequired,
        { activatableTriggerCount: activatable.length },
      ),
    );
    checks.push(
      check(
        "flow_trigger_compatible",
        activationCheckStatus(coverageComplete ? "pass" : "block", activationRequired),
        coverageComplete
          ? "A registered flow trigger matches the selected channel, account and expected identities."
          : "No activatable flow trigger matches the selected channel, account and expected identities.",
        activationRequired,
        { compatibleTriggerCount: compatible.length, completeIdentityCoverage: coverageComplete },
      ),
    );
  }
  if (compatible.some((trigger) => trigger.hasError)) {
    checks.push(
      check(
        "flow_trigger_error",
        activationCheckStatus("block", activationRequired),
        "A compatible flow trigger has a recorded dispatch error.",
        activationRequired,
      ),
    );
  }
  const activationChecks = [...checks];

  const durableNaturalFire = Boolean(
    snapshot.naturalIngressAt && snapshot.naturalIngressAt >= snapshot.evidenceSince,
  );
  const recentNaturalFire =
    durableNaturalFire ||
    hasRecentDiagnostic(snapshot.diagnostics, "flow_trigger_natural_fired", snapshot.evidenceSince);
  checks.push(
    check(
      "channel_live_evidence",
      recentNaturalFire ? "pass" : "pending",
      recentNaturalFire
        ? "A real inbound event recently crossed the trigger boundary and started a run."
        : "No attributable recent natural event has crossed the selected channel and trigger boundary; trigger counters and test fires are not proof.",
      snapshot.requireRecentEvidence,
      {
        recentNaturalTriggerFire: recentNaturalFire,
        durableNaturalRun: durableNaturalFire,
        recentAccountInbound: Boolean(
          snapshot.account?.lastInboundAt &&
          snapshot.account.lastInboundAt >= snapshot.evidenceSince,
        ),
      },
    ),
  );
  checks.push(diagnosticCheck(snapshot.diagnostics));
  const readyForActivation = phase === "activation" && requiredChecksPass(activationChecks);

  return {
    id: snapshot.id,
    kind: "channel",
    status: statusForReadinessChecks(checks),
    readyForBuild: requiredChecksPass(buildChecks),
    readyForActivation,
    liveProofRequired: snapshot.requireRecentEvidence,
    liveProofSatisfied: recentNaturalFire,
    readyForLive: readyForActivation && recentNaturalFire,
    checks,
  };
}

export function assessChannelDeliveryReadiness(
  snapshot: ChannelDeliveryReadinessSnapshot,
  phase: FlowReadinessPhase = "prebuild",
): FlowReadinessDeliveryResult {
  const checks = channelAccountChecks({
    channel: snapshot.channel,
    account: snapshot.account,
    purpose: "delivery",
  });
  const ready = requiredChecksPass(checks);
  return {
    id: snapshot.id,
    channel: snapshot.channel,
    accountId: snapshot.accountId,
    status: ready ? "ready" : "blocked",
    readyForBuild: ready,
    readyForActivation: phase === "activation" && ready,
    checks,
  };
}

export function assessWebhookReadiness(
  snapshot: WebhookReadinessSnapshot,
  phase: FlowReadinessPhase = "prebuild",
): FlowReadinessIngressResult {
  const checks = snapshot.providerRequested ? providerChecks(snapshot.provider) : [];
  checks.push(
    check(
      "webhook_public_url",
      snapshot.publicUrlPresent ? "pass" : "block",
      snapshot.publicUrlPresent
        ? "A public callback base URL is configured."
        : "No public callback base URL is configured.",
    ),
  );
  const buildChecks = [...checks];
  const activationRequired = phase === "activation";
  checks.push(
    check(
      "webhook_subscription_registered",
      activationCheckStatus(snapshot.subscription.exists ? "pass" : "block", activationRequired),
      snapshot.subscription.exists
        ? "A registered webhook flow subscription exists."
        : "No registered webhook flow subscription exists yet.",
      activationRequired,
    ),
  );
  checks.push(
    check(
      "webhook_subscription_activatable",
      activationCheckStatus(
        snapshot.subscription.activatable ? "pass" : "block",
        activationRequired,
      ),
      snapshot.subscription.activatable
        ? "The webhook subscription is active or safely disabled for activation."
        : "The webhook subscription is not in an activatable state.",
      activationRequired,
    ),
  );
  checks.push(
    check(
      "webhook_trigger_compatible",
      activationCheckStatus(
        snapshot.subscription.compatible ? "pass" : "block",
        activationRequired,
      ),
      snapshot.subscription.compatible
        ? "The webhook route and enforceable trigger scope are compatible."
        : "The webhook route cannot enforce the trigger's name, provider, event or authentication scope.",
      activationRequired,
    ),
  );
  if (snapshot.subscription.hasError) {
    checks.push(
      check(
        "webhook_subscription_error",
        activationCheckStatus("block", activationRequired),
        "The webhook subscription has a recorded delivery error.",
        activationRequired,
      ),
    );
  }

  if (snapshot.requiredAuth) {
    const modeMatches = snapshot.subscription.authMode === snapshot.requiredAuth;
    const needsSecret = snapshot.requiredAuth === "hmac" || snapshot.requiredAuth === "bearer"; // secret-scan-ok: boolean requirement, not a credential.
    const secretReady = !needsSecret || snapshot.subscription.hasSecretRef;
    checks.push(
      check(
        "webhook_auth_ready",
        activationCheckStatus(modeMatches && secretReady ? "pass" : "block", activationRequired),
        modeMatches && secretReady
          ? "The webhook uses the required authentication mode and secret reference."
          : "The webhook authentication mode or secret reference does not meet the requirement.",
        activationRequired,
        {
          authModeMatches: modeMatches,
          secretReferencePresent: snapshot.subscription.hasSecretRef,
        },
      ),
    );
  }

  checks.push(
    check(
      "webhook_event_scope",
      activationCheckStatus(
        snapshot.eventScope === "compatible"
          ? "pass"
          : snapshot.eventScope === "mismatch"
            ? "block"
            : "unknown",
        activationRequired,
      ),
      snapshot.eventScope === "compatible"
        ? "The requested event types intersect the flow's webhook scope."
        : snapshot.eventScope === "mismatch"
          ? "The requested event types do not intersect the flow's webhook scope."
          : "The external provider's registered event scope cannot be verified from local state.",
      activationRequired,
    ),
  );
  const activationChecks = [...checks];

  const durableNaturalDelivery = Boolean(
    snapshot.naturalIngressAt && snapshot.naturalIngressAt >= snapshot.evidenceSince,
  );
  const recentNaturalDelivery =
    durableNaturalDelivery ||
    hasRecentDiagnostic(snapshot.diagnostics, "webhook_natural_fired", snapshot.evidenceSince);
  checks.push(
    check(
      "webhook_external_registration",
      recentNaturalDelivery ? "pass" : snapshot.requireRecentEvidence ? "pending" : "unknown",
      recentNaturalDelivery
        ? "A recent real delivery proves the external registration reaches this webhook."
        : "External webhook registration is not proven by local configuration or trigger counters alone.",
      snapshot.requireRecentEvidence,
      { recentNaturalDelivery, durableNaturalRun: durableNaturalDelivery },
    ),
  );
  checks.push(diagnosticCheck(snapshot.diagnostics));
  const readyForActivation = phase === "activation" && requiredChecksPass(activationChecks);

  return {
    id: snapshot.id,
    kind: "webhook",
    status: statusForReadinessChecks(checks),
    readyForBuild: requiredChecksPass(buildChecks),
    readyForActivation,
    liveProofRequired: snapshot.requireRecentEvidence,
    liveProofSatisfied: recentNaturalDelivery,
    readyForLive: readyForActivation && recentNaturalDelivery,
    checks,
  };
}

export function finaliseFlowReadinessReport(params: {
  phase: FlowReadinessPhase;
  flowName: string;
  sourceHash: string;
  ingress: FlowReadinessIngressResult[];
  delivery?: FlowReadinessDeliveryResult[];
  generatedAt: string;
}): FlowReadinessReport {
  const delivery = params.delivery ?? [];
  const status: FlowReadinessStatus =
    params.ingress.some((entry) => entry.status === "blocked") ||
    delivery.some((entry) => entry.status === "blocked")
      ? "blocked"
      : params.ingress.some((entry) => entry.status === "pending_live_proof")
        ? "pending_live_proof"
        : "ready";
  const unsigned = {
    version: 1 as const,
    phase: params.phase,
    status,
    readyForBuild:
      params.ingress.every((entry) => entry.readyForBuild) &&
      delivery.every((entry) => entry.readyForBuild),
    readyForActivation:
      params.phase === "activation" &&
      params.ingress.every((entry) => entry.readyForActivation) &&
      delivery.every((entry) => entry.readyForActivation),
    liveProofRequired: params.ingress.some((entry) => entry.liveProofRequired),
    liveProofSatisfied: params.ingress.every((entry) => entry.liveProofSatisfied),
    readyForLive:
      params.phase === "activation" &&
      params.ingress.every((entry) => entry.readyForLive) &&
      delivery.every((entry) => entry.readyForActivation),
    source: { flowName: params.flowName, sourceHash: params.sourceHash },
    ingress: params.ingress,
    delivery,
  };
  const digest = createHash("sha256").update(stableStringify(unsigned)).digest("hex");
  return { ...unsigned, reportId: digest, digest, generatedAt: params.generatedAt };
}

function stableStringify(value: unknown): string {
  if (value === undefined) return "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, child]) => child !== undefined)
      .sort(([left], [right]) => compareStableText(left, right));
    return `{${entries.map(([key, child]) => `${JSON.stringify(key)}:${stableStringify(child)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function compareStableText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
