// Public plugin-SDK surface for projecting the canonical Anthropic OAuth
// credential into Claude Code's on-disk credential store (acpx + `claude --print`).
// Bundled plugins (onboard-auth connect/refresh, auth-health) call this to keep
// the in-pod Claude Code login in sync with the gateway's OAuth token.
export { provisionClaudeCliFromCanonical } from "../agents/claude-cli-provision.js";
export type { ClaudeCliProvisionResult } from "../agents/cli-credentials.js";
