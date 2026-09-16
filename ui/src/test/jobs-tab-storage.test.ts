/** @vitest-environment jsdom */

import { afterEach, describe, expect, it } from "vitest";

import {
  JOBS_DEFAULT_TAB,
  jobsTabStorageKey,
  readJobsTab,
  sweepJobsTabStorage,
  writeJobsTab,
} from "@/lib/jobs-tab-storage";

const JOB = "job-1";
const KEY = jobsTabStorageKey(JOB);

afterEach(() => localStorage.clear());

describe("the job page's remembered tab", () => {
  it("forgets the job rather than remembering the tab it opens on", () => {
    localStorage.setItem(KEY, JOBS_DEFAULT_TAB);
    writeJobsTab(JOB, JOBS_DEFAULT_TAB);
    expect(localStorage.getItem(KEY)).toBeNull();
    // The Coordinator tab was renamed Team: the old name is the default too.
    localStorage.setItem(KEY, "Coordinator");
    writeJobsTab(JOB, "Coordinator");
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it("remembers a tab the person chose, and hands it back", () => {
    writeJobsTab(JOB, "Files");
    expect(localStorage.getItem(KEY)).toBe("Files");
    expect(readJobsTab(JOB)).toBe("Files");
    expect(localStorage.getItem(KEY)).toBe("Files");
  });

  it("clears an entry already holding the default as it reads it", () => {
    localStorage.setItem(KEY, JOBS_DEFAULT_TAB);
    expect(readJobsTab(JOB)).toBeNull();
    expect(localStorage.getItem(KEY)).toBeNull();
    localStorage.setItem(KEY, "Coordinator");
    expect(readJobsTab(JOB)).toBeNull();
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it("has nothing to restore for a job never visited", () => {
    expect(localStorage.getItem(KEY)).toBeNull();
    expect(readJobsTab(JOB)).toBeNull();
  });

  it("says nothing when the browser refuses storage", () => {
    const getItem = Storage.prototype.getItem;
    const setItem = Storage.prototype.setItem;
    Storage.prototype.getItem = () => { throw new Error("denied"); };
    Storage.prototype.setItem = () => { throw new Error("denied"); };
    try {
      expect(() => writeJobsTab(JOB, "Files")).not.toThrow();
      expect(readJobsTab(JOB)).toBeNull();
    } finally {
      Storage.prototype.getItem = getItem;
      Storage.prototype.setItem = setItem;
    }
  });
});

describe("the sweep over every remembered job tab", () => {
  it("drops the entries at the default and keeps the chosen ones", () => {
    localStorage.setItem(jobsTabStorageKey("a"), "Team");
    localStorage.setItem(jobsTabStorageKey("b"), "Coordinator");
    localStorage.setItem(jobsTabStorageKey("c"), "Files");
    localStorage.setItem("oc:banner-dismissed:a", "1");
    expect(sweepJobsTabStorage()).toBe(2);
    expect(localStorage.getItem(jobsTabStorageKey("a"))).toBeNull();
    expect(localStorage.getItem(jobsTabStorageKey("b"))).toBeNull();
    expect(localStorage.getItem(jobsTabStorageKey("c"))).toBe("Files");
    expect(localStorage.getItem("oc:banner-dismissed:a")).toBe("1");
    expect(sweepJobsTabStorage()).toBe(0);
  });
});
