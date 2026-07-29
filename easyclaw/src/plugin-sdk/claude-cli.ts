// Public plugin-SDK surface for projecting a canonical OAuth credential into a
// coding harness's on-disk CLI login (acpx + the CLI's own non-interactive mode).
// Bundled plugins (onboard-auth connect/refresh, auth-health) call these to keep the
// in-pod harness login in sync with the gateway's OAuth token.
//
// `provisionCliFromCanonical(harness)` is the generic bridge (claude/codex);
// `provisionClaudeCliFromCanonical` is the back-compat Claude-only wrapper.
export {
  hasCanonicalCliCredentialFile,
  provisionCliFromCanonical,
  provisionClaudeCliFromCanonical,
  resolveCanonicalCliHarness,
  stageCliCredentialForRuntime,
} from "../agents/claude-cli-provision.js";
export type {
  CliHarness,
  StagedCliCredentialProjection,
} from "../agents/claude-cli-provision.js";
export type { ClaudeCliProvisionResult, CliProvisionResult } from "../agents/cli-credentials.js";
