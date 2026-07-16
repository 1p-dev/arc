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
  isSupportedBackupSchemaVersion,
  SELECTION_KEY_BY_TYPE,
  type EntityType,
  type MasterManifest,
  type PartManifest,
} from "../../plugin/src/backup/manifest.js";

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

  it("keeps v1-v4 readable after adding schema v5", () => {
    expect([1, 2, 3, 4, 5].every(isSupportedBackupSchemaVersion)).toBe(true);
    expect(isSupportedBackupSchemaVersion(6)).toBe(false);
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
    ];
    for (const t of types) {
      expect(SELECTION_KEY_BY_TYPE[t]).toBeTruthy();
    }
    expect(SELECTION_KEY_BY_TYPE.skill).toBe("skills");
    expect(SELECTION_KEY_BY_TYPE.projectSkill).toBe("projectSkills");
    expect(SELECTION_KEY_BY_TYPE.systemNote).toBe("systemNotes");
    expect(SELECTION_KEY_BY_TYPE.flowProvider).toBe("flowProviders");
    expect(SELECTION_KEY_BY_TYPE.projects).toBe("projects");
  });
});
