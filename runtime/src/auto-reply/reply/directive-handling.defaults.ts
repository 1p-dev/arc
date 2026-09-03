import { buildModelAliasIndex, type ModelAliasIndex } from "../../agents/model-selection.js";
import { deriveRoutingContextFromSessionKey } from "../../agents/routing/providers.js";
import { type ResolvedRoute, resolveRoute } from "../../agents/routing/router.js";
import type { EasyConfig } from "../../config/config.js";

export function resolveDefaultModel(params: {
  cfg: EasyConfig;
  agentId?: string;
  /** Model Router context for this reply (session/channel let per-chat and channel rules match). */
  sessionKey?: string;
  messageChannel?: string;
  surface?: string;
}): {
  defaultProvider: string;
  defaultModel: string;
  aliasIndex: ModelAliasIndex;
  /** The whole route, for its per-entry thinking levels (`ResolvedRoute.thinking`). */
  route: ResolvedRoute;
} {
  // The same context the runner, the fallback list (agent-scope.ts), the
  // simulator and the session state build: the key's own scope, task, job,
  // flow and voice segments first, the caller's explicit fields over them.
  // Without the derived half a `scope=` rule matched the fallbacks and the
  // chip but never the primary of a webchat turn (mai, 2026-09-04).
  const route = resolveRoute({
    cfg: params.cfg,
    context: {
      ...deriveRoutingContextFromSessionKey(params.sessionKey),
      agentId: params.agentId,
      sessionId: params.sessionKey,
      messageChannel: params.messageChannel,
      surface: params.surface,
    },
  });
  const mainModel = route.primary;
  const defaultProvider = mainModel.provider;
  const defaultModel = mainModel.model;
  const aliasIndex = buildModelAliasIndex({
    cfg: params.cfg,
    defaultProvider,
  });
  return { defaultProvider, defaultModel, aliasIndex, route };
}
