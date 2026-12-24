import type { loadConfig } from "player-one/plugin-sdk/config-runtime";
import { resolveStorePath, updateLastRoute } from "player-one/plugin-sdk/config-runtime";
import type { MsgContext } from "player-one/plugin-sdk/reply-runtime";
import { formatError } from "../../session.js";

export function trackBackgroundTask(backgroundTasks: Set<Promise<unknown>>, task: Promise<unknown>) {
  backgroundTasks.add(task);
  void task.finally(() => {
    backgroundTasks.delete(task);
  });
}

/**
 * Write the chat's last route, making its row when it has none. Never rejects: a failed write is a warning. Wait for it
 * before dispatching a message into the same chat: a row made while that message opens the chat has another session id,
 * and the message is refused.
 */
export function updateLastRouteInBackground(params: {
  cfg: ReturnType<typeof loadConfig>;
  backgroundTasks: Set<Promise<unknown>>;
  storeAgentId: string;
  sessionKey: string;
  channel: "whatsapp";
  to: string;
  accountId?: string;
  ctx?: MsgContext;
  warn: (obj: unknown, msg: string) => void;
}): Promise<unknown> {
  const storePath = resolveStorePath(params.cfg.session?.store, {
    agentId: params.storeAgentId,
  });
  const task = updateLastRoute({
    storePath,
    sessionKey: params.sessionKey,
    deliveryContext: {
      channel: params.channel,
      to: params.to,
      accountId: params.accountId,
    },
    ctx: params.ctx,
  }).catch((err) => {
    params.warn(
      {
        error: formatError(err),
        storePath,
        sessionKey: params.sessionKey,
        to: params.to,
      },
      "failed updating last route",
    );
  });
  trackBackgroundTask(params.backgroundTasks, task);
  return task;
}

export function awaitBackgroundTasks(backgroundTasks: Set<Promise<unknown>>) {
  if (backgroundTasks.size === 0) {
    return Promise.resolve();
  }
  return Promise.allSettled(backgroundTasks).then(() => {
    backgroundTasks.clear();
  });
}
