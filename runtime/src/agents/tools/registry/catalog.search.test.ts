import { beforeEach, describe, expect, it } from "vitest";
import { recordPluginTool, searchTools } from "./catalog.js";

/**
 * The tool search ranks by the words a request carries. Every job tool carries
 * "job", so the request's verbs and the tool's name segments must decide the
 * order, or "make a new job" hands the win to whichever job tool sorts first
 * (debug_job_trace) and the agent loads the whole job-admin bundle instead
 * (ai.host.example.com chat, 2026-09-16).
 */
describe("searchTools", () => {
  beforeEach(() => {
    recordPluginTool({ name: "job_create", label: "Create Job", description: "Create a new job." });
    recordPluginTool({
      name: "job_delete",
      label: "Delete Job",
      description:
        "Permanently remove one or more jobs from the orchestration database (tasks, runs, messages, activity -- everything). Use for test cleanup or removing aborted jobs.",
    });
    recordPluginTool({
      name: "debug_job_trace",
      label: "Debug Job Trace",
      description: "Trace a job's execution across all agent sessions with token usage and relationships.",
    });
    recordPluginTool({
      name: "job_list",
      label: "List Jobs",
      description: "List all jobs with coordinator and member summary.",
    });
    recordPluginTool({
      name: "site_admin",
      label: "Site Admin",
      description: "Manage the site: pages, themes and deploys.",
    });
    // The real descriptions of the two tools that tied on mai (2026-09-16):
    // both mention starting and creating something.
    recordPluginTool({
      name: "job_cancel",
      label: "Cancel Job",
      description:
        "START cancelling an active job: mark active/planned work cancelled, record cancellation for known workers, and send cooperative stop messages to them and to the coordinator. A coordinator that was mid-turn has been observed creating a task seconds later.",
    });
    recordPluginTool({ name: "write", label: "Write", description: "Create or overwrite files" });
  });

  it("reads 'start a job' as the create tool, not the cancel tool or the write tool", () => {
    // mai 2026-09-16: "start a job to write haikus" returned `write` (exact
    // name bonus on a verb) and the second query returned `job_cancel` (tied
    // with job_create on "job", alphabetical tie-break); the agent then loaded
    // the whole job-admin toolset.
    const names = searchTools("start a job to write haikus job haiku", 3).map((t) => t.name);
    expect(names[0]).toBe("job_create");
  });

  it("stems 'creation' onto 'create' so a workflow-shaped request finds job_create", () => {
    const names = searchTools("job creation workflow trivial creative task", 3).map((t) => t.name);
    expect(names[0]).toBe("job_create");
  });

  it("keeps the exact-name bonus for a request that is the tool's name", () => {
    expect(searchTools("write", 2).map((t) => t.name)[0]).toBe("write");
    expect(searchTools("job_cancel", 2).map((t) => t.name)[0]).toBe("job_cancel");
  });

  it("puts job_create first for a request phrased as making a new job", () => {
    const names = searchTools("make a new haiku job haiku job", 3).map((t) => t.name);
    expect(names[0]).toBe("job_create");
  });

  it("stems the request's verb so 'creating jobs' finds the create tool", () => {
    const names = searchTools("skill for creating jobs work-router job path", 3).map((t) => t.name);
    expect(names[0]).toBe("job_create");
  });

  it("ignores stopwords, so 'for' in a description earns nothing", () => {
    const names = searchTools("for", 3).map((t) => t.name);
    expect(names).toEqual([]);
  });

  it("weights a name segment over a description mention", () => {
    const names = searchTools("site", 2).map((t) => t.name);
    expect(names[0]).toBe("site_admin");
  });

  it("still answers an exact name first", () => {
    const names = searchTools("job_list", 2).map((t) => t.name);
    expect(names[0]).toBe("job_list");
  });
});
