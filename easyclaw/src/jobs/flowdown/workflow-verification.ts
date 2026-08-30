import fs from "node:fs";

import { parseFlow } from "../../flowdown/lib/parser.js";
import { resolveWorkspaceIdForLocalPathSync } from "../model/coordination-context.js";
import { classifyFlowdownCompileComplexity, verifyFlowdownOperatorPreflightPermit } from "../../flowdown/builds/operator-preflight.js";
import { classifyFlowdownIngress, type FlowdownIngressProfile } from "../../flowdown/ingress/classify.js";
import { verifyIssuedFlowReadinessReport } from "../../flowdown/builds/readiness-registry.js";
import { verifyIssuedFlowdownJobDispatchPermit } from "../../flowdown/builds/dispatch-permit-registry.js";
import { verifyFlowdownRevisionBase } from "../../flowdown/builds/revision.js";
import { listFlowConnectionCapabilities } from "../../flowdown/runtime/artifact-runner.js";
import type { FlowdownCompileWorkflow, FlowdownCompileWorkflowRequest } from "../../orchestration/types.js";
import type { WorkspaceCallerContext } from "../../workspaces/access.js";
import { checkFlowdownCredentialIdentities } from "../../flowdown/credential-identity.js";
import { resolveAgentFlowPath } from "../../agents/tools/flowdown/flowdown-lint.js";

export type FlowdownWorkflowVerificationResult =
  | { ok: true; workflow: FlowdownCompileWorkflow; flowName: string }
  | {
      ok: false;
      error: string;
      message: string;
      preflightStatus?: string;
    };

