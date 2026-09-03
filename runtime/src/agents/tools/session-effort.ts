import { withLoopbackGateway } from "../../gateway/loopback/client.js";

export interface ResolvedSessionEffort {
  thinkingLevel: string;
  isOverride: boolean | null;
  /** Which tier of the thinking ladder answered (canon/thinking-precedence.ts); null on a runtime that does not say. */
  source: string | null;
  /** The rule whose chain entry set the level, when `source` is "entry" on a rule. */
  ruleId: string | null;
}

/** Read the runtime's canonical effective effort for a session. Older
 * runtimes do not return provenance, so isOverride remains null there. */
export async function getResolvedSessionEffort(sessionKey: string): Promise<ResolvedSessionEffort | null> {
  if (!sessionKey) {
    return null;
  }
  try {
    return await withLoopbackGateway(async (client) => {
      const payload = await client.request<{
        thinkingLevel?: unknown;
        thinkingLevelIsOverride?: unknown;
        thinkingLevelSource?: unknown;
        thinkingLevelRuleId?: unknown;
      }>("chat.activity", { sessionKey });
      if (typeof payload?.thinkingLevel !== "string" || !payload.thinkingLevel) {
        return null;
      }
      return {
        thinkingLevel: payload.thinkingLevel,
        isOverride: typeof payload.thinkingLevelIsOverride === "boolean" ? payload.thinkingLevelIsOverride : null,
        source: typeof payload.thinkingLevelSource === "string" ? payload.thinkingLevelSource : null,
        ruleId: typeof payload.thinkingLevelRuleId === "string" ? payload.thinkingLevelRuleId : null,
      };
    });
  } catch {
    return null;
  }
}
