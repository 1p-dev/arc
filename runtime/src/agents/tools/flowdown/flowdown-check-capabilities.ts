import { createHash } from "node:crypto";
import nodePath from "node:path";
import nodeFs from "node:fs";
import { parseFlow } from "../../../flowdown/lib/parser.js";
import { checkCapabilities } from "../../../flowdown/lib/capabilities.js";
import type { CapabilityReport, ParsedFlow } from "../../../flowdown/lib/types.js";
import { resolveAgentFlowPath, resolveFlowPath } from "./flowdown-lint.js";
import type { WorkspaceCallerContext } from "../../../workspaces/access.js";
import {
  digestFlowdownIngressContract,
  FlowdownIngressInputSchema,
  parseFlowdownIngressContract,
  type FlowdownIngressExpectation,
} from "../../../flowdown/ingress/contract.js";
import {
  listFlowConnectionCapabilities,
  resolveFlowdownRuntimeJsDir,
} from "../../../flowdown/runtime/artifact-runner.js";
import {
  classifyFlowdownIngress,
  flowdownIngressContractCoversProfile,
  type FlowdownSourceIngressRequirement,
} from "../../../flowdown/ingress/classify.js";
import { verifyIssuedFlowReadinessReport } from "../../../flowdown/builds/readiness-registry.js";
import { issueFlowdownJobDispatchPermit } from "../../../flowdown/builds/dispatch-permit-registry.js";
import { resolveWorkspaceIdForLocalPathSync } from "../../../jobs/model/coordination-context.js";
import { workspaceGet } from "../../../workspaces/manager.js";
import { resolveFlowdownCapabilityInventory } from "../../../flowdown/capability-inventory.js";
import {
  checkFlowdownCredentialIdentities,
  FlowdownCredentialIdentitySchema,
} from "../../../flowdown/credential-identity.js";
import { inspectCurrentFlowdownSemanticLint } from "../../../flowdown/builds/semantic-lint-registry.js";
import {
  inspectFlowdownOperatorPreflight,
  type FlowdownOperatorPreflight,
} from "../../../flowdown/builds/operator-preflight.js";
import type {
  FlowdownJobDispatchPermit,
  FlowdownPrebuildReadinessRecord,
} from "../../../orchestration/types.js";

export { inspectFlowdownOperatorPreflight };
export type { FlowdownOperatorPreflight };

export interface FlowdownReferencePaths {
  runtimeRoot: string;
  referenceCataloguePath: string;
  examplesPath: string;
  recommendedExampleName: string | null;
  recommendedExamplePath: string | null;
}

export function resolveFlowdownReferencePaths(flow?: ParsedFlow): FlowdownReferencePaths | null {
  const runtimeRoot = resolveFlowdownRuntimeJsDir();
  if (!runtimeRoot) return null;
  const referenceCataloguePath = nodePath.join(runtimeRoot, "lib", "CATALOGUE.md");
  const examplesPath = nodePath.join(runtimeRoot, "lib", "examples");
  if (!nodeFs.existsSync(referenceCataloguePath) || !nodeFs.existsSync(examplesPath)) return null;
  const recommendedExampleName = flow ? selectFlowdownReferenceExample(flow) : null;
  const candidate = recommendedExampleName
    ? nodePath.join(examplesPath, recommendedExampleName)
    : null;
  const recommendedExamplePath = candidate && nodeFs.existsSync(candidate) ? candidate : null;
  return {
    runtimeRoot,
    referenceCataloguePath,
    examplesPath,
    recommendedExampleName: recommendedExamplePath ? recommendedExampleName : null,
    recommendedExamplePath,
  };
}

