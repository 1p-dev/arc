type AgentCommandModule = typeof import("../commands/agent.js");

export const agentCommand: AgentCommandModule["agentCommand"] = async (...args) => {
  const command = await import("../commands/agent.js");
  return command.agentCommand(...args);
};

export const agentCommandFromIngress: AgentCommandModule["agentCommandFromIngress"] = async (
  ...args
) => {
  const command = await import("../commands/agent.js");
  return command.agentCommandFromIngress(...args);
};
