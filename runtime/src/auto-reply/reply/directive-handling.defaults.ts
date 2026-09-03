import { buildModelAliasIndex, type ModelAliasIndex } from "../../agents/model-selection.js";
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
  const route = resolveRoute({
    cfg: params.cfg,
    context: {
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
