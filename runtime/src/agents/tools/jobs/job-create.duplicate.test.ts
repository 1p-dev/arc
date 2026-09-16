import { describe, expect, it } from "vitest";
import { resolveSlugAgainstExisting } from "./job-create.js";

const jobs = [
  { id: "open-1", title: "Three Haikus", slug: "three-haikus", status: "active" },
  { id: "done-1", title: "Weekly Digest", slug: "weekly-digest", status: "completed" },
  { id: "done-2", title: "Weekly Digest", slug: "weekly-digest-2", status: "cancelled" },
];

describe("job_create duplicate rule", () => {
  it("names the open job that already carries the slug", () => {
    expect(resolveSlugAgainstExisting(jobs, "three-haikus")).toEqual({
      kind: "open",
      job: { id: "open-1", title: "Three Haikus", status: "active" },
    });
  });

  it("numbers the slug past finished jobs with the same name", () => {
    expect(resolveSlugAgainstExisting(jobs, "weekly-digest")).toEqual({ kind: "slug", slug: "weekly-digest-3" });
  });

  it("keeps a slug nobody holds", () => {
    expect(resolveSlugAgainstExisting(jobs, "monthly-report")).toEqual({ kind: "slug", slug: "monthly-report" });
  });

  it("derives the slug from the title when a job carries none", () => {
    const legacy = [{ id: "old", title: "Monthly Report", status: "active" }];
    expect(resolveSlugAgainstExisting(legacy, "monthly-report").kind).toBe("open");
  });
});
