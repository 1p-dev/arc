import type { GatewayClient } from "@/gateway/client";
import { assignInitialSessionProject } from "@/monitors/projects";

interface StartAgentForgeSessionOptions {
  gateway: GatewayClient;
  projectsEnabled: boolean;
  projectId: string;
  resetChat: () => void;
  navigate: (path: string) => void;
  sessionKey?: string;
}

/**
 * Start the fixed Forge conversation used by the Agents page.
 *
 * Fixed session URLs do not pass through the blank-chat Project assignment in
 * AgentRuntimeProvider, so the Project must be stamped before Forge is
 * activated or the agent it creates will inherit Default Project.
 */
export async function startAgentForgeSession({
  gateway,
  projectsEnabled,
  projectId,
  resetChat,
  navigate,
  sessionKey = `agent:main:aa:${crypto.randomUUID()}`,
}: StartAgentForgeSessionOptions): Promise<string> {
  if (projectsEnabled) {
    await assignInitialSessionProject(gateway, sessionKey, projectId);
  }

  resetChat();
  try {
    await gateway.request("forge.session.activate", { sessionKey });
  } catch {
    // Best effort. The Forge page also retries activation on mount.
  }

  navigate(`/chat/${sessionKey.replaceAll(":", "/")}?forge=gallery`);
  return sessionKey;
}
