import { describe, expect, it } from "vitest";

import { getToolset, searchToolsets } from "../../easyclaw/src/agents/tools/registry/toolsets.js";

describe("searchToolsets", () => {
  // context_search takes the default three; tools_search asks for more.
  it("returns at most three by default and honours a wider limit", () => {
    expect(searchToolsets("job").length).toBeLessThanOrEqual(3);
    expect(searchToolsets("").length).toBeLessThanOrEqual(3);
    expect(searchToolsets("job", 10).length).toBeGreaterThan(
      searchToolsets("job").length - 1,
    );
    expect(searchToolsets("job", 10).length).toBeLessThanOrEqual(10);
  });

  it("finds a group by its id", () => {
    expect(searchToolsets("job-admin")[0]?.id).toBe("job-admin");
  });

  it("finds the group holding a tool the agent can name", () => {
    const ids = searchToolsets("task_claim").map((s) => s.id);
    expect(ids.length).toBeGreaterThan(0);
    for (const id of ids) {
      expect(getToolset(id)).toBeDefined();
    }
    expect(ids.some((id) => getToolset(id)!.tools.includes("task_claim"))).toBe(true);
  });

  it("ranks an id match above a group that merely contains that tool", () => {
    const [first] = searchToolsets("project-set");
    expect(first?.id).toBe("project-set");
  });

  it("returns nothing for a query that matches no group", () => {
    expect(searchToolsets("zzz-no-such-capability")).toEqual([]);
  });

  // Short words substring-match half the catalogue ("an" is inside manage,
  // channel, plan), which used to return three confident, useless matches.
  it("ignores short words and single coincidental hits", () => {
    expect(searchToolsets("send an email")).toEqual([]);
  });

  it("still answers a natural-language query", () => {
    expect(searchToolsets("read a file in a workspace")[0]?.id).toBe("workspace-use");
  });
});
