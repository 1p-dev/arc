/**
 * Two rules of `job-maker.ts` from the review of lane G (eddd3a0a5b): what an
 * edit does to the jobs a job descends from (G2), and where a main job runs
 * (G4). The hostile cases are an agent's edit trying to shed a lineage, and an
 * agent's main job aimed at another agent's live chat.
 */

import { describe, expect, it } from "vitest";
import { mainJobRunsIsolated, parentJobsAfterEdit } from "./job-maker.js";

const RESHAPE = { payload: { kind: "agentTurn" as const, message: "other words" } };

describe("the jobs a job descends from, after an edit", () => {
  it("takes on the jobs of an agent's turn that reshapes it, after the ones it has", () => {
    expect(
      parentJobsAfterEdit({
        operatorCaller: false,
        operatorSavedWords: false,
        editorJobs: { scheduledJobs: ["job-w"] },
        currentParents: { scheduledJobs: ["job-t"] },
        patch: RESHAPE,
      }),
    ).toEqual({ set: { parentJobs: ["job-t", "job-w"] } });
  });

  // A parent that has fired its last is gone from the store, so its stamp is all that says who made it.
  it("keeps each parent's maker stamp, the ones it has and the editing turn's", () => {
    expect(
      parentJobsAfterEdit({
        operatorCaller: false,
        operatorSavedWords: false,
        editorJobs: {
          scheduledJobs: ["job-w"],
          scheduledJobMakers: { "job-w": { makerSessionKey: "agent:main:main" } },
        },
        currentParents: { scheduledJobs: ["job-t"], scheduledJobMakers: { "job-t": { writtenBy: "operator" } } },
        patch: RESHAPE,
      }),
    ).toEqual({
      set: {
        parentJobs: ["job-t", "job-w"],
        parentJobMakers: { "job-t": { writtenBy: "operator" }, "job-w": { makerSessionKey: "agent:main:main" } },
      },
    });
  });

  // Hostile: an agent's edit from a turn that descends from no job never clears the lineage it would shed.
  it("never sheds one for an agent's edit, whatever its turn carries", () => {
    for (const editorJobs of [undefined, { scheduledJobs: [] }]) {
      expect(
        parentJobsAfterEdit({
          operatorCaller: false,
          operatorSavedWords: false,
          editorJobs,
          currentParents: { scheduledJobs: ["job-t"] },
          patch: RESHAPE,
        }),
      ).toBe("keep");
    }
  });

  it("is left alone by an edit that reshapes nothing", () => {
    expect(
      parentJobsAfterEdit({
        operatorCaller: false,
        operatorSavedWords: false,
        editorJobs: { scheduledJobs: ["job-w"] },
        currentParents: { scheduledJobs: ["job-t"] },
        patch: { enabled: false },
      }),
    ).toBe("keep");
  });

  it("goes when the operator saves the job's words, and stays for their other edits", () => {
    const operatorEdit = (operatorSavedWords: boolean) =>
      parentJobsAfterEdit({
        operatorCaller: true,
        operatorSavedWords,
        editorJobs: undefined,
        currentParents: { scheduledJobs: ["job-t"] },
        patch: RESHAPE,
      });
    expect(operatorEdit(true)).toBe("clear");
    expect(operatorEdit(false)).toBe("keep");
  });
});

describe("where a main job runs", () => {
  const MAINS_CHAT = "agent:main:main";

  it("wakes the chat it names for the operator's own job", () => {
    expect(mainJobRunsIsolated({ job: { writtenBy: "operator" }, wokenSessionKey: MAINS_CHAT })).toBe(false);
  });

  it("wakes the chat it names when that chat made it, whatever the case of the key", () => {
    expect(mainJobRunsIsolated({ job: { makerSessionKey: "Agent:Main:Main" }, wokenSessionKey: MAINS_CHAT })).toBe(
      false,
    );
  });

  // Hostile: a worker's job aimed at main's live chat would leave its words where an operator turn acts on them.
  it("runs on its own when another session made it", () => {
    expect(mainJobRunsIsolated({ job: { makerSessionKey: "agent:worker:main" }, wokenSessionKey: MAINS_CHAT })).toBe(
      true,
    );
  });

  // An operator job made before the stamp and never re-saved, or one an agent edited, records no maker
  // (the operator regression the review accepted: such a job needs a re-save to wake main's chat again).
  it("runs on its own when it records no maker", () => {
    expect(mainJobRunsIsolated({ job: {}, wokenSessionKey: MAINS_CHAT })).toBe(true);
  });
});
