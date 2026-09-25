import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Job } from "../../../orchestration/types.js";
import { parseWorkspaceMediaReference } from "../../../workspaces/media-reference-grammar.js";
import { buildPlanContext } from "./task-claim.js";

/**
 * The plan link a claim hands its worker is an encoded `workspace://` URL
 * (#871): a job folder with a space in its name made the old, pasted link
 * unreadable as a link.
 */

const WORKSPACE_ID = "3c4d5e6f-0000-4000-8000-000000000871";
let root = "";

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "task-claim-plan-link-")));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("task_claim's plan link (#871)", () => {
  it("encodes the job folder's path, and reads back as the plan's path", async () => {
    const jobFolder = "jobs/Q3 launch (draft)";
    fs.mkdirSync(path.join(root, jobFolder), { recursive: true });
    fs.writeFileSync(path.join(root, jobFolder, "plan.md"), "- [ ] phase one\n");
    const job = {
      workspaces: [{ provider: "local", uri: root, path: jobFolder, workspaceId: WORKSPACE_ID }],
    } as unknown as Job;

    const plan = await buildPlanContext(job);

    expect(plan).toMatchObject({ exists: true, path: `${jobFolder}/plan.md` });
    const link = (plan as { link: string }).link;
    expect(link).toBe(`workspace://${WORKSPACE_ID}/jobs/Q3%20launch%20%28draft%29/plan.md`);
    expect(parseWorkspaceMediaReference(link).relativePath).toBe(`${jobFolder}/plan.md`);
  });
});
