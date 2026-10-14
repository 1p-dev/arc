/**
 * Characterisation pins for the execution-Project binding on an accepted build
 * (chunk 17, series 17g). `checkFlowExecutionProjectBinding` had no test.
 *
 * A flow can be visible in several Projects, so membership cannot choose the
 * one an automatic run executes under -- the accepted build seals ONE choice
 * and this check says whether that choice is still honourable. It is read
 * before a trigger starts a run and by the readiness check, so each of its
 * three refusals is a run that must not start rather than an error message:
 * a flow running under a Project it was never authorised for is the failure
 * the seal exists to prevent.
 *
 * The subject is `runtime/src/flowdown/builds/execution-project.ts`; plugin
 * modules reach it through the `player-one/plugin-sdk/player-one-flowdown` seam.
 */

import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import {
  createProject,
  flowProjectEntityId,
  setProjectLink,
} from "../../runtime/src/projects/store.js";
import { checkFlowExecutionProjectBinding } from "../../runtime/src/flowdown/builds/execution-project.js";

let tmpDir: string;

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "flow-exec-project-"));
  setPlayerOneDbPathForTests(nodePath.join(tmpDir, "1p.db"));
});

afterEach(() => {
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  try {
    nodeFs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

const build = (executionProjectId: string | null) => ({
  workspaceId: "main",
  flowName: "demo",
  executionProjectId,
});

describe("checkFlowExecutionProjectBinding", () => {
  it("accepts a build whose Project exists and still lists the flow", () => {
    const project = createProject({ name: "Ops" });
    setProjectLink({
      projectId: project.id,
      entityType: "flow",
      entityId: flowProjectEntityId("main", "demo"),
    });

    expect(checkFlowExecutionProjectBinding(build(project.id))).toEqual({
      ok: true,
      status: "bound",
      projectId: project.id,
      message: "The accepted build is bound to a valid execution Project.",
    });
  });

  it("refuses a build with no execution Project at all", () => {
    const result = checkFlowExecutionProjectBinding(build(null));
    expect(result).toMatchObject({ ok: false, status: "missing", projectId: null });
    expect(result.message).toContain("no execution Project");
  });

  it("treats a blank or whitespace id as no Project, not as a Project named ' '", () => {
    for (const value of ["", "   "]) {
      expect(checkFlowExecutionProjectBinding(build(value))).toMatchObject({
        status: "missing",
        projectId: null,
      });
    }
  });

  it("refuses when the sealed Project has been deleted, and names it", () => {
    const result = checkFlowExecutionProjectBinding(build("proj_gone"));
    expect(result).toMatchObject({ ok: false, status: "project_not_found", projectId: "proj_gone" });
    expect(result.message).toContain("proj_gone");
  });

  it("refuses when the Project exists but no longer lists the flow", () => {
    // The membership was removed after the build was accepted. The seal is
    // still readable, so this is the case that separates "wrong Project" from
    // "Project gone" -- and it is recoverable by restoring the link.
    const project = createProject({ name: "Ops" });
    const result = checkFlowExecutionProjectBinding(build(project.id));
    expect(result).toMatchObject({ ok: false, status: "flow_not_linked", projectId: project.id });
    expect(result.message).toContain("Restore the membership");
  });

  it("binds on the flow's OWN entity id, so another flow's membership does not satisfy it", () => {
    // Control for the case above: a link exists in this Project, just not for
    // this flow. Without the entity-id check that would read as bound.
    const project = createProject({ name: "Ops" });
    setProjectLink({
      projectId: project.id,
      entityType: "flow",
      entityId: flowProjectEntityId("main", "another-flow"),
    });
    expect(checkFlowExecutionProjectBinding(build(project.id))).toMatchObject({
      status: "flow_not_linked",
    });
  });

  it("scopes the entity id by workspace as well as flow name", () => {
    const project = createProject({ name: "Ops" });
    setProjectLink({
      projectId: project.id,
      entityType: "flow",
      entityId: flowProjectEntityId("other-workspace", "demo"),
    });
    expect(checkFlowExecutionProjectBinding(build(project.id))).toMatchObject({
      status: "flow_not_linked",
    });
  });

  it("reports a status for every outcome, so a caller can branch without parsing prose", () => {
    const project = createProject({ name: "Ops" });
    const statuses = new Set([
      checkFlowExecutionProjectBinding(build(null)).status,
      checkFlowExecutionProjectBinding(build("proj_gone")).status,
      checkFlowExecutionProjectBinding(build(project.id)).status,
    ]);
    expect(statuses).toEqual(new Set(["missing", "project_not_found", "flow_not_linked"]));
  });
});