function selectFlowdownReferenceExample(flow: ParsedFlow): string {
  const source = [flow.trigger, flow.descriptionLong, ...flow.steps.map((step) => step.body)].join(
    "\n",
  );
  if (flow.steps.some((step) => step.keywords.RUN_FLOW.length > 0)) {
    return "sub-flow-compose";
  }
  if (flow.entryPoint && flow.triggers.length === 0) {
    return "sub-flow-compose-child";
  }
  if (/\b(race|first response|whichever.*first)\b/iu.test(source)) {
    return "race-asks";
  }
  if (
    flow.triggers.some((trigger) => {
      const type = trigger.type.toLowerCase();
      const eventType =
        typeof trigger.raw.eventType === "string" ? trigger.raw.eventType.toLowerCase() : "";
      return type === "webhook" || eventType === "webhook.fired";
    })
  ) {
    return "webhook-triggered";
  }
  if (
    flow.triggers.some((trigger) => {
      const eventType =
        typeof trigger.raw.eventType === "string" ? trigger.raw.eventType.toLowerCase() : "";
      return eventType === "channel.message";
    }) ||
    /\b(email|message|inbox|notification)\b/iu.test(flow.trigger)
  ) {
    return "message-triage";
  }
  if (flow.steps.some((step) => step.keywords.ASK_OPERATOR.length > 0)) {
    return "approval-request";
  }
  return "batch-report";
}

