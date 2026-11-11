import { getChannelPlugin, normalizeChannelId } from "../channels/plugins/index.js";
import { TEAMMATE_SEND_TOOL_NAME } from "./tools/policy/teammate-tools.js";

export type MessagingToolSend = {
  tool: string;
  provider: string;
  accountId?: string;
  to?: string;
  threadId?: string;
};

const CORE_MESSAGING_TOOLS = new Set([
  "teammate",
  TEAMMATE_SEND_TOOL_NAME,
  "agent_chat",
  "oc_agent_chat",
  "sessions_send",
  "oc_sessions_send",
  "message",
]);

// Provider docking: any plugin with `actions` opts into messaging tool handling.
export function isMessagingTool(toolName: string): boolean {
  if (CORE_MESSAGING_TOOLS.has(toolName)) {
    return true;
  }
  const providerId = normalizeChannelId(toolName);
  return Boolean(providerId && getChannelPlugin(providerId)?.actions);
}

export function isMessagingToolSendAction(toolName: string, args: Record<string, unknown>): boolean {
  const action = typeof args.action === "string" ? args.action.trim() : "";
  if (toolName === "sessions_send" || toolName === "oc_sessions_send") {
    return true;
  }
  if (toolName === "teammate") {
    return action === "start" || action === "send";
  }
  if (toolName === TEAMMATE_SEND_TOOL_NAME) {
    return true;
  }
  if (toolName === "agent_chat" || toolName === "oc_agent_chat") {
    return !action || action === "send" || action === "post";
  }
  if (toolName === "message") {
    return action === "send" || action === "thread-reply";
  }
  const providerId = normalizeChannelId(toolName);
  if (!providerId) {
    return false;
  }
  const plugin = getChannelPlugin(providerId);
  if (!plugin?.actions?.extractToolSend) {
    return false;
  }
  return Boolean(plugin.actions.extractToolSend({ args })?.to);
}
