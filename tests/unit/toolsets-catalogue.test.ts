import { describe, expect, it } from "vitest";

import { expandToolset, getToolset, listToolsets, searchToolsets } from "../../easyclaw/src/agents/tools/registry/toolsets.js";

/**
 * Chunk 05 characterisation: the toolset catalogue as data, plus the lookup
 * and search contract `tools_load`, `tools_manage`, `tools_search`,
 * `context_search` and the `## Available Toolsets` prompt table rely on.
 * Pinned before the module moves to the gateway; byte-for-byte after.
 * The ranking cases in toolset-search.test.ts stay where they are; this
 * file pins the table itself and the weights that file leaves implicit.
 */

describe("toolset catalogue as data", () => {
  it("advertises exactly the pinned toolsets: ids, labels, descriptions and member order", () => {
    expect(listToolsets()).toMatchSnapshot();
  });

  it("lists toolsets sorted by id", () => {
    const ids = listToolsets().map((set) => set.id);
    expect(ids).toEqual([...ids].sort((a, b) => a.localeCompare(b)));
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("keeps the temporary #74 session-recovery toolset until its removal trigger fires", () => {
    // Its id leads with `temp-` so it sorts visibly; the removal condition is
    // in the source comment (gateway tool enum or a plugin RPC namespace).
    expect(getToolset("temp-session-recovery-74")?.tools).toEqual([
      "oc_sessions_repoint",
      "oc_sessions_reload",
      "oc_sessions_cache_status",
      "oc_sessions_delete",
      "oc_sessions_restore_from_trash",
      "oc_sessions_adopt",
      "oc_sessions_batch",
      "oc_sessions_recover_all",
      "oc_sessions_restore_from_archive",
      "oc_sessions_find_reset_stubs",
      "oc_session_index_repair",
    ]);
  });
});

describe("toolset lookup", () => {
  it("resolves a toolset by exact id and nothing for an unknown one", () => {
    expect(getToolset("job-admin")?.label).toBe("Job admin");
    expect(getToolset("Job-Admin")).toBeUndefined();
    expect(getToolset("")).toBeUndefined();
  });

  it("expands a toolset to a fresh copy of its member names, or an empty list when unknown", () => {
    const expanded = expandToolset("job-runs");
    expect(expanded).toEqual(["run_create", "run_start", "run_complete"]);
    expanded.push("mutated");
    expect(getToolset("job-runs")?.tools).toEqual(["run_create", "run_start", "run_complete"]);
    expect(expandToolset("no-such-set")).toEqual([]);
  });
});

describe("toolset search weights", () => {
  it("answers an empty or all-short query with the first ids of the sorted listing", () => {
    expect(searchToolsets("")).toEqual(listToolsets().slice(0, 3));
    expect(searchToolsets("a to", 2)).toEqual(listToolsets().slice(0, 2));
  });

  it("drops a group whose only signal is one substring hit against a member name", () => {
    // `runs` is a substring of oc_active_runs / oc_subagent_runs in the
    // sessions set (score 1) and nothing else there says runs; the threshold
    // is 2, so sessions must not be offered while flow-runs and job-runs are.
    const ids = searchToolsets("runs", 10).map((set) => set.id);
    expect(ids).toContain("flow-runs");
    expect(ids).toContain("job-runs");
    expect(ids).not.toContain("sessions");
  });

  it("never offers a one-tool group, even by its exact id or member", () => {
    expect(getToolset("audio")?.tools).toHaveLength(1);
    expect(getToolset("heal-models-providers")?.tools).toHaveLength(1);
    expect(searchToolsets("audio_say", 10)).toEqual([]);
    expect(searchToolsets("heal-models-providers", 10)).toEqual([]);
  });

  it("weights an exact member name above a prose mention of it", () => {
    // task_spawn_worker is a member of coordinator-control and job-manage
    // (exact member, 6) and appears in no other set's prose alone.
    const ids = searchToolsets("task_spawn_worker", 10).map((set) => set.id);
    expect(ids.slice(0, 2).sort()).toEqual(["coordinator-control", "job-manage"]);
  });

  it("orders equal scores by id", () => {
    // flow_runs_get is an exact member of flow-runs and of flowdown-coordinator
    // (6 each) and appears in neither identity nor prose, so the two tie and
    // the id decides.
    const ids = searchToolsets("flow_runs_get", 10).map((set) => set.id);
    expect(ids.slice(0, 2)).toEqual(
      ["flow-runs", "flowdown-coordinator"].sort((a, b) => a.localeCompare(b)),
    );
  });
});
