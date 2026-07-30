import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ParsedFlow } from "../../flowdown/lib/types.js";

import type {
  FlowdownCompileComplexity,
  FlowdownJobDispatchPermit,
  FlowdownOperatorPreflightPermit,
  FlowdownPrebuildReadinessRecord,
} from "./types.js";

export const FLOWDOWN_COMPILER_AGENT_ID = "flowdown-compiler";

/**
 * Classify the compiler worker shape from source structure alone. The gate is
 * intentionally conservative: a flow is simple only when no architectural
 * signal from the coordinator contract is present.
 */
export function classifyFlowdownCompileComplexity(
  flow: ParsedFlow,
): FlowdownCompileComplexity {
  const signals: string[] = [];
  const triggerCount = flow.triggers.length > 0
    ? flow.triggers.length
    : flow.trigger.trim()
      ? 1
      : 0;
  const entryCount = triggerCount + (flow.entryPoint ? 1 : 0);
  if (entryCount !== 1) signals.push("entry_path_count_not_one");

  const steps = flow.steps;
  if (steps.some((step) => step.keywords.WAIT.length > 0)) signals.push("durable_wait_or_resume");
  if (steps.some((step) => step.keywords.ASK_OPERATOR.length > 0)) {
    signals.push("durable_operator_interaction");
  }
  if (steps.some((step) => step.keywords.RUN_FLOW.length > 0)) signals.push("subflow");
  if (steps.filter((step) => step.keywords.ON_ERROR.length > 0).length > 1) {
    signals.push("independently_failing_branches");
  }

  const source = [
    flow.trigger,
    flow.descriptionLong,
    ...steps.map((step) => step.body),
    flow.onFlowError,
  ].join("\n");
  if (/\b(callback|correlat(?:e|ed|ion)|resume token)\b/iu.test(source)) {
    signals.push("callback_correlation");
  }
  if (/\b(fan[ -]?out|fan[ -]?in|join|race|quorum|cancel(?:lation)? semantics)\b/iu.test(source)) {
    signals.push("fanout_join_race_or_quorum");
  }
  if (/\b(independent(?:ly)? failing|failure branches)\b/iu.test(source)) {
    signals.push("independently_failing_branches");
  }

  const providerKeys = new Set<string>();
  for (const requirement of flow.requires) {
    const kind = requirement.kind.toLowerCase();
    if (kind === "channel" || kind === "provider") {
      providerKeys.add(`${kind}:${requirement.name.toLowerCase()}`);
    }
  }
  for (const trigger of flow.triggers) {
    const raw = trigger.raw;
    const filter = plainObjectForComplexity(raw.filter);
    const channel = stringForComplexity(raw.channel) ?? stringForComplexity(filter.channel);
    const providerId = stringForComplexity(raw.providerId) ?? stringForComplexity(filter.providerId);
    if (channel) providerKeys.add(`channel:${channel.toLowerCase()}`);
    if (providerId) providerKeys.add(`provider:${providerId.toLowerCase()}`);
  }
  if (providerKeys.size > 1 || /\bcross-provider\b/iu.test(source)) {
    signals.push("multiple_or_cross_provider");
  }

  if (
    flow.triggers.some((trigger) => {
      const type = trigger.type.toLowerCase();
      const eventType = stringForComplexity(trigger.raw.eventType)?.toLowerCase();
      return type === "webhook" || eventType === "webhook.fired";
    })
    || /\bpersistent webhook\b/iu.test(source)
  ) {
    signals.push("persistent_webhook_lifecycle");
  }

  const externalMutationLines = steps.flatMap((step) => step.bodyLines)
    .map((line) => line.text)
    .filter((line) =>
      /\b(send|post|publish|create|update|delete|remove|write|charge|refund|register|enable|disable|invite|book|cancel)\b/iu.test(line));
  if (externalMutationLines.length > 1) signals.push("multiple_irreversible_effects");
  if (
    externalMutationLines.length > 0
    && /\b(compensat(?:e|ion)|roll\s*back|undo|strict ordering|only after)\b/iu.test(source)
  ) {
    signals.push("irreversible_effect_ordering_or_compensation");
  }
  if (/\b(fus(?:e|ion)|combine|merge)\b.{0,60}\b(reference|example|template)s?\b/iu.test(source)) {
    signals.push("reference_fusion");
  }
  if (flow.shape !== "state-machine") signals.push("non_default_runtime_shape");

  const uniqueSignals = [...new Set(signals)];
  return {
    version: 1,
    mode: uniqueSignals.length === 0 ? "simple" : "complex",
    reason: uniqueSignals[0] ?? null,
    signals: uniqueSignals,
  };
}