function addCompileContext(
  report: CapabilityReport,
  flow: ParsedFlow,
  flowPath: string,
  sourceText: string,
  workspaceId: string,
  readiness: FlowdownPrebuildReadinessRecord | undefined,
  ingress: FlowdownIngressExpectation[] | undefined,
): CapabilityReport & {
  references: FlowdownReferencePaths | null;
  operatorPreflight: FlowdownOperatorPreflight;
  capabilityReportDigest: string;
  externalIngress: boolean;
  readinessForJobDispatch: {
    required: boolean;
    ready: boolean;
    ingressContractDigest: string | null;
    sourceRequirements: FlowdownSourceIngressRequirement[];
    unsupportedTypes: string[];
    reason?: string;
    /** The sentence behind `reason`. The code is for branching, this is for reading. */
    reasonMessage?: string;
  };
  semanticLintForJobDispatch: {
    id: string | null;
    status: "missing" | "stale" | "pending" | "pass" | "fail" | "incomplete";
    ready: boolean;
    sourceHash: string;
    reviewHash: string;
    error: string | null;
  };
  dispatchPermit: FlowdownJobDispatchPermit | null;
  dispatchPermitError: "dispatch_permit_record_failed" | null;
  readyForJobDispatch: boolean;
} {
  const operatorPreflight = inspectFlowdownOperatorPreflight(flowPath, sourceText);
  const ingressProfile = classifyFlowdownIngress(flow);
  const ingressContractDigest = ingress ? digestFlowdownIngressContract(ingress) : null;
  const contractCoversSource = flowdownIngressContractCoversProfile(ingressProfile, ingress);
  const readinessVerification =
    ingressProfile.readinessRequired && ingressContractDigest && contractCoversSource
      ? verifyIssuedFlowReadinessReport({
          readiness,
          sourceHash: operatorPreflight.sourceHash,
          flowPath,
          workspaceId,
          ingressContractDigest,
          requireFresh: true,
        })
      : null;
  const readinessReady = !ingressProfile.readinessRequired || readinessVerification?.ok === true;
  // #654: a caller that supplied NO contract is not a caller whose sealed
  // contract fails to cover the source, and calling both `ingress_contract_
  // mismatch` sent a compile coordinator -- re-running this tool only for its
  // `references` -- to the wrong remedy: its job's seal was sound, but the
  // sentence said the issued readiness report was broken, so it returned
  // preflight_incomplete before dispatching a worker. Name the two apart.
  const readinessReason =
    readinessVerification && !readinessVerification.ok
      ? readinessVerification.reason
      : ingressProfile.readinessRequired && !ingress
        ? "ingress_contract_required"
        : ingressProfile.readinessRequired && !contractCoversSource
          ? "ingress_contract_mismatch"
          : undefined;
  // The registry already composes a sentence for every verdict it refuses on;
  // reporting only its code left the caller to guess what `readiness_stale`
  // meant. Code and sentence travel as separate fields, and the sentence stays
  // the registry's (the two contract branches are this tool's own verdicts, so
  // their sentences are written here).
  const readinessReasonMessage =
    readinessVerification && !readinessVerification.ok
      ? readinessVerification.message
      : readinessReason === "ingress_contract_required"
        ? "This flow's trigger declares channel or webhook ingress, so a dispatch permit needs the sealed ingress contract passed as `ingress` -- the same entries the build chat sealed, whose digest the job's workflow snapshot names. Nothing else in this report depends on it: the capability verdict and `references` above stand."
        : readinessReason === "ingress_contract_mismatch"
          ? "The issued readiness report's ingress contract does not cover this flow's sources, so a job cannot be dispatched from it. Re-run flowdown_check_readiness for this flow."
          : undefined;
  const capabilityReportDigest = digestCapabilityReport(report);
  const semanticLint = inspectCurrentFlowdownSemanticLint({
    sourceHash: operatorPreflight.sourceHash,
    reviewHash: operatorPreflight.reviewHash,
    flowPath,
    workspaceId,
  });
  const semanticLintReady = semanticLint.status === "pass";
  const dispatchReady =
    report.ready && operatorPreflight.status === "complete" && readinessReady && semanticLintReady;
  let dispatchPermit: FlowdownJobDispatchPermit | null = null;
  let dispatchIssueFailed = false;
  if (dispatchReady) {
    try {
      dispatchPermit = issueFlowdownJobDispatchPermit({
        sourceHash: operatorPreflight.sourceHash,
        reviewHash: operatorPreflight.reviewHash,
        capabilityReportDigest,
        externalIngress: ingressProfile.external,
        readinessReportId:
          ingressProfile.readinessRequired && readinessVerification?.ok
            ? readinessVerification.readiness.reportId
            : null,
        flowPath,
        workspaceId,
      });
    } catch {
      dispatchIssueFailed = true;
    }
  }
  return {
    ...report,
    references: resolveFlowdownReferencePaths(flow),
    operatorPreflight,
    capabilityReportDigest,
    externalIngress: ingressProfile.external,
    readinessForJobDispatch: {
      required: ingressProfile.readinessRequired,
      ready: readinessReady,
      ingressContractDigest,
      sourceRequirements: ingressProfile.requirements,
      unsupportedTypes: ingressProfile.unsupportedTypes,
      ...(readinessReason ? { reason: readinessReason } : {}),
      ...(readinessReasonMessage ? { reasonMessage: readinessReasonMessage } : {}),
    },
    semanticLintForJobDispatch: {
      id: semanticLint.id,
      status: semanticLint.status,
      ready: semanticLintReady,
      sourceHash: semanticLint.sourceHash,
      reviewHash: semanticLint.reviewHash,
      error: semanticLint.error,
    },
    dispatchPermit,
    dispatchPermitError: dispatchIssueFailed ? "dispatch_permit_record_failed" : null,
    readyForJobDispatch: dispatchPermit !== null,
  };
}

function digestCapabilityReport(report: CapabilityReport): string {
  const capabilities = [...report.declared, ...report.implicit]
    .map((entry) => ({
      id: entry.id,
      kind: entry.kind,
      name: entry.name,
      available: entry.available,
    }))
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  return createHash("sha256")
    .update(
      JSON.stringify({
        version: 1,
        file: report.file,
        flow: report.flow,
        capabilities,
        missing: report.missing,
        ready: report.ready,
      }),
    )
    .digest("hex");
}

