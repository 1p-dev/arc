import { describe, expect, it } from "vitest";
import { entitySummary } from "@/pages/backups/export-summary";

describe("backup export summaries", () => {
  it("uses friendly labels for current selection keys", () => {
    expect(entitySummary({ memorySystems: ["memory-1"] })).toBe("1 Memory Space");
  });

  it("tolerates selection keys from historical exports", () => {
    expect(entitySummary({ sessions: ["one", "two"], cronJobs: "all" })).toBe(
      "2 Sessions, All Cron Jobs",
    );
  });
});
