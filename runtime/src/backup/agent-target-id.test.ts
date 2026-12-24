import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
import { canonicalAgentTargets } from "./agent-target-id.js";
import { buildPlanForApply } from "./import-plan.js";
import type { EntityDiff } from "./import-types.js";
import type { ManifestEntity, MasterManifestV2 } from "./manifest.js";

/** An archived agent id this instance would not write takes its canonical form, or that agent alone is left out. */

const agent = (id: string): ManifestEntity => ({
  type: "agent",
  id,
  name: id,
  path: `agents/${id}/config.json`,
  sha256: "",
  bytes: 0,
  deps: [],
  partNumber: 1,
});

describe("canonicalAgentTargets", () => {
  it("maps only an id that differs in case, and never onto another agent of the archive", () => {
    expect(canonicalAgentTargets([agent("Writer"), agent("editor"), { type: "workspace", id: "Home" }])).toEqual({
      "agent:Writer": "writer",
    });
    expect(canonicalAgentTargets([agent("Writer"), agent("writer")])).toEqual({});
    expect(canonicalAgentTargets([agent("Writer"), agent("WRITER")])).toEqual({ "agent:Writer": "writer" });
    expect(canonicalAgentTargets([agent("my agent"), agent("../main"), agent(" Main")])).toEqual({});
  });
});

describe("the plan of an archive with such ids", () => {
  let directory: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "agent-target-id-"));
    setPlayerOneDbPathForTests(join(directory, "1p.db"));
    setOrchestrationDbPathForTests(join(directory, "orchestration.db"));
    writeFileSync(join(directory, "1p.json"), '{"agents":{"list":[]}}\n');
    vi.stubEnv("PLAYER_ONE_STATE_DIR", directory);
    vi.stubEnv("PLAYER_ONE_CONFIG_PATH", join(directory, "1p.json"));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    closeOrchestrationDb();
    closePlayerOneDb();
    setOrchestrationDbPathForTests(null);
    setPlayerOneDbPathForTests(null);
    rmSync(directory, { recursive: true, force: true });
  });

  function planOf(ids: string[]) {
    const entities = ids.map(agent);
    const manifest = {
      schemaVersion: 2,
      exportId: "exp1",
      partNumber: 1,
      partCount: 1,
      platformVersion: "test",
      createdAt: "2026-01-01T00:00:00.000Z",
      createdBy: {},
      selection: {},
      flags: { includeDependencies: true, includeWorkspaceFiles: false, includeSecrets: false },
      scope: { kind: "allProjects" },
      projects: [],
      memberships: [],
      entities,
      parts: [],
    } as unknown as MasterManifestV2;
    const diff: EntityDiff[] = entities.map(({ type, id, name }) => ({ type, id, name, action: "new" }));
    return buildPlanForApply(manifest, diff, { perEntity: {}, missingDeps: "abort" });
  }

  it("creates the agent under its canonical id, and maps references to it", () => {
    const plan = planOf(["Writer"]);
    expect(plan.entities).toMatchObject([{ sourceId: "Writer", targetId: "writer", operation: "create" }]);
    expect(plan.entityIdMap["agent:Writer"]).toBe("writer");
  });

  it("skips only the agent whose id has no canonical form of its own", () => {
    const plan = planOf(["my agent", "editor"]);
    const operations = Object.fromEntries(plan.entities.map((entity) => [entity.sourceId, entity.operation]));
    expect(operations).toEqual({ "my agent": "skip", editor: "create" });
    expect(plan.warnings.filter((warning) => warning.blocking)).toEqual([]);
  });
});
