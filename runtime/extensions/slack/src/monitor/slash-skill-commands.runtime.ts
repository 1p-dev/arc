import { listSkillCommandsForAgents as listSkillCommandsForAgentsImpl } from "player-one/plugin-sdk/command-auth";

type ListSkillCommandsForAgents = typeof import("player-one/plugin-sdk/command-auth").listSkillCommandsForAgents;

export function listSkillCommandsForAgents(
  ...args: Parameters<ListSkillCommandsForAgents>
): ReturnType<ListSkillCommandsForAgents> {
  return listSkillCommandsForAgentsImpl(...args);
}