function plainObjectForComplexity(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function stringForComplexity(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export interface FlowdownOperatorPreflight {
  version: 1;
  status: "complete" | "missing" | "stale" | "unresolved";
  sourceHash: string;
  recordedSourceHash: string | null;
  reviewHash: string;
  recordedReviewHash: string | null;
  reviewFilePresent: boolean;
  token: string | null;
}

export type FlowdownPreflightVerification =
  | {
      ok: true;
      current: FlowdownOperatorPreflight;
    }
  | {
      ok: false;
      reason: "invalid_flow_path" | "source_unavailable" | "preflight_incomplete" | "permit_invalid" | "permit_stale";
      message: string;
      current?: FlowdownOperatorPreflight;
    };

export type FlowdownReadinessVerification =
  | {
      ok: true;
      readiness: FlowdownPrebuildReadinessRecord;
    }
  | {
      ok: false;
      reason: "readiness_required" | "readiness_not_ready" | "readiness_stale";
      message: string;
    };

export type FlowdownDispatchPermitVerification =
  | {
      ok: true;
      permit: FlowdownJobDispatchPermit;
    }
  | {
      ok: false;
      reason: "dispatch_permit_required" | "dispatch_permit_stale";
      message: string;
    };

export function deriveFlowdownOperatorPreflightToken(
  sourceHash: string,
  reviewHash: string,
): string {
  return createHash("sha256")
    .update(`flowdown-operator-preflight:v1\0${sourceHash}\0${reviewHash}\0complete\0none`)
    .digest("hex");
}

export function inspectFlowdownOperatorPreflight(
  flowPath: string,
  sourceText: string,
): FlowdownOperatorPreflight {
  const sourceHash = createHash("sha256").update(sourceText).digest("hex");
  const reviewPath = path.join(path.dirname(flowPath), "REVIEW.md");
  if (!fs.existsSync(reviewPath)) {
    const reviewHash = createHash("sha256").update("").digest("hex");
    return {
      version: 1,
      status: "missing",
      sourceHash,
      recordedSourceHash: null,
      reviewHash,
      recordedReviewHash: null,
      reviewFilePresent: false,
      token: null,
    };
  }

  const review = fs.readFileSync(reviewPath, "utf8");
  const reviewBody = stripOperatorPreflightSections(review);
  const reviewHash = createHash("sha256").update(reviewBody).digest("hex");
  // The marker must be the final REVIEW.md section. Decisions appended after
  // it invalidate the record until the operator-facing chat signs off again.
  const finalBlock = review.match(
    /(?:^|\n)(## Operator pre-flight\s*\r?\n(?:\r?\n)?- Source SHA-256:\s*`?[a-f0-9]{64}`?\s*\r?\n- Review SHA-256:\s*`?[a-f0-9]{64}`?\s*\r?\n- Status:\s*complete\s*\r?\n- Unresolved operator inputs:\s*[^\r\n]+\s*)$/i,
  );
  const block = finalBlock?.[1] ?? "";
  const recordedSourceHash =
    block.match(/^- Source SHA-256:\s*`?([a-f0-9]{64})`?\s*$/im)?.[1]?.toLowerCase() ?? null;
  const recordedReviewHash =
    block.match(/^- Review SHA-256:\s*`?([a-f0-9]{64})`?\s*$/im)?.[1]?.toLowerCase() ?? null;
  const complete = /^- Status:\s*complete\s*$/im.test(block);
  const noUnresolvedInputs = /^- Unresolved operator inputs:\s*none\s*$/im.test(block);
  const status: FlowdownOperatorPreflight["status"] = !block
    || !recordedSourceHash
    || !recordedReviewHash
    || !complete
    ? "missing"
    : recordedSourceHash !== sourceHash || recordedReviewHash !== reviewHash
      ? "stale"
      : !noUnresolvedInputs
        ? "unresolved"
        : "complete";
  const token = status === "complete"
    ? deriveFlowdownOperatorPreflightToken(sourceHash, reviewHash)
    : null;
  return {
    version: 1,
    status,
    sourceHash,
    recordedSourceHash,
    reviewHash,
    recordedReviewHash,
    reviewFilePresent: true,
    token,
  };
}

export function verifyFlowdownOperatorPreflightPermit(
  flowPath: string,
  permit: FlowdownOperatorPreflightPermit | undefined,
): FlowdownPreflightVerification {
  if (path.basename(flowPath) !== "FLOW.md") {
    return {
      ok: false,
      reason: "invalid_flow_path",
      message: "The Flowdown compile workflow must reference a FLOW.md file.",
    };
  }

  let sourceText: string;
  try {
    sourceText = fs.readFileSync(flowPath, "utf8");
  } catch {
    return {
      ok: false,
      reason: "source_unavailable",
      message: "The Flowdown source cannot be read. Complete pre-flight again in the build chat before dispatch.",
    };
  }

  let current: FlowdownOperatorPreflight;
  try {
    current = inspectFlowdownOperatorPreflight(flowPath, sourceText);
  } catch {
    return {
      ok: false,
      reason: "source_unavailable",
      message: "The Flowdown review cannot be read. Complete pre-flight again in the build chat before dispatch.",
    };
  }

  if (current.status !== "complete" || !current.token) {
    return {
      ok: false,
      reason: current.status === "stale" ? "permit_stale" : "preflight_incomplete",
      message: `The operator pre-flight is ${current.status}. Resolve it interactively in the build chat before dispatch.`,
      current,
    };
  }

  if (
    !permit
    || permit.version !== 1
    || typeof permit.sourceHash !== "string"
    || typeof permit.reviewHash !== "string"
    || typeof permit.token !== "string"
  ) {
    return {
      ok: false,
      reason: "permit_invalid",
      message: "A structured operator pre-flight permit from flowdown_check_capabilities is required before dispatch.",
      current,
    };
  }

  if (
    permit.sourceHash !== current.sourceHash
    || permit.reviewHash !== current.reviewHash
    || permit.token !== current.token
  ) {
    return {
      ok: false,
      reason: "permit_stale",
      message: "The Flowdown source or review changed after operator pre-flight. Return to the build chat and issue a current permit before dispatch.",
      current,
    };
  }

  return { ok: true, current };
}

export function verifyFlowdownPrebuildReadinessRecord(
  readiness: FlowdownPrebuildReadinessRecord | undefined,
  sourceHash: string,
): FlowdownReadinessVerification {
  if (
    !readiness
    || readiness.version !== 1
    || !/^[a-f0-9]{64}$/i.test(readiness.reportId ?? "")
    || typeof readiness.sourceHash !== "string"
    || !/^[a-f0-9]{64}$/i.test(readiness.ingressContractDigest ?? "")
    || typeof readiness.readyForBuild !== "boolean"
    || typeof readiness.generatedAt !== "string"
    || !Number.isFinite(Date.parse(readiness.generatedAt))
  ) {
    return {
      ok: false,
      reason: "readiness_required",
      message: "A valid prebuild result from flowdown_check_readiness is required before dispatch.",
    };
  }
  if (!readiness.readyForBuild) {
    return {
      ok: false,
      reason: "readiness_not_ready",
      message: "The recorded Flowdown readiness result is not ready for build.",
    };
  }
  if (readiness.sourceHash !== sourceHash) {
    return {
      ok: false,
      reason: "readiness_stale",
      message: "The Flowdown readiness result belongs to a different source revision.",
    };
  }
  return {
    ok: true,
    readiness: {
      version: 1,
      reportId: readiness.reportId.toLowerCase(),
      sourceHash: readiness.sourceHash,
      ingressContractDigest: readiness.ingressContractDigest.toLowerCase(),
      readyForBuild: true,
      generatedAt: readiness.generatedAt,
    },
  };
}

export function verifyFlowdownJobDispatchPermit(
  permit: FlowdownJobDispatchPermit | undefined,
  current: FlowdownOperatorPreflight,
  readiness: FlowdownPrebuildReadinessRecord | undefined,
  externalIngress: boolean,
  readinessRequired: boolean,
): FlowdownDispatchPermitVerification {
  if (
    !permit
    || permit.version !== 1
    || permit.capabilitiesReady !== true
    || !/^[a-f0-9]{64}$/i.test(permit.sourceHash ?? "")
    || !/^[a-f0-9]{64}$/i.test(permit.reviewHash ?? "")
    || !/^[a-f0-9]{64}$/i.test(permit.capabilityReportDigest ?? "")
    || typeof permit.externalIngress !== "boolean"
    || (
      readinessRequired
        ? !/^[a-f0-9]{64}$/i.test(permit.readinessReportId ?? "")
        : permit.readinessReportId !== null
    )
    || !/^[a-f0-9]{64}$/i.test(permit.token ?? "")
  ) {
    return {
      ok: false,
      reason: "dispatch_permit_required",
      message: "A final dispatch permit from a ready flowdown_check_capabilities result is required.",
    };
  }
  if (
    permit.sourceHash !== current.sourceHash
    || permit.reviewHash !== current.reviewHash
    || permit.externalIngress !== externalIngress
    || (readinessRequired && permit.readinessReportId !== readiness?.reportId)
  ) {
    return {
      ok: false,
      reason: "dispatch_permit_stale",
      message: "The Flowdown dispatch permit does not match the current source, review and readiness result.",
    };
  }
  return {
    ok: true,
    permit: {
      ...permit,
      sourceHash: permit.sourceHash.toLowerCase(),
      reviewHash: permit.reviewHash.toLowerCase(),
      capabilityReportDigest: permit.capabilityReportDigest.toLowerCase(),
      readinessReportId: permit.readinessReportId?.toLowerCase() ?? null,
      token: permit.token.toLowerCase(), // secret-scan-ok: normalises a server-issued admission nonce.
    },
  };
}

function stripOperatorPreflightSections(review: string): string {
  const lines = review.replaceAll("\r\n", "\n").split("\n");
  const kept: string[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const blockEnd = operatorPreflightBlockEnd(lines, index);
    if (blockEnd !== null) {
      // Remove one separator before the generated block. Keep content after
      // the four exact marker rows, including plain text and lower headings.
      // An old marker must never hide later operator decisions from the hash.
      const removedLeadingSeparator = kept.at(-1)?.trim() === "";
      if (removedLeadingSeparator) kept.pop();
      index = blockEnd;
      if (!removedLeadingSeparator && kept.length === 0 && lines[index + 1]?.trim() === "") {
        index += 1;
      }
      continue;
    }
    kept.push(lines[index]);
  }
  return kept.join("\n").trimEnd();
}

function operatorPreflightBlockEnd(lines: string[], start: number): number | null {
  if (!/^## Operator pre-flight\s*$/i.test(lines[start] ?? "")) return null;
  let cursor = start + 1;
  if ((lines[cursor] ?? "").trim() === "") cursor += 1;
  const patterns = [
    /^- Source SHA-256:\s*`?[a-f0-9]{64}`?\s*$/i,
    /^- Review SHA-256:\s*`?[a-f0-9]{64}`?\s*$/i,
    /^- Status:\s*complete\s*$/i,
    /^- Unresolved operator inputs:\s*[^\r\n]+\s*$/i,
  ];
  for (const pattern of patterns) {
    if (!pattern.test(lines[cursor] ?? "")) return null;
    cursor += 1;
  }
  return cursor - 1;
}