export const FlowdownCheckCapabilitiesInput = {
  type: "object",
  required: ["path"],
  properties: {
    path: {
      type: "string",
      description:
        "Path to a FLOW.md file (V2 layout: `flows/<name>/FLOW.md`). Relative to the workspace root unless absolute.",
    },
    workspaceId: {
      type: "string",
      description:
        "Optional Workspace id or slug. Relative paths resolve inside it and its project access is enforced.",
    },
    available: {
      type: "array",
      items: { type: "string" },
      description:
        "Optional restriction to capability identifiers the server must also verify, e.g. " +
        '["skill:send-email","tool:crm","channel:operator"]. ' +
        "Bare names (without kind prefix) also match. This list can narrow the " +
        "server inventory but cannot assert that a capability exists.",
    },
    readiness: {
      type: "object",
      description:
        "Exact source-bound prebuild record returned by flowdown_check_readiness. Required for external ingress before a final dispatch permit can be issued.",
      required: [
        "version",
        "reportId",
        "sourceHash",
        "ingressContractDigest",
        "readyForBuild",
        "generatedAt",
      ],
      properties: {
        version: { type: "number", enum: [1] },
        reportId: { type: "string" },
        sourceHash: { type: "string" },
        ingressContractDigest: { type: "string" },
        readyForBuild: { type: "boolean" },
        generatedAt: { type: "string" },
      },
    },
    ingress: {
      ...FlowdownIngressInputSchema,
      description:
        "The exact channel or webhook ingress contract checked by flowdown_check_readiness. Required with readiness so the final permit cannot be issued from evidence for another ingress.",
    },
    credentials: {
      type: "array",
      description:
        "Credential identities you resolved in this chat, one per credential the flow uses. Two shapes, exactly. " +
        'Catalogue connection: {name, connectionRef: {source: "connection", provider: "easy", adapter, id}, capability, access?} -- ' +
        'capability is the adapter\'s published capability id (lowercase letters, digits, hyphens: e.g. "gmail", "calendar", "drive"), ' +
        'and the access level is the separate access field ("readonly" | "readwrite"); "gmail.readonly" is not an id. ' +
        "Long-tail service with no adapter: {name, bindingId, consumer, purpose}, minted FOR the flow -- a binding minted in this chat is the agent's and a flow cannot open it. " +
        "Pass the same list to job_create: the compiler cannot reach the catalogue, so an identity left out or mis-shaped here is a build refused after the artifact and its tests are written.",
      items: FlowdownCredentialIdentitySchema,
    },
  },
};

/**
 * Tool factory for flowdown_check_capabilities.
 *
 * Takes a flow file and resolves its declared and implicit requirements
 * against the current server inventory.
 */
