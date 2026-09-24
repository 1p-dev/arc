// Cloudflare AI Gateway: a proxy in front of other providers' APIs, not a model
// source of its own. Easy connects it to the gateway's Anthropic passthrough,
// so the operator's Anthropic key is forwarded to Anthropic, which serves and
// bills the request
// (https://developers.cloudflare.com/ai-gateway/usage/providers/anthropic/).
// The URL is per account and gateway, and the models are whatever the operator
// routes there, so the provider is not curated: its models are the rows the
// operator adds under models.providers.cloudflare-ai-gateway ({f3e} ruling,
// 2026-09-24).

export const CLOUDFLARE_AI_GATEWAY_PROVIDER_ID = "cloudflare-ai-gateway";

/** The gateway's Anthropic passthrough for one account and gateway, or "" when either id is missing. */
export function resolveCloudflareAiGatewayBaseUrl(params: { accountId: string; gatewayId: string }): string {
  const accountId = params.accountId.trim();
  const gatewayId = params.gatewayId.trim();
  if (!accountId || !gatewayId) {
    return "";
  }
  return `https://gateway.ai.cloudflare.com/v1/${accountId}/${gatewayId}/anthropic`;
}
