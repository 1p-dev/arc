/**
 * Compiling, accepting and smoke-testing a Flowdown build.
 *
 * The entry point only. The work is in seven siblings, split under rule 10 with
 * its two controls -- coverage (every non-blank line of the original in exactly
 * one module) and identity (each body re-derived from the original's ranges and
 * compared). Each sibling exports everything it declares; what is internal to
 * the build runtime is internal by being absent from THIS surface, so the split
 * needed no per-name judgement about what to hide.
 *
 * The surface below is pinned by platform-tests/unit/flow-build-acceptance-gates.ts. A
 * split loses exports as easily as it gains them, and nothing else in the
 * ladder would see it.
 *
 *   build-admission    the admission marker and the credential-executor slot
 *   build-run          runFlowBuild and its acceptance assertions
 *   build-patch        runFlowPatchConfig and runFlowInstantiate
 *   build-inputs       what a build declares: smoke cases, build info, coverage
 *   build-security     the agent-safe scan and the credential-use gate
 *   acceptance-smoke   running the smoke, including the v4 tape-reply path
 *   build-shared       trigger state, the email allow-list, two generics
 */

export {
  runAcceptanceSmoke,
  runAcceptanceSmokeSuite,
} from "./acceptance-smoke.js";
export {
  createFlowdownCompilerBuildAdmission,
  executeInstalledFlowRuntimeCredentialRequest,
  setFlowRuntimeCredentialExecutor,
} from "./build-admission.js";
export type {
  FlowRuntimeCredentialExecutor,
  FlowRuntimeCredentialExecutorInput,
  FlowdownBuildAdmission,
} from "./build-admission.js";
export {
  runFlowInstantiate,
  runFlowPatchConfig,
} from "./build-patch.js";
export {
  assertFlowdownModernBuildAcceptance,
  runFlowBuild,
} from "./build-run.js";
export {
  collectFlowArtifactSecurityFindings,
  validateAgentSafeFlowArtifact,
  validateDeclaredCredentialsAreUsed,
} from "./build-security.js";
export type {
  FlowArtifactSecurityFinding,
} from "./build-security.js";
export {
  isEmailSenderAllowed,
  resolveAcceptedBuildTriggerState,
} from "./build-shared.js";
