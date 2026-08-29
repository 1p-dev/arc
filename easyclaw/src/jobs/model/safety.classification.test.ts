import { describe, expect, it } from "vitest";
import type { Job, Run, Task } from "../../orchestration/types.js";
import { classifyTerminal, resolveMaxResumeAttempts, resumeBudgetExhausted } from "./safety.js";

// #29: platform-level resume cap (incl 0) and dirty-completion classification.

const job = (cfg?: { maxResumeAttempts?: number }, resumeAttempts?: number): Job =>
  ({
    team: { config: { planApproval: false, ...cfg } },
    orchestrator: resumeAttempts === undefined ? undefined : { resumeAttempts },
  }) as Job;

const run = (status: string): Run => ({ status }) as Run;
const task = (status: string): Task => ({ status }) as Task;

describe("resolveMaxResumeAttempts", () => {
  it("honours a per-job cap, including 0", () => {
    expect(resolveMaxResumeAttempts(job({ maxResumeAttempts: 0 }), 3)).toBe(0);
    expect(resolveMaxResumeAttempts(job({ maxResumeAttempts: 5 }), 3)).toBe(5);
  });
  it("falls back to the platform default when unset or invalid", () => {
    expect(resolveMaxResumeAttempts(job(), 3)).toBe(3);
    expect(resolveMaxResumeAttempts(job({ maxResumeAttempts: -2 }), 3)).toBe(3);
    expect(resolveMaxResumeAttempts(job({ maxResumeAttempts: NaN }), 3)).toBe(3);
  });
});

describe("resumeBudgetExhausted", () => {
  it("treats maxResumeAttempts=0 as exhausted from the very first need (the JSG-1R case)", () => {
    expect(resumeBudgetExhausted(job({ maxResumeAttempts: 0 }, 0), 3)).toBe(true);
  });
  it("exhausts at the cap, not before", () => {
    expect(resumeBudgetExhausted(job(undefined, 2), 3)).toBe(false);
    expect(resumeBudgetExhausted(job(undefined, 3), 3)).toBe(true);
  });
});

describe("classifyTerminal (runs only)", () => {
  it("clean when every run is done", () => {
    const c = classifyTerminal([run("done"), run("done")]);
    expect(c).toMatchObject({ allTerminal: true, allClean: true, hasFailures: false });
  });
  it("dirty when terminal but a run failed", () => {
    const c = classifyTerminal([run("done"), run("failed")]);
    expect(c).toMatchObject({ allTerminal: true, allClean: false, hasFailures: true });
  });
  it("not terminal while a run is still active", () => {
    const c = classifyTerminal([run("done"), run("active")]);
    expect(c.allTerminal).toBe(false);
    expect(c.allClean).toBe(false);
  });
  it("empty run set is not a clean completion", () => {
    expect(classifyTerminal([])).toMatchObject({ allTerminal: false, allClean: false });
  });
});

describe("classifyTerminal (runs + tasks)", () => {
  it("clean when all runs done and all tasks done/dropped", () => {
    const c = classifyTerminal([run("done")], [task("done"), task("dropped")]);
    expect(c).toMatchObject({ allTerminal: true, allClean: true, hasFailures: false });
  });
  it("dirty when a task failed even though runs are done", () => {
    const c = classifyTerminal([run("done")], [task("done"), task("failed")]);
    expect(c).toMatchObject({ allTerminal: true, allClean: false, hasFailures: true });
  });
  it("not terminal while a task is still claimed", () => {
    const c = classifyTerminal([run("done")], [task("claimed")]);
    expect(c.allTerminal).toBe(false);
  });
});
