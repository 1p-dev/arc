export type AgentExecVaultUseInput = {
  bindingId: string;
  agentId: string;
  sessionKey?: string;
  workspaceRoot: string;
  workdir: string;
  runtimeIdentity: string;
};

export type AgentExecVaultUse = {
  bindingId: string;
  sessionId: string;
  environment: Record<string, string>;
};

export type AgentExecVaultUseHandler = (
  input: AgentExecVaultUseInput,
) => Promise<AgentExecVaultUse>;

let handler: AgentExecVaultUseHandler | undefined;

/** Register the trusted in-process bridge that opens broker sessions for exec. */
export function registerAgentExecVaultUseHandler(
  next: AgentExecVaultUseHandler,
): () => void {
  handler = next;
  return () => {
    if (handler === next) handler = undefined;
  };
}

/** Prepare an approved broker binding without exposing item material to exec. */
export async function prepareAgentExecVaultUse(
  input: AgentExecVaultUseInput,
): Promise<AgentExecVaultUse> {
  if (!handler) {
    throw new Error("Secure vault use is unavailable because the broker bridge is not registered");
  }
  return await handler(input);
}

export function resetAgentExecVaultUseHandlerForTests(): void {
  handler = undefined;
}
