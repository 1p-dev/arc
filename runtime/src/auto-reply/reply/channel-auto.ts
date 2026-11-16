/**
 * Auto for a chat that arrives on a messaging channel (Frank, 2026-11-16:
 * channel chats ask Auto as web chats do, on their first message; scheduled
 * jobs never do). The reply path calls this once its route is settled and
 * before it reads the chat's pin, so Auto's pin serves this turn. The ask is
 * the web app's own (agents/auto-model/ask.ts), loaded only when a chat may
 * ask, so the reply path does not carry the decision service otherwise.
 */

import { autoMayAsk } from "../../agents/auto-model/due.js";
import type { RoutingContext } from "../../agents/routing/providers.js";
import type { ResolvedRoute } from "../../agents/routing/router.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { createTaggedLogger } from "../../logging/tagged-log.js";
import { isControlCommandMessage } from "../command-detection.js";

const log = createSubsystemLogger("auto-reply");
const autoLog = createTaggedLogger(log, "auto-model");

let askRuntimePromise: Promise<typeof import("../../agents/auto-model/ask.runtime.js")> | undefined;
let storeRuntimePromise: Promise<typeof import("../../config/sessions/store.runtime.js")> | undefined;

function loadAskRuntime() {
  askRuntimePromise ??= import("../../agents/auto-model/ask.runtime.js");
  return askRuntimePromise;
}

function loadStoreRuntime() {
  storeRuntimePromise ??= import("../../config/sessions/store.runtime.js");
  return storeRuntimePromise;
}

export async function askAutoForChannelTurn(params: {
  cfg: PlayerOneConfig;
  agentId: string | undefined;
  agentDir: string;
  sessionEntry: SessionEntry | undefined;
  sessionStore: Record<string, SessionEntry> | undefined;
  sessionKey: string | undefined;
  storePath: string | undefined;
  route: ResolvedRoute;
  routingContext: RoutingContext;
  /** The message's own text, which the decision model reads. */
  prompt: string;
  /** This run names its model: a sentry's model, or the model the operator set for the channel. */
  runNamesModel: boolean;
  /** A turn no person sent (a sentry's): Auto reads no message of theirs. */
  automated: boolean;
}): Promise<void> {
  if (params.automated || !autoMayAsk(params.sessionEntry, params.route)) {
    return;
  }
  // A command (`/status`, `/model …`) is no request to choose a model for.
  if (isControlCommandMessage(params.prompt, params.cfg)) {
    return;
  }
  const { sessionStore, sessionKey, storePath } = params;
  const { askAutoBeforeTurn } = await loadAskRuntime();
  await askAutoBeforeTurn({
    cfg: params.cfg,
    agentDir: params.agentDir,
    agentId: params.agentId,
    entry: params.sessionEntry,
    sessionKey,
    canPersist: Boolean(sessionStore && sessionKey && storePath),
    route: params.route,
    routingContext: params.routingContext,
    prompt: params.prompt,
    callerNamedModel: params.runNamesModel,
    persist: async (entry) => {
      if (!sessionStore || !sessionKey || !storePath) {
        return;
      }
      sessionStore[sessionKey] = entry;
      // The same point write the reply path's pin reset uses (model-selection.ts).
      const { upsertSessionStoreEntry } = await loadStoreRuntime();
      await upsertSessionStoreEntry({ storePath, sessionKey, entry, preserveLoadState: true });
    },
    log,
    autoLog,
  });
}
