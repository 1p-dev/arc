import { withLoopbackGateway } from "../../gateway/loopback/client.js";

export interface ResolvedSessionEffort {
  thinkingLevel: string;
  isOverride: boolean | null;
}

/** Read the runtime's canonical effective effort for a session. Older
 * runtimes do not return provenance, so isOverride remains null there. */
export async function getResolvedSessionEffort(
  sessionKey: string,
): Promise<ResolvedSessionEffort | null> {
  if (!sessionKey) return null;
  try {
    return await withLoopbackGateway(async (client) => {
      const payload = await client.request<{
        thinkingLevel?: unknown;
        thinkingLevelIsOverride?: unknown;
      }>("chat.activity", { sessionKey });
      if (typeof payload?.thinkingLevel !== "string" || !payload.thinkingLevel) return null;
      return {
        thinkingLevel: payload.thinkingLevel,
        isOverride:
          typeof payload.thinkingLevelIsOverride === "boolean"
            ? payload.thinkingLevelIsOverride
            : null,
      };
    });
  } catch {
    return null;
  }
}
