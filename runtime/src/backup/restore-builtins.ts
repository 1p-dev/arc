// This instance's built-in items a full restore replaces with the backup's
// versions, grouped as the review lists them, each by its name here.
//
// Built-in items are the census's boot defaults (`bootDefaultKey`): the
// built-in agents and their own Workspaces, the core Memory Spaces and their
// Workspaces, the Main contact list, the default Workspace and the Memory
// Spaces home. Every instance boots with them, so a backup of a whole instance
// carries the source's, and a full restore writes those over this instance's
// own (import-plan.ts). Engram's agent and Workspace are never written, so
// they are never listed (ruled 2026-10-01).
//
// Plan: private-repo/1p/plans/backup-restore/sections/03-full-export-import.md ("Restore").

import { ENGRAM_AGENT_ID } from "../agents/policy/system-agents.js";
import { listContactLists } from "../flowdown/runtime/contacts.js";
import { listMemorySystems } from "../knowledge/memory-systems.js";
import { getOrchestrationDb } from "../player-one-db/orchestration-store.js";
import { bootDefaultKey } from "./census.js";
import type { ReplacedBuiltIns } from "./full-contracts.js";
import { readPlayerOneAgents } from "./pack-entities.js";

/**
 * This instance's built-in items, grouped and named. With `written` (keys
 * `<type>:<target id>`, what a restore's plan writes over), only those; without
 * it, every one a full restore would replace, which is what the move's confirm
 * screen can say before the backup's own items are here.
 */
export function replacedBuiltIns(written?: ReadonlySet<string>): ReplacedBuiltIns {
  const listed = (type: string, id: string) => !written || written.has(`${type}:${id}`);
  const agentNames = new Map(readPlayerOneAgents().map((agent) => [agent.id, textOr(agent.name, agent.id)]));
  const spaceNames = new Map(listMemorySystems().map((space) => [space.slug, textOr(space.title, space.slug)]));
  const agents = new Map<string, string>();
  const memorySpaces = new Map<string, string>();
  const contactLists = new Map<string, string>();
  const workspaces = new Map<string, string>();

  for (const [id, name] of agentNames) {
    if (id !== ENGRAM_AGENT_ID && bootDefaultKey("agent", id) !== null && listed("agent", id)) {
      agents.set(id, name);
    }
  }
  const rows = getOrchestrationDb()
    .prepare(
      "SELECT id, slug, name, description, isManual, agentId, kind FROM workspaces ORDER BY createdAt ASC, id ASC",
    )
    .all() as Array<{
    id: string;
    slug: string | null;
    name: string | null;
    description: string | null;
    isManual: number | null;
    agentId: string | null;
    kind: string | null;
  }>;
  for (const row of rows) {
    const key = listed("workspace", row.id)
      ? bootDefaultKey("workspace", row.id, {
          slug: row.slug,
          agentId: row.agentId,
          kind: row.kind,
          description: row.description,
          isManual: Boolean(row.isManual),
        })
      : null;
    if (key === null) {
      continue;
    }
    // `workspace:<by>:<value>`: matched by its owning agent, or by its slug.
    if (key.split(":")[1] === "ownerAgent" && row.agentId) {
      // A built-in agent's own Workspace: its files are the agent's, listed with it.
      if (row.agentId !== ENGRAM_AGENT_ID) {
        agents.set(row.agentId, agentNames.get(row.agentId) ?? row.agentId);
      }
    } else if (row.slug && bootDefaultKey("memorySystem", row.slug) !== null) {
      // A core Memory Space's Workspace: its files are the Space's.
      memorySpaces.set(row.slug, spaceNames.get(row.slug) ?? row.slug);
    } else {
      workspaces.set(row.id, textOr(row.name, row.slug ?? row.id));
    }
  }
  for (const [slug, name] of spaceNames) {
    if (bootDefaultKey("memorySystem", slug) !== null && listed("memorySystem", slug)) {
      memorySpaces.set(slug, name);
    }
  }
  for (const list of listContactLists()) {
    if (bootDefaultKey("contactList", list.id) !== null && listed("contactList", list.id)) {
      contactLists.set(list.id, textOr(list.name, list.id));
    }
  }
  return {
    agents: [...agents.values()],
    memorySpaces: [...memorySpaces.values()],
    contactLists: [...contactLists.values()],
    workspaces: [...workspaces.values()],
  };
}

function textOr(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}
