/** Tells the operator, in the Inbox, that a chat has stopped because its stored settings can't be read. */
import { resolveDefaultAgentId } from "../agents/agent-scope.js";
import { loadConfig, type PlayerOneConfig } from "../config/config.js";
import { resolveAgentMainSessionKey } from "../config/sessions/main-session.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { DEFAULT_PROJECT_ID, readSessionProjectId } from "../projects/pool-read.js";
import { DEFAULT_AGENT_ID, normalizeAgentId } from "../routing/session-key.js";

const log = createSubsystemLogger("sessions/damaged-chat");
const PHONE_VOICE_BARE_RE = /^voice:\+?\d+$/i;

/** Chats whose own background turns (heartbeats) have raised the notice since this process started. */
const toldByHeartbeat = new Set<string>();

function resolveConfigForNotice(cfg?: PlayerOneConfig): PlayerOneConfig | undefined {
  if (cfg) {
    return cfg;
  }
  try {
    return loadConfig();
  } catch {
    return undefined;
  }
}

/** Route path the chat page can open (`/chat/agent/...`) for any session key, including short-key fixed chats. */
export function damagedChatNoticePath(sessionKey: string, cfg?: PlayerOneConfig): string {
  const trimmed = sessionKey.trim();
  const lower = trimmed.toLowerCase();
  let routeKey = trimmed;
  if (!lower.startsWith("agent:")) {
    if (PHONE_VOICE_BARE_RE.test(trimmed)) {
      routeKey = `agent:${DEFAULT_AGENT_ID}:${lower}`;
    } else {
      const resolvedCfg = resolveConfigForNotice(cfg);
      const defaultAgentId = resolvedCfg ? normalizeAgentId(resolveDefaultAgentId(resolvedCfg)) : DEFAULT_AGENT_ID;
      routeKey =
        lower === "global"
          ? resolveAgentMainSessionKey({ cfg: resolvedCfg, agentId: defaultAgentId })
          : `agent:${defaultAgentId}:${lower}`;
    }
  }
  return `/chat/${routeKey.split(":").map(encodeURIComponent).join("/")}`;
}

async function chatName(sessionKey: string): Promise<string> {
  try {
    const { sessionIndexGet } = await import("../chat-catalog/session-index.js");
    return sessionIndexGet(sessionKey)?.title?.trim() || sessionKey;
  } catch {
    return sessionKey;
  }
}

/** One unanswered entry per chat; never throws, and the caller doesn't wait for it. */
export function tellOperatorChatIsDamaged(sessionKey: string, options?: { heartbeat?: boolean }): void {
  if (options?.heartbeat) {
    if (toldByHeartbeat.has(sessionKey)) {
      return;
    }
    toldByHeartbeat.add(sessionKey);
  }
  void (async () => {
    const reg = await import("../channels/operator/registry.js");
    if (reg.isOperatorNoticeCoolingDown(`damaged-chat:${sessionKey}`)) {
      return;
    }
    const asked = await reg.askOperator({
      question: `The chat "${await chatName(sessionKey)}" has stopped: Arc can't read its settings. Open it to see how to carry on.`,
      context: JSON.stringify({ sessionKey }),
      source: {
        kind: "system",
        id: "damaged-chat",
        label: "Chats",
        projectId: readSessionProjectId(sessionKey) ?? DEFAULT_PROJECT_ID,
      },
      urgency: "normal",
      expectReply: false,
      action: {
        kind: "open_path",
        path: damagedChatNoticePath(sessionKey),
        label: "Open chat",
      },
      dedupeKey: `damaged-chat:${sessionKey}`,
    });
    if (!asked.deduplicated) {
      reg.markOperatorNoticesRead([asked.requestId], { unread: true });
    }
  })().catch((error: unknown) => {
    log.warn(
      `evt=damaged-chat-notice-failed session=${sessionKey} error=${error instanceof Error ? error.message : String(error)}`,
    );
  });
}
