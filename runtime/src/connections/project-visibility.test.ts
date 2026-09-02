/**
 * #605. The operator's Google Workspace connection lives in the Default
 * project, because that is where a connection made outside any project lands.
 * A flow in "Mai development testing" asking about it got `not_found` --
 * indistinguishable from having no connection at all.
 */
import { describe, expect, it } from "vitest";
import { connectionVisibleToProject } from "./project-visibility.js";

const DEFAULT = "00000000-0000-0000-0000-000000000000";
const MAI_TESTING = "8d8dba04-3d86-4c85-82cd-c29f776b8f51";
const OTHER = "f3b4c5b3-fd55-4e0c-804c-e7a1d3c3540f";

describe("#605 which project may bind a connection", () => {
  it("lets any project bind an instance-wide connection", () => {
    expect(connectionVisibleToProject(DEFAULT, MAI_TESTING)).toBe(true);
  });

  it("keeps a named project's connection private to it", () => {
    // The inversion, and the half with no live evidence behind it: widening
    // the Default project must not make every project's connections shared.
    expect(connectionVisibleToProject(OTHER, MAI_TESTING)).toBe(false);
  });

  it("lets a project bind its own", () => {
    expect(connectionVisibleToProject(MAI_TESTING, MAI_TESTING)).toBe(true);
  });

  it("does not restrict a caller with no project", () => {
    expect(connectionVisibleToProject(OTHER, undefined)).toBe(true);
  });
});
