import { describe, expect, it } from "vitest";

import { resolveProjectResourceAccess } from "../../easyclaw/src/projects/resource-access.js";

describe("effective project resource access", () => {
  it("gives a canonical owner full access without a materialised link", () => {
    expect(resolveProjectResourceAccess({ owner: true })).toEqual({
      use: true,
      manage: true,
      scope: "owner",
    });
  });

  it("maps project/global use and manage policies", () => {
    expect(resolveProjectResourceAccess({
      owner: false,
      connection: { access: "use", projectIds: ["p1"], global: false },
    })).toEqual({ use: true, manage: false, scope: "project" });
    expect(resolveProjectResourceAccess({
      owner: false,
      connection: { access: "manage", projectIds: [], global: true },
    })).toEqual({ use: true, manage: true, scope: "global" });
  });

  it("fails closed without ownership or an effective connection", () => {
    expect(resolveProjectResourceAccess({ owner: false })).toEqual({
      use: false,
      manage: false,
      scope: "none",
    });
  });
});
