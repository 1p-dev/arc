import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vitest";
import { clearRuntimeConfigSnapshot } from "../../../config/config.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../../player-one-db/database.js";
import { clearProjectEntityPresenceChecks } from "../../../projects/entity-presence.js";
import { setSystemAgentIds } from "../../../projects/store.js";
import { onTeamsChanged } from "../../../teams/events.js";
import { registerTeamProjectEntityPresenceCheck } from "../../../teams/project-links.js";
import { listTeams } from "../../../teams/read.js";
import { registerAgentsForTeamsTest } from "../../../teams/registration.test-helpers.js";
import { invalidateAgentProfileFactsCache } from "../../agent-profiles/guess.js";
import { recordChosenAgentProfile } from "../../agent-profiles/store.js";
import { invalidateAgentLocalResourcePrincipalCache } from "../../policy/local-resource-principal.js";

/**
 * A real 1p.db and a real registration for the team tools, read the live way
 * (`liveTeamAgentFacts`): main, four ordinary agents, a sandboxed `kiosk`,
 * and `helpdesk`, which is customer-facing by its chosen `public` profile
 * without a jail, plus any `extraAgentIds` as ordinary agents. `ghost` is
 * registered nowhere. Every `teams.changed` is collected in `announced`.
 */
export type TeamToolsFixture = {
  announced: string[][];
  teardown: () => void;
};

export async function setUpTeamTools(extraAgentIds: readonly string[] = []): Promise<TeamToolsFixture> {
  const directory = mkdtempSync(join(tmpdir(), "player-one-team-tools-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setSystemAgentIds([]);
  registerTeamProjectEntityPresenceCheck();
  await registerAgentsForTeamsTest(directory, [
    { id: "main", default: true },
    { id: "scout" },
    { id: "lead" },
    { id: "nova" },
    { id: "pip" },
    { id: "kiosk", sandbox: { mode: "all" } },
    { id: "helpdesk" },
    ...extraAgentIds.map((id) => ({ id })),
  ]);
  invalidateAgentProfileFactsCache();
  await recordChosenAgentProfile({ agentId: "helpdesk", profile: "public" });
  const announced: string[][] = [];
  const stopListening = onTeamsChanged((change) => announced.push(change.teamIds));
  return {
    announced,
    teardown: () => {
      stopListening();
      clearProjectEntityPresenceChecks();
      clearRuntimeConfigSnapshot();
      invalidateAgentLocalResourcePrincipalCache();
      invalidateAgentProfileFactsCache();
      setSystemAgentIds([]);
      vi.unstubAllEnvs();
      closePlayerOneDb();
      setPlayerOneDbPathForTests(null);
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

/** Every team with its members and projects, read through the store, to show a refused write changed none. */
export function everyTeam(): unknown {
  return listTeams({});
}

/** A tool result's JSON text, parsed. */
export function payloadOf(result: { content: Array<{ type: string; text?: string }> }): Record<string, unknown> {
  const [block] = result.content;
  return JSON.parse(block?.text ?? "null") as Record<string, unknown>;
}

/** The session key a chat of this agent runs under. */
export function chatOf(agentId: string, name = "chat"): string {
  return `agent:${agentId}:${name}`;
}
