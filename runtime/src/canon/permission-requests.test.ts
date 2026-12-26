/**
 * Permission requests (private-repo/1p/plans/exec-approvals/sections/01-the-modes.md,
 * section 9): what an agent may ask for, and how the question and its answer
 * read.
 */

import { describe, expect, it } from "vitest";
import { PERMISSION_APPROVAL_WINDOW_MS } from "./exec-permission-modes.js";
import {
  PERMISSION_REQUEST_WINDOW_MS,
  describePermissionRequest,
  describePermissionRequestOutcome,
  normalizePermissionRequestChange,
  permissionRequestKindFitsTarget,
} from "./permission-requests.js";

const nova = { requester: "Nova", target: "Nova", self: true };
const forHelper = { requester: "Nova", target: "Helper", self: false };

describe("what a request can ask for", () => {
  it("takes a mode, tools or workspace shares, sorted and without repeats", () => {
    expect(normalizePermissionRequestChange({ kind: "mode", mode: "everything" })).toEqual({
      ok: true,
      change: { kind: "mode", mode: "everything" },
    });
    expect(normalizePermissionRequestChange({ kind: "tools", allow: ["web_fetch", " exec", "web_fetch"] })).toEqual({
      ok: true,
      change: { kind: "tools", allow: ["exec", "web_fetch"], deny: [] },
    });
    expect(normalizePermissionRequestChange({ kind: "workspaces", share: ["ws-docs"] })).toEqual({
      ok: true,
      change: { kind: "workspaces", share: ["ws-docs"], unshare: [] },
    });
  });

  it.each([
    [undefined, "say what"],
    [{ kind: "mode", mode: "yolo" }, "mode must be"],
    [{ kind: "tools" }, "at least one tool"],
    [{ kind: "tools", allow: ["exec"], deny: ["exec"] }, "both allowed and denied"],
    [{ kind: "tools", allow: ["*"] }, "lists of tool names"],
    [{ kind: "tools", allow: "exec" }, "lists of tool names"],
    [{ kind: "tools", profile: "main" }, "worker or coding"],
    [{ kind: "tools", profile: "coding", allow: ["exec"] }, "on its own"],
    [{ kind: "tools", profile: "coding", group: "main" }, "on its own"],
    [{ kind: "workspaces" }, "at least one workspace"],
    [{ kind: "sandbox-admin" }, "true or false"],
    [{ kind: "config" }, "kind must be"],
  ])("refuses %j", (input, reason) => {
    const result = normalizePermissionRequestChange(input);
    expect(result.ok).toBe(false);
    expect(result.ok ? "" : result.reason).toContain(reason);
  });
});

describe("which agent a request can be for", () => {
  it("asks a sandboxed agent's owner for shares and admin, and anyone else for a mode or tools", () => {
    expect(permissionRequestKindFitsTarget("workspaces", true)).toBe(true);
    expect(permissionRequestKindFitsTarget("sandbox-admin", true)).toBe(true);
    expect(permissionRequestKindFitsTarget("tools", true)).toBe(false);
    expect(permissionRequestKindFitsTarget("mode", true)).toBe(false);
    expect(permissionRequestKindFitsTarget("mode", false)).toBe(true);
    expect(permissionRequestKindFitsTarget("tools", false)).toBe(true);
    expect(permissionRequestKindFitsTarget("workspaces", false)).toBe(false);
  });
});

describe("the question on the card", () => {
  it("reads as the plan words it", () => {
    expect(describePermissionRequest(forHelper, { kind: "mode", mode: "everything" })).toBe(
      "Nova asks to let Helper use Everything",
    );
    expect(describePermissionRequest(nova, { kind: "tools", allow: ["web_fetch"], deny: [] })).toBe(
      "Nova asks to use web_fetch",
    );
    expect(
      describePermissionRequest(forHelper, { kind: "tools", allow: ["exec", "web_fetch"], deny: ["browser"] }),
    ).toBe("Nova asks to let Helper use exec and web_fetch, and stop using browser");
    expect(describePermissionRequest(forHelper, { kind: "workspaces", share: ["ws-docs"], unshare: [] })).toBe(
      "Nova asks to let Helper read the ws-docs workspace",
    );
    expect(describePermissionRequest(forHelper, { kind: "sandbox-admin", enabled: true })).toBe(
      "Nova asks to let Helper manage other sandboxes as admin",
    );
  });
});

describe("a change of an agent's type", () => {
  const change = { kind: "tools" as const, profile: "coding" as const, allow: [], deny: [] };

  it("is taken by its name alone, and asked and answered in its own words", () => {
    expect(normalizePermissionRequestChange({ kind: "tools", profile: "coding" })).toEqual({ ok: true, change });
    expect(describePermissionRequest(forHelper, change)).toBe("Nova asks to make Helper a coding agent");
    expect(describePermissionRequest(nova, { ...change, profile: "worker" })).toBe("Nova asks to become a worker");
    expect(describePermissionRequestOutcome(forHelper, change, "approved")).toBe(
      "The operator approved your request: Helper is now a coding agent, from the next message. Continue the task.",
    );
    expect(describePermissionRequestOutcome(forHelper, change, "denied")).toContain("Nothing changed");
    expect(describePermissionRequestOutcome(forHelper, change, "expired")).toContain("nothing changed");
  });
});

describe("what the asking agent is told", () => {
  const change = { kind: "mode", mode: "everything" } as const;

  it("says what changed, or that nothing did, and to carry on", () => {
    expect(describePermissionRequestOutcome(forHelper, change, "approved")).toBe(
      "The operator approved your request: Helper can now use Everything. Continue the task.",
    );
    expect(describePermissionRequestOutcome(nova, change, "denied")).toContain("Nothing changed");
    expect(describePermissionRequestOutcome(nova, change, "expired")).toContain("nothing changed");
  });

  it("waits as long as an approval does", () => {
    expect(PERMISSION_REQUEST_WINDOW_MS).toBe(PERMISSION_APPROVAL_WINDOW_MS);
  });
});
