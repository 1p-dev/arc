import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import { createJobCreateTool } from "../../runtime/src/agents/tools/jobs/job-create.js";

// `description` becomes the coordinator's whole brief -- it is interpolated as
// `Instruction: <description>` into the spawn task. It was required by the
// schema and enforced nowhere, and the metadata builder fell back to the
// 160-char shortDescription label, so a job created without one silently ran
// with its label as the brief. A live probe on mai did exactly that: a job
// labelled "live matrix: neutral job" produced neutral-job-validation.md
// instead of the file the caller actually wanted.
async function create(args: Record<string, unknown>): Promise<Record<string, any>> {
  const tool = createJobCreateTool();
  const result = (await tool.execute("t", args)) as { content: Array<{ text: string }> };
  return JSON.parse(result.content[0].text) as Record<string, any>;
}

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "job-create-desc-"));
  setDbPathForTests(path.join(tmpDir, "test.db"));
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  vi.restoreAllMocks();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("job_create requires a real description", () => {
  it("refuses when description is absent, rather than running on the label", async () => {
    const result = await create({
      title: "Matrix T3 seasons",
      shortDescription: "live matrix: neutral job",
    });

    expect(result.error).toBe("description_required");
    expect(result.message).toMatch(/coordinator's entire brief/);
  });

  it.each([
    ["empty string", ""],
    ["whitespace only", "   \n\t "],
  ])("refuses a description that is %s", async (_label, description) => {
    const result = await create({ title: "Some Job", description });

    expect(result.error).toBe("description_required");
  });

  // The specific shape that caused the live mix-up: a caller inventing an
  // `instruction` parameter. It is not in the schema, so it is dropped, and
  // before this guard the job ran on shortDescription instead.
  it("refuses when the task was passed as a non-existent `instruction` parameter", async () => {
    const result = await create({
      title: "Matrix T2 cancel",
      shortDescription: "live matrix: cancel mid-flight",
      instruction: "Write a 400-word essay about tides into tides.md.",
    });

    expect(result.error).toBe("description_required");
    expect(result.message).toMatch(/no `instruction` parameter/);
  });

  it("does not refuse when a real description is supplied", async () => {
    const result = await create({
      title: "Some Job",
      shortDescription: "a label",
      description: "Write a 300-word description of the four seasons into seasons.md.",
    });

    expect(result.error).not.toBe("description_required");
  });
});
