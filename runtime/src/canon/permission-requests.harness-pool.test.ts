import { describe, expect, it } from "vitest";
import {
  PERMISSION_REQUEST_KINDS,
  describePermissionRequest,
  describePermissionRequestOutcome,
  normalizePermissionRequestChange,
  permissionRequestKindIsInstanceWide,
} from "./permission-requests.js";

/**
 * The harness-pool card: an account that can bill goes into a coding harness's own list only on the operator's yes,
 * on a card that names the account, how it bills and that the harness then uses it by itself.
 */

const ADD = {
  kind: "harness-pool",
  harness: "claude",
  harnessLabel: "Claude Code",
  profileId: "openai:key",
  provider: "openai",
  label: "OpenAI",
  phrase: "pay_per_use",
};

describe("the harness-pool card", () => {
  it("is a kind about the instance, not an agent", () => {
    expect(PERMISSION_REQUEST_KINDS).toContain("harness-pool");
    expect(permissionRequestKindIsInstanceWide("harness-pool")).toBe(true);
  });

  it("asks to add the account to the harness's accounts, saying how it bills", () => {
    const parsed = normalizePermissionRequestChange({ ...ADD, position: 1 });
    if (!parsed.ok) {
      throw new Error(parsed.reason);
    }
    expect(parsed.change).toMatchObject({
      kind: "harness-pool",
      harness: "claude",
      profileId: "openai:key",
      position: 1,
    });
    expect(describePermissionRequest({ requester: "Nova", target: "Nova", self: true }, parsed.change)).toBe(
      "Nova asks to add the account OpenAI, which bills per use, to Claude Code's accounts, so that Claude Code uses it by itself in the list's order",
    );
    expect(
      describePermissionRequestOutcome({ requester: "Nova", target: "Nova", self: true }, parsed.change, "denied"),
    ).toContain("Nothing changed");
  });

  it.each([
    ["an account that cannot bill, which needs no card", { phrase: "in_your_plan" }],
    ["a phrase that is not a billing phrase", { phrase: "cheap" }],
    ["a harness that is not a routing name", { harness: "Claude Code" }],
    ["a label over two lines", { label: "OpenAI\nNow" }],
    ["a place that is not one", { position: -1 }],
  ])("refuses %s", (_label, override) => {
    expect(normalizePermissionRequestChange({ ...ADD, ...override })).toMatchObject({ ok: false });
  });
});
