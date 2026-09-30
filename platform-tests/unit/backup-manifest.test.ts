import { describe, it, expect } from "vitest";
import {
  depId,
  isFoldProjectUuid,
  isManifestGlobalLinkEntityType,
  parseDepId,
  isMasterManifest,
  isMasterManifestV2,
  isMasterManifestV4,
  isMasterManifestV5,
  isMasterManifestV6,
  isMasterManifestV7,
  isSupportedBackupSchemaVersion,
  SELECTION_KEY_BY_TYPE,
  validateManifestProjectIds,
  type EntityType,
  type MasterManifest,
  type PartManifest,
} from "../../runtime/src/backup/manifest.js";

describe("backup manifest helpers", () => {
  it("round-trips dep ids, splitting flow ids on the FIRST colon only", () => {
    expect(depId("skill", "abc")).toBe("skill:abc");
    expect(parseDepId("skill:abc")).toEqual({ type: "skill", id: "abc" });

    // A flow id embeds `<workspaceId>::<flowName>` and may itself contain ":".
    // parseDepId must keep the whole tail as the id.
    const fid = depId("flow", "ws_1::Order Flow");
    expect(fid).toBe("flow:ws_1::Order Flow");
    expect(parseDepId(fid)).toEqual({ type: "flow", id: "ws_1::Order Flow" });
  });

  it("rejects malformed dep ids", () => {
    expect(parseDepId("")).toBeNull();
    expect(parseDepId(":abc")).toBeNull();
    expect(parseDepId("skill:")).toBeNull();
    expect(parseDepId("noseparator")).toBeNull();
  });

  it("isMasterManifest is true only for part 1 carrying entities", () => {
    const master = { partNumber: 1, entities: [] } as unknown as MasterManifest;
    expect(isMasterManifest(master)).toBe(true);
    const slim = { partNumber: 2, files: [] } as unknown as PartManifest;
    expect(isMasterManifest(slim as unknown as MasterManifest)).toBe(false);
    const part1NoEntities = { partNumber: 1 } as unknown as PartManifest;
    expect(isMasterManifest(part1NoEntities as unknown as MasterManifest)).toBe(false);
  });

  it("keeps v1-v6 readable after adding schema v7", () => {
    expect([1, 2, 3, 4, 5, 6, 7].every(isSupportedBackupSchemaVersion)).toBe(true);
    expect(isSupportedBackupSchemaVersion(8)).toBe(false);
  });

  it("reads schema v7 as v6 plus a summary, and refuses v7 without one", () => {
    const summary = {
      sourceRuntimeVersion: "0.3.280",
      sourceInstanceLabel: null,
      counts: { instance: 1, workspace: 2 },
      restoredBytes: 1024,
      hasInstanceEntity: true,
      includesSecrets: false,
      encrypted: false,
    };
    const manifest = {
      schemaVersion: 7,
      scope: { kind: "instance" },
      projects: [{ sourceId: "source-project", name: "Source", description: null, isDefault: false, defaultWorkspaceSourceId: null }],
      memberships: [],
      foldSourceConnections: [],
      globalLinks: [],
      entities: [],
      summary,
    } as unknown as MasterManifest;
    expect(isMasterManifestV2(manifest)).toBe(true);
    expect(isMasterManifestV5(manifest)).toBe(true);
    expect(isMasterManifestV6(manifest)).toBe(true);
    expect(isMasterManifestV7(manifest)).toBe(true);

    expect(isMasterManifestV7({ ...manifest, summary: undefined } as unknown as MasterManifest)).toBe(false);
    expect(isMasterManifestV7({ ...manifest, summary: { ...summary, restoredBytes: -1 } } as unknown as MasterManifest)).toBe(false);
    expect(isMasterManifestV7({ ...manifest, schemaVersion: 6 } as unknown as MasterManifest)).toBe(false);
  });

  it("recognises v6 only when every Project declares a portable default Workspace", () => {
    const manifest = {
      schemaVersion: 6,
      scope: { kind: "project", projectId: "source-project" },
      projects: [{
        sourceId: "source-project",
        name: "Source",
        description: null,
        isDefault: false,
        defaultWorkspaceSourceId: "workspace-one",
      }],
      memberships: [],
      foldSourceConnections: [],
      globalLinks: [],
    } as unknown as MasterManifest;
    expect(isMasterManifestV6(manifest)).toBe(true);

    delete manifest.projects?.[0]?.defaultWorkspaceSourceId;
    expect(isMasterManifestV6(manifest)).toBe(false);
  });

  it("ignores the optional `skipped` section, so an older reader still accepts the archive", () => {
    // `skipped` records what an export deliberately left out (an empty skill
    // directory, say). It was added to the v6 manifest without bumping the
    // schema version, which is only safe because every predicate here is a
    // PRESENCE check rather than an exhaustive key check -- an older runtime
    // reading a newer archive ignores the field. This is that claim, pinned:
    // a backup format is the one place a silent shape change loses data.
    const manifest = {
      schemaVersion: 6,
      partNumber: 1,
      scope: { kind: "project", projectId: "source-project" },
      projects: [{
        sourceId: "source-project",
        name: "Source",
        description: null,
        avatar: null,
        resourceAccessPolicy: {},
        defaultWorkspaceSourceId: "ws-1",
      }],
      memberships: [],
      foldSourceConnections: [],
      globalLinks: [],
      entities: [],
      skipped: [{ type: "skill", id: "empty-skill", reason: "skill directory is empty: empty-skill" }],
    } as unknown as MasterManifest;

    expect(isMasterManifest(manifest)).toBe(true);
    expect(isMasterManifestV6(manifest)).toBe(true);
    // V5 admits a v6 manifest by design; V4 is version-exact and correctly
    // rejects one, which is about the version and not about the new field.
    expect(isMasterManifestV5(manifest)).toBe(true);
    expect(isMasterManifestV4(manifest)).toBe(false);

    // Control: the same manifest WITHOUT the field is equally acceptable, so
    // the assertions above are about the field being ignored rather than about
    // this fixture happening to be valid.
    const withoutSkipped = { ...manifest } as Record<string, unknown>;
    delete withoutSkipped.skipped;
    expect(isMasterManifestV6(withoutSkipped as unknown as MasterManifest)).toBe(true);
  });

  it("recognises v5 only with Fold intent and global link policy sections", () => {
    const manifest = {
      schemaVersion: 5,
      scope: { kind: "project", projectId: "source-project" },
      projects: [],
      memberships: [],
      foldSourceConnections: [],
      globalLinks: [],
    } as unknown as MasterManifest;
    expect(isMasterManifestV2(manifest)).toBe(true);
    expect(isMasterManifestV5(manifest)).toBe(true);

    delete manifest.globalLinks;
    expect(isMasterManifestV5(manifest)).toBe(false);
  });

  it("limits V5 Global links to Memory Spaces and Workspaces", () => {
    expect(isManifestGlobalLinkEntityType("memory")).toBe(true);
    expect(isManifestGlobalLinkEntityType("workspace")).toBe(true);
    expect(isManifestGlobalLinkEntityType("agent")).toBe(false);
    expect(isManifestGlobalLinkEntityType("job")).toBe(false);

    const manifest = {
      schemaVersion: 5,
      scope: { kind: "allProjects" },
      projects: [],
      memberships: [],
      foldSourceConnections: [],
      globalLinks: [{ entityType: "job", sourceEntityId: "job-one", access: "use" }],
    } as unknown as MasterManifest;
    expect(isMasterManifestV5(manifest)).toBe(false);
  });

  it("recognises v4 only when its credential-free Fold connection section is present", () => {
    const manifest = {
      schemaVersion: 4,
      scope: { kind: "project", projectId: "source-project" },
      projects: [],
      memberships: [],
      foldSourceConnections: [],
    } as unknown as MasterManifest;
    expect(isMasterManifestV2(manifest)).toBe(true);
    expect(isMasterManifestV4(manifest)).toBe(true);

    delete manifest.foldSourceConnections;
    expect(isMasterManifestV2(manifest)).toBe(true);
    expect(isMasterManifestV4(manifest)).toBe(false);
  });

  it("accepts canonical future UUID versions while rejecting malformed Fold ids", () => {
    expect(isFoldProjectUuid("01890f47-6c30-7cc3-98c4-dc0c0c07398f")).toBe(true);
    expect(isFoldProjectUuid("not-a-uuid")).toBe(false);
  });

  it.each([2, 3, 4, 5, 6])(
    "rejects hostile Project ids in a V%s archive",
    (schemaVersion) => {
      const manifest = {
        schemaVersion,
        scope: { kind: "project", projectId: "../../outside" },
        projects: [{
          sourceId: "../../outside",
          name: "Hostile",
          description: null,
          isDefault: false,
          ...(schemaVersion === 6 ? { defaultWorkspaceSourceId: null } : {}),
        }],
        memberships: [],
        foldSourceConnections: [],
        globalLinks: [],
        entities: [],
      } as unknown as MasterManifest;

      expect(() => validateManifestProjectIds(manifest)).toThrow("invalid_project_id");
    },
  );

  it("maps every EntityType to a Selection key", () => {
    const types: EntityType[] = [
      "agent",
      "skill",
      "projectSkill",
      "systemNote",
      "workspace",
      "job",
      "flow",
      "flowProvider",
      "projects",
      "instance",
    ];
    for (const t of types) {
      expect(SELECTION_KEY_BY_TYPE[t]).toBeTruthy();
    }
    expect(SELECTION_KEY_BY_TYPE.skill).toBe("skills");
    expect(SELECTION_KEY_BY_TYPE.projectSkill).toBe("projectSkills");
    expect(SELECTION_KEY_BY_TYPE.systemNote).toBe("systemNotes");
    expect(SELECTION_KEY_BY_TYPE.flowProvider).toBe("flowProviders");
    expect(SELECTION_KEY_BY_TYPE.projects).toBe("projects");
    expect(SELECTION_KEY_BY_TYPE.instance).toBe("instance");
  });
});
