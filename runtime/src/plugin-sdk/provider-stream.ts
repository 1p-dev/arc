// Public stream-wrapper helpers for provider plugins.

export type { ThinkLevel } from "../auto-reply/thinking.js";
export { stream, streamSimple } from "../agents/pi-api-registry.js";
export { resolveProviderAttributionHeaders } from "../agents/provider-attribution.js";
export {
  ProviderCredentialValidationError,
  ProviderCredentialValidationUnavailableError,
} from "../agents/providers/provider-credential-validation.js";
export { readStreamAuthProfileId } from "../agents/providers/served-model-capture.js";
export { buildStreamErrorAssistantMessage } from "../agents/stream-message-shared.js";
export { SYSTEM_ENTRY_WIRE_STAMP } from "../agents/system-message-context.js";

export {
  createBedrockNoCacheWrapper,
  isAnthropicBedrockModel,
} from "../agents/pi-embedded-runner/anthropic-stream-wrappers.js";
export { createBedrockRequestShapeWrapper } from "../agents/pi-embedded-runner/bedrock-request-shape.js";
export { createCatalogueReasoningEffortWrapper } from "../agents/pi-embedded-runner/catalogue-reasoning-effort.js";
export {
  createGoogleThinkingPayloadWrapper,
  sanitizeGoogleThinkingPayload,
} from "../agents/pi-embedded-runner/google-stream-wrappers.js";
export {
  createMoonshotThinkingWrapper,
  resolveMoonshotThinkingType,
} from "../agents/pi-embedded-runner/moonshot-stream-wrappers.js";
export {
  createOpenAIAttributionHeadersWrapper,
  createOpenAICodexDeveloperInstructionsWrapper,
  createOpenAICodexEffortWrapper,
  createOpenAIDefaultTransportWrapper,
  createOpenAIResponsesContextManagementWrapper,
  createOpenAIServiceTierWrapper,
  resolveOpenAIServiceTier,
} from "../agents/pi-embedded-runner/openai-stream-wrappers.js";
export {
  getOpenRouterModelCapabilities,
  loadOpenRouterModelCapabilities,
} from "../agents/pi-embedded-runner/openrouter-model-capabilities.js";
export { promptCacheRoutingKey } from "../agents/pi-embedded-runner/prompt-cache-key.js";
export {
  createAnthropicToolsCacheWrapper,
  getEphemeralModelContent,
  getFinalSystemContextForCache,
  isProxyReasoningUnsupported,
  normalizeProxyReasoningPayload,
  placeFinalMessageCacheMarkerOnStableContent,
  splitFinalSystemContextCacheBlock,
  type AnthropicCacheControl,
} from "../agents/pi-embedded-runner/proxy-stream-wrappers.js";
export {
  readStreamAgentId,
  streamWithPayloadPatch,
  withStreamAgentId,
} from "../agents/pi-embedded-runner/stream-payload-utils.js";
export {
  createToolStreamWrapper,
  createZaiEffortWrapper,
  createZaiToolStreamWrapper,
} from "../agents/pi-embedded-runner/zai-stream-wrappers.js";
