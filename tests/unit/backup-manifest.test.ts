import { describe, it, expect } from "vitest";
import {
  depId,
  parseDepId,
  isMasterManifest,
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

  it("keeps v1 and v2 readable after adding schema v3", () => {
    expect([1, 2, 3].every(isSupportedBackupSchemaVersion)).toBe(true);
    expect(isSupportedBackupSchemaVersion(4)).toBe(false);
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
