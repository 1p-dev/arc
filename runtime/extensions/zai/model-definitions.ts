import { curatedDefaultModelRef } from "player-one/plugin-sdk/provider-models";

// The curated catalogue is Z.AI's only model source: there is no list in code
// and no fallback id. The recommended row is read when asked, never at import,
// so a refreshed catalogue reaches the next call.

export const ZAI_CODING_GLOBAL_BASE_URL = "https://api.z.ai/api/coding/paas/v4";
export const ZAI_CODING_CN_BASE_URL = "https://open.bigmodel.cn/api/coding/paas/v4";
export const ZAI_GLOBAL_BASE_URL = "https://api.z.ai/api/paas/v4";
export const ZAI_CN_BASE_URL = "https://open.bigmodel.cn/api/paas/v4";

/** `zai/<id>` of Z.AI's recommended catalogue row, or undefined when the catalogue has none (onboarding then seeds no model). */
export function zaiDefaultModelRef(): string | undefined {
  return curatedDefaultModelRef("zai");
}

export function resolveZaiBaseUrl(endpoint?: string): string {
  switch (endpoint) {
    case "coding-cn":
      return ZAI_CODING_CN_BASE_URL;
    case "global":
      return ZAI_GLOBAL_BASE_URL;
    case "cn":
      return ZAI_CN_BASE_URL;
    case "coding-global":
      return ZAI_CODING_GLOBAL_BASE_URL;
    default:
      return ZAI_GLOBAL_BASE_URL;
  }
}
