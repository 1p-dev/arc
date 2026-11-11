/**
 * Teams in backups, this version: a team's project links never enter an
 * archive's project graph, by either scope. A single project's export does not
 * carry teams at all; a full backup carries the `teams` and `team_members`
 * rows in its `instance` part (census) without their links, and the target's
 * boot files each team in the Default Project (`teams/boot.ts`).
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { clearProjectEntityPresenceChecks } from "../projects/entity-presence.js";
import { createProject, linkEntity, setSystemAgentIds } from "../projects/store.js";
import { CENSUS } from "./census.js";
import { captureExportProjectGraph } from "./scope.js";

let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "player-one-backup-teams-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setSystemAgentIds([]);
  clearProjectEntityPresenceChecks();
});

afterEach(() => {
  clearProjectEntityPresenceChecks();
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("teams in a backup", () => {
  it("leave their project links out of the project graph of a project export and of a full backup", () => {
    const alpha = createProject({ name: "Alpha" });
    linkEntity("team", "team-1", alpha.id);
    linkEntity("contact_list", "list-1", alpha.id);
    for (const scope of [{ kind: "project" as const, projectId: alpha.id }, { kind: "instance" as const }]) {
      const types = captureExportProjectGraph(scope).memberships.map((membership) => membership.entityType);
      expect(types, scope.kind).toContain("contact_list");
      expect(types, scope.kind).not.toContain("team");
    }
  });

  it("travel as rows of the full backup's instance part, as agent_profiles does, teams before their members", () => {
    // The instance part dumps and restores tables in census order, one
    // transaction each, and a member row's foreign key needs its team.
    const owners = CENSUS.filter(
      (entry) =>
        entry.store.kind === "table" && ["teams", "team_members", "agent_profiles"].includes(entry.store.table),
    ).map((entry) => [entry.store.kind === "table" ? entry.store.table : "", entry.owner, entry.secret]);
    expect(owners).toEqual([
      ["agent_profiles", "instance", false],
      ["teams", "instance", false],
      ["team_members", "instance", false],
    ]);
  });
});
