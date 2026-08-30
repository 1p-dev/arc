import { describe, expect, it } from "vitest";

import { filterSearchHitsForProject } from "../../easyclaw/src/search/project-membership.js";

describe("Project search event filtering", () => {
  const membership = {
    agents: new Set<string>(),
    workspaces: new Set<string>(),
    jobs: new Set<string>(),
    sessions: new Set(["agent:main:project-session"]),
  };

  it("keeps compaction reports for sessions in the Project", () => {
    const hit = {
      type: "compaction_report",
      session_key: "agent:main:project-session",
      entry_id: "report-entry",
    };

    expect(filterSearchHitsForProject([hit], membership)).toEqual([hit]);
  });

  it("rejects compaction reports for sessions outside the Project", () => {
    const hit = {
      type: "compaction_report",
      session_key: "agent:main:other-session",
      entry_id: "other-report-entry",
    };

    expect(filterSearchHitsForProject([hit], membership)).toEqual([]);
  });
});