export function createFlowdownCheckCapabilitiesTool(
  workspaceDir: string,
  callerContext: WorkspaceCallerContext = {},
) {
  return {
    name: "flowdown_check_capabilities",
    label: "Flowdown Check Capabilities",
    description:
      "Verify a Flowdown flow's required tools and skills are " +
      "available. Reads the ## Requires section and also derives implicit " +
      "needs from RUN SKILL, ASK OPERATOR, and RUN JOB keywords. Returns a " +
      "JSON report indicating which capabilities are missing, plus the resolved " +
      "runtime catalogue and examples paths for compiler workers. It also validates the " +
      "operator-present pre-flight marker in sibling REVIEW.md, the completed semantic lint result, " +
      "the exact issued channel or webhook " +
      "ingress contract when required, and the current source hash. Only a result with " +
      "readyForJobDispatch=true carries the server-issued permit required by job_create.",
    parameters: FlowdownCheckCapabilitiesInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const rawPath = params.path as string;
      if (!rawPath) {
        return { content: [{ type: "text", text: JSON.stringify({ error: "missing_path" }) }] };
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
        const code = (error as { code?: string }).code;
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: "workspace_access_failed",
                ...(code ? { code } : {}),
                message: (error as Error).message,
              }),
            },
          ],
        };
      }
      if (!nodeFs.existsSync(resolved)) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ error: "not_found", message: `No flow file at "${rawPath}"` }),
            },
          ],
        };
      }

      // #604: refuse an incomplete credential identity HERE, in the chat where
      // the operator is present and the catalogue is visible. Letting it through
      // costs a full compile -- the artifact, its tests and its scenarios all
      // pass, and `flow_build` then refuses a manifest that names a capability
      // with nothing to bind it to.
      const catalogueCapabilities = await listFlowConnectionCapabilities();
      const credentialCheck = checkFlowdownCredentialIdentities(params.credentials, {
        catalogueAdapters: Object.keys(catalogueCapabilities),
        catalogueCapabilities,
      });
      if (!credentialCheck.ok) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: credentialCheck.error,
                message: credentialCheck.message,
                readyForJobDispatch: false,
              }),
            },
          ],
        };
      }

      const requested = parseCapabilityRestriction(params.available);

      let ingress: FlowdownIngressExpectation[] | undefined;
      if (params.ingress !== undefined) {
        try {
          ingress = parseFlowdownIngressContract(params.ingress);
        } catch (error) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: "invalid_ingress",
                  message: (error as Error).message,
                }),
              },
            ],
          };
        }
      }

      const content = nodeFs.readFileSync(resolved, "utf-8");
      const flow = parseFlow(content, nodePath.basename(resolved));
      const workspaceId =
        resolveWorkspaceIdForLocalPathSync(workspaceRoot) ??
        (typeof params.workspaceId === "string" ? params.workspaceId.trim() : "");
      const available = await resolveFlowdownCapabilityInventory(flow, {
        workspaceDir: workspaceRoot,
        workspaceId,
        agentId: callerContext.agentId,
        sessionKey: callerContext.sessionKey,
        projectId: callerContext.projectId,
        requested,
      });
      const report = addCompileContext(
        checkCapabilities(flow, available),
        flow,
        resolved,
        content,
        workspaceId,
        params.readiness as FlowdownPrebuildReadinessRecord | undefined,
        ingress,
      );

      return { content: [{ type: "text", text: JSON.stringify(report, null, 2) }] };
    },
  };
}

/**
 * Gateway method handler for flowdown.checkCapabilities -- called by the UI.
 * Accepts either an absolute path or a workspace-relative path plus
 * workspaceId. Tolerant of accidentally double-joined paths via the
 * shared resolveFlowPath helper.
 */
export async function handleFlowdownCheckCapabilities({ params, respond }: any) {
  const rawPath = params?.path as string | undefined;
  const workspaceId = params?.workspaceId as string | undefined;
  if (!rawPath) return respond(false, { error: "missing_path" });

  const resolved = await resolveFlowPath(rawPath, workspaceId);
  if (!nodeFs.existsSync(resolved)) {
    return respond(false, { error: "not_found", message: `No flow file at "${resolved}"` });
  }

  const requested = parseCapabilityRestriction(params.available);
  let ingress: FlowdownIngressExpectation[] | undefined;
  if (params.ingress !== undefined) {
    try {
      ingress = parseFlowdownIngressContract(params.ingress);
    } catch (error) {
      return respond(false, { error: "invalid_ingress", message: (error as Error).message });
    }
  }

  const content = nodeFs.readFileSync(resolved, "utf-8");
  const flow = parseFlow(content, nodePath.basename(resolved));
  const workspace = workspaceId ? await workspaceGet(workspaceId) : null;
  const canonicalWorkspaceId = workspace?.id ?? workspaceId ?? "";
  const available = await resolveFlowdownCapabilityInventory(flow, {
    workspaceDir: workspace?.localPath ?? nodePath.dirname(nodePath.dirname(resolved)),
    workspaceId: canonicalWorkspaceId,
    requested,
  });
  const report = addCompileContext(
    checkCapabilities(flow, available),
    flow,
    resolved,
    content,
    canonicalWorkspaceId,
    params.readiness as FlowdownPrebuildReadinessRecord | undefined,
    ingress,
  );

  respond(true, report);
}

function parseCapabilityRestriction(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string");
}