/** Verify caller-supplied workflow records and produce the server-owned snapshot. */
export async function verifyFlowdownWorkflowRequest(input: {
  workflow: FlowdownCompileWorkflowRequest;
  workspaceDir: string;
  callerContext: WorkspaceCallerContext;
  projectId: string;
  allowConsumedByJobId?: string;
}): Promise<FlowdownWorkflowVerificationResult> {
  if (input.workflow.kind !== "flowdown-compile") {
    return failure(
      "flowdown_preflight_required",
      "A Flowdown workflow requires a structured permit from flowdown_check_capabilities.",
    );
  }

  const operation = input.workflow.operation ?? "compile";
  if (operation !== "compile" && operation !== "revise") {
    return failure(
      "flowdown_operation_invalid",
      "Flowdown workflow operation must be compile or revise.",
    );
  }
  // #604: the seal is the only channel that reaches the compiler worker, so an
  // identity that is incomplete here becomes a build refused after the artifact
  // is written and every test has passed.
  const catalogueCapabilities = await listFlowConnectionCapabilities();
  const credentialCheck = checkFlowdownCredentialIdentities(input.workflow.credentials, {
    catalogueAdapters: Object.keys(catalogueCapabilities),
    catalogueCapabilities,
  });
  if (!credentialCheck.ok) return failure(credentialCheck.error, credentialCheck.message);

  const baseBuildId = input.workflow.baseBuildId?.trim() || null;
  if (operation === "revise" && !baseBuildId) {
    return failure(
      "flowdown_revision_base_required",
      "A Flowdown revision must name the current accepted build it is correcting.",
    );
  }
  if (operation === "compile" && baseBuildId) {
    return failure(
      "flowdown_revision_base_unexpected",
      "baseBuildId is used only with operation revise.",
    );
  }

  let resolvedFlowPath: string;
  let flowWorkspaceRoot: string;
  try {
    const resolution = await resolveAgentFlowPath({
      rawPath: input.workflow.flowPath,
      workspaceId: input.workflow.workspaceId,
      workspaceDir: input.workspaceDir,
      context: { ...input.callerContext, projectId: input.projectId },
    });
    resolvedFlowPath = resolution.resolved;
    flowWorkspaceRoot = resolution.workspaceRoot;
  } catch (error) {
    return failure(
      "flowdown_preflight_invalid",
      `The Flowdown source could not be resolved for this Project: ${error instanceof Error ? error.message : String(error)}.`,
    );
  }

  const verification = verifyFlowdownOperatorPreflightPermit(
    resolvedFlowPath,
    input.workflow.operatorPreflight,
  );
  if (!verification.ok) {
    const error =
      verification.reason === "permit_invalid"
        ? "flowdown_preflight_required"
        : verification.reason === "permit_stale"
          ? "flowdown_preflight_stale"
          : verification.reason === "preflight_incomplete"
            ? "flowdown_preflight_incomplete"
            : "flowdown_preflight_invalid";
    return {
      ok: false,
      error,
      message: verification.message,
      preflightStatus: verification.current?.status,
    };
  }

  let ingressProfile: FlowdownIngressProfile;
  let complexity: ReturnType<typeof classifyFlowdownCompileComplexity>;
  let flowName: string;
  try {
    const parsedFlow = parseFlow(fs.readFileSync(resolvedFlowPath, "utf8"), "FLOW.md");
    ingressProfile = classifyFlowdownIngress(parsedFlow);
    complexity = classifyFlowdownCompileComplexity(parsedFlow);
    flowName = parsedFlow.name;
  } catch {
    return failure(
      "flowdown_preflight_stale",
      "The Flowdown source could not be read and classified. Return to the build chat and repeat pre-flight.",
    );
  }

  const canonicalWorkspaceId =
    resolveWorkspaceIdForLocalPathSync(flowWorkspaceRoot) ??
    input.workflow.workspaceId?.trim() ??
    "";
  if (operation === "revise") {
    const revisionBase = verifyFlowdownRevisionBase({
      baseBuildId: baseBuildId!,
      workspaceId: canonicalWorkspaceId,
      flowName,
      flowPath: resolvedFlowPath,
    });
    if (!revisionBase.ok) {
      return failure(`flowdown_${revisionBase.reason}`, revisionBase.message);
    }
  }

  let verifiedReadiness = input.workflow.readiness;
  if (ingressProfile.readinessRequired) {
    const readinessVerification = verifyIssuedFlowReadinessReport({
      readiness: input.workflow.readiness,
      sourceHash: verification.current.sourceHash,
      flowPath: resolvedFlowPath,
      workspaceId: canonicalWorkspaceId,
      ingressContractDigest: input.workflow.readiness?.ingressContractDigest ?? "",
      requireFresh: true,
    });
    if (!readinessVerification.ok) {
      const error =
        readinessVerification.reason === "readiness_not_ready"
          ? "flowdown_readiness_not_ready"
          : readinessVerification.reason === "readiness_stale"
            ? "flowdown_readiness_stale"
            : readinessVerification.reason === "readiness_not_issued"
              ? "flowdown_readiness_not_issued"
              : readinessVerification.reason === "readiness_expired"
                ? "flowdown_readiness_expired"
                : "flowdown_readiness_required";
      return failure(
        error,
        `${readinessVerification.message} Complete the ingress check interactively in the build chat.`,
      );
    }
    verifiedReadiness = readinessVerification.readiness;
  } else {
    verifiedReadiness = undefined;
  }

  const dispatchVerification = verifyIssuedFlowdownJobDispatchPermit({
    permit: input.workflow.dispatchPermit,
    current: verification.current,
    readiness: verifiedReadiness,
    externalIngress: ingressProfile.external,
    readinessRequired: ingressProfile.readinessRequired,
    flowPath: resolvedFlowPath,
    workspaceId: canonicalWorkspaceId,
    allowConsumedByJobId: input.allowConsumedByJobId,
  });
  if (!dispatchVerification.ok) {
    const error =
      dispatchVerification.reason === "dispatch_permit_stale"
        ? "flowdown_dispatch_permit_stale"
        : dispatchVerification.reason === "dispatch_permit_not_issued"
          ? "flowdown_dispatch_permit_not_issued"
          : dispatchVerification.reason === "dispatch_permit_expired"
            ? "flowdown_dispatch_permit_expired"
            : dispatchVerification.reason === "dispatch_permit_consumed"
              ? "flowdown_dispatch_permit_consumed"
              : "flowdown_dispatch_permit_required";
    return failure(error, dispatchVerification.message);
  }

  return {
    ok: true,
    flowName,
    workflow: {
      kind: "flowdown-compile",
      operation,
      ...(baseBuildId ? { baseBuildId } : {}),
      flowPath: resolvedFlowPath,
      workspaceId: canonicalWorkspaceId || undefined,
      operatorPreflight: {
        version: 1,
        sourceHash: verification.current.sourceHash,
        reviewHash: verification.current.reviewHash,
        token: verification.current.token!, // secret-scan-ok: carries a verified admission nonce.
      },
      readiness: verifiedReadiness,
      dispatchPermit: dispatchVerification.permit,
      ...(credentialCheck.credentials.length > 0
        ? { credentials: credentialCheck.credentials }
        : {}),
      verification: {
        version: 1,
        operation,
        baseBuildId,
        verifiedAt: new Date().toISOString(),
        sourceHash: verification.current.sourceHash,
        reviewHash: verification.current.reviewHash,
        capabilityReportDigest: dispatchVerification.permit.capabilityReportDigest,
        externalIngress: ingressProfile.external,
        readinessRequired: ingressProfile.readinessRequired,
        readinessReportId: verifiedReadiness?.reportId ?? null,
        ingressContractDigest: verifiedReadiness?.ingressContractDigest ?? null,
        flowPath: resolvedFlowPath,
        workspaceId: canonicalWorkspaceId,
        complexity,
      },
    },
  };
}

function failure(error: string, message: string): FlowdownWorkflowVerificationResult {
  return { ok: false, error, message };
}
