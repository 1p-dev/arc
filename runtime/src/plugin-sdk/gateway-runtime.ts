// Public gateway/client helpers for plugins that talk to the host runtime surface.

export * from "../gateway/channel-status-patches.js";
export { GatewayClient } from "../gateway/client.js";
export {
  getLocalRuntimeGatewayCapabilityMetadata,
  issueLocalRuntimeGatewayCapability,
  LOCAL_RUNTIME_GATEWAY_HTTP_OPERATIONS,
  pruneLocalRuntimeGatewayCapabilities,
  revokeLocalRuntimeGatewayCapability,
} from "../gateway/local-runtime-capability.js";
export type {
  IssuedLocalRuntimeGatewayCapability,
  IssueLocalRuntimeGatewayCapabilityInput,
  LocalRuntimeGatewayCapabilityMetadata,
  LocalRuntimeGatewayHttpOperation,
} from "../gateway/local-runtime-capability.js";
export {
  createOperatorApprovalsGatewayClient,
  DISCORD_EXEC_APPROVALS_CLIENT_DISPLAY_NAME,
  resolveOperatorChannelExecApproval,
  startExecApprovalHandlerSafely,
} from "../gateway/operator-approvals-client.js";
export type { EventFrame } from "../gateway/protocol/index.js";
export { isChannelOperatorIdentity, isGroupChannelConversation } from "../infra/exec-approval-chat-approver.js";
