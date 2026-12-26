import { buildModelAliasIndex, type ModelAliasIndex } from "../../agents/model-selection.js";
import { deriveRoutingContextFromSessionKey, type RoutingContext } from "../../agents/routing/providers.js";
import { type ResolvedRoute, resolveRoute } from "../../agents/routing/router.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionPoolAssignedBy } from "../../config/sessions/types.js";
import { readSessionProjectId } from "../../projects/pool-read.js";

export function resolveDefaultModel(params: {
  cfg: PlayerOneConfig;
  agentId?: string;
  /** Model Router context for this reply (session/channel let per-chat and channel rules match). */
  sessionKey?: string;
  messageChannel?: string;
  surface?: string;
  poolId?: string;
  sessionPoolAssignedBy?: SessionPoolAssignedBy;
  sessionPoolInheritedFromOperator?: true;
  sessionPoolProofUnreadable?: true;
  projectId?: string;
  /** The account the chat is on. */
  chatAccount?: string;
}): {
  /**
   * The route's provider, which a bare id in a directive is read against.
   * Empty when the route names no model: a bare id then resolves through the
   * catalogue (resolveBareModelRef).
   */
  defaultProvider: string;
  /**
   * The route's model. Undefined when the route names none (no provider
   * connected): a chat pin can still supply one, and the reply refuses before
   * dispatch when nothing does.
   */
  defaultModel: string | undefined;
  aliasIndex: ModelAliasIndex;
  /** The whole route, for its per-entry thinking levels (`ResolvedRoute.thinking`). */
  route: ResolvedRoute;
  /** The context the route was asked with, which Auto's ask resolves the operator's work routes in. */
  routingContext: RoutingContext;
} {
  // The same context the runner, the fallback list (agent-scope.ts), the
  // simulator and the session state build: the key's own scope, task, job,
  // flow and voice segments first, the caller's explicit fields over them.
  // Without the derived half a `scope=` rule matched the fallbacks and the
  // chip but never the primary of a webchat turn (mai, 2026-09-04).
  const poolId = params.poolId?.trim();
  const projectId =
    params.projectId?.trim() || (params.sessionKey ? readSessionProjectId(params.sessionKey) : undefined);
  const routingContext: RoutingContext = {
    ...deriveRoutingContextFromSessionKey(params.sessionKey),
    agentId: params.agentId,
    sessionId: params.sessionKey,
    messageChannel: params.messageChannel,
    surface: params.surface,
    ...(poolId ? { poolId } : {}),
    ...(poolId && params.sessionPoolAssignedBy ? { sessionPoolAssignedBy: params.sessionPoolAssignedBy } : {}),
    ...(poolId && params.sessionPoolInheritedFromOperator ? { sessionPoolInheritedFromOperator: true as const } : {}),
    ...(poolId && params.sessionPoolProofUnreadable ? { sessionPoolProofUnreadable: true as const } : {}),
    ...(projectId ? { projectId } : {}),
    ...(params.chatAccount ? { chatAccount: params.chatAccount } : {}),
  };
  const route = resolveRoute({ cfg: params.cfg, context: routingContext });
  const mainModel = route.primary;
  const defaultProvider = mainModel?.provider ?? "";
  const defaultModel = mainModel?.model;
  const aliasIndex = buildModelAliasIndex({
    cfg: params.cfg,
    defaultProvider: defaultProvider || undefined,
  });
  return { defaultProvider, defaultModel, aliasIndex, route, routingContext };
}
