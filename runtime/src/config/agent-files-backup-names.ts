/**
 * The names of the agents-list standing backup beside the config
 * (`agent-files-backup.ts`), in a module of their own so the agent file policy
 * (`infra/agent-protected-path.ts`) can protect them without loading the
 * config writer's transaction code.
 */
export const AGENTS_BACKUP_BASENAME = "player-one-agents-backup.json";
export const AGENTS_BACKUP_PENDING_BASENAME = `${AGENTS_BACKUP_BASENAME}.pending`;
