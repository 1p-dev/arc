import { listSkillCommandsForAgents as listSkillCommandsForAgentsImpl } from "easy/plugin-sdk/command-auth";

type ListSkillCommandsForAgents =
  typeof import("easy/plugin-sdk/command-auth").listSkillCommandsForAgents;

export function listSkillCommandsForAgents(
  ...args: Parameters<ListSkillCommandsForAgents>
): ReturnType<ListSkillCommandsForAgents> {
  return listSkillCommandsForAgentsImpl(...args);
}
