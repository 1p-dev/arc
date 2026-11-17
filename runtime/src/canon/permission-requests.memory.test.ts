import { describe, expect, it } from "vitest";
import {
  PERMISSION_REQUEST_KINDS,
  describePermissionRequest,
  describePermissionRequestOutcome,
  normalizePermissionRequestChange,
  permissionRequestKindIsInstanceWide,
} from "./permission-requests.js";

/**
 * The memory card (memory-space-providers, section 08, "Billing choices are
 * cards"): using a paying memory account automatically is the operator's yes
 * on a card naming what it is used for, how it bills and what leaves.
 */

const PLACE = {
  kind: "memory",
  action: "place",
  account: "fold-cloud:1b2c",
  label: "Fold",
  phrase: "pay_per_use",
  uses: "Its 2 connected spaces are then searched in every search of the projects they are connected to.",
  sends: "The words of each such search leave this instance for Fold.",
};

describe("the memory card", () => {
  it("is a kind about the instance, not an agent", () => {
    expect(PERMISSION_REQUEST_KINDS).toContain("memory");
    expect(permissionRequestKindIsInstanceWide("memory")).toBe(true);
  });

  it("asks to use the account by itself, saying how it bills", () => {
    const parsed = normalizePermissionRequestChange(PLACE);
    expect(parsed).toMatchObject({ ok: true, change: { kind: "memory", action: "place", account: "fold-cloud:1b2c" } });
    if (!parsed.ok) {
      throw new Error(parsed.reason);
    }
    expect(describePermissionRequest({ requester: "Nova", target: "Nova", self: true }, parsed.change)).toBe(
      "Nova asks to let Player One use the memory account Fold by itself, which bills per use",
    );
    expect(
      describePermissionRequestOutcome({ requester: "Nova", target: "Nova", self: true }, parsed.change, "denied"),
    ).toContain("Nothing changed");
  });

  it.each([
    ["an action it does not know", { action: "share" }],
    ["an account id with a space", { account: "fold cloud" }],
    ["a phrase that is not a billing phrase", { phrase: "cheap" }],
    ["a label over two lines", { label: "Fold\nNow" }],
    ["no terms", { uses: "" }],
  ])("refuses %s", (_label, override) => {
    expect(normalizePermissionRequestChange({ ...PLACE, ...override })).toMatchObject({ ok: false });
  });
});

describe("the memory card for a space's member", () => {
  const MEMBER = {
    kind: "memory",
    action: "member",
    account: "fold-cloud:1b2c",
    space: "docs-a1b2",
    spaceLabel: "Launch notes",
    target: { email: "kit@example.org" },
    who: "kit@example.org",
    level: "contribute",
    pays: "The space's owner pays for what they do in it.",
  };

  it("asks to give a person a level on the space", () => {
    const parsed = normalizePermissionRequestChange(MEMBER);
    if (!parsed.ok) {
      throw new Error(parsed.reason);
    }
    expect(describePermissionRequest({ requester: "Nova", target: "Nova", self: true }, parsed.change)).toBe(
      "Nova asks to give kit@example.org Contributor on the memory space Launch notes",
    );
  });

  it.each([
    ["two ways to name who", { target: { email: "kit@example.org", person: "u-kit" } }],
    ["a path in a team's id", { target: { team: "../other" } }],
    ["a level Fold does not have", { level: "owner" }],
    ["no line on who pays", { pays: "" }],
  ])("refuses %s", (_label, override) => {
    expect(normalizePermissionRequestChange({ ...MEMBER, ...override })).toMatchObject({ ok: false });
  });
});
