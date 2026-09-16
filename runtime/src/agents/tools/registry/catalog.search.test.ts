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
