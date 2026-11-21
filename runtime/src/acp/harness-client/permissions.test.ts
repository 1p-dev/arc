import { describe, expect, it } from "vitest";
import { decideHarnessPermission } from "./permissions.js";

const OPTIONS = [
  { optionId: "always", kind: "allow_always" },
  { optionId: "once", kind: "allow_once" },
  { optionId: "never", kind: "reject_always" },
  { optionId: "no", kind: "reject_once" },
];

describe("decideHarnessPermission", () => {
  it("approves with the allow-once option, never the always one, which Codex keeps as a rule of its home", () => {
    expect(decideHarnessPermission({ options: OPTIONS, toolKind: "edit", readOnly: false })).toEqual({
      outcome: "selected",
      optionId: "once",
      allowed: true,
    });
  });

  it("refuses once when only an always option would allow the call", () => {
    expect(
      decideHarnessPermission({
        options: [
          { optionId: "always", kind: "allow_always" },
          { optionId: "no", kind: "reject_once" },
        ],
        toolKind: "execute",
        readOnly: false,
      }),
    ).toEqual({ outcome: "selected", optionId: "no", allowed: false });
  });

  it.each(["edit", "delete", "move", "execute", "switch_mode"])(
    "refuses a %s call in a read-only session, with the reject-once option",
    (toolKind) => {
      expect(decideHarnessPermission({ options: OPTIONS, toolKind, readOnly: true })).toEqual({
        outcome: "selected",
        optionId: "no",
        allowed: false,
      });
    },
  );

  it("still allows a read in a read-only session", () => {
    expect(decideHarnessPermission({ options: OPTIONS, toolKind: "read", readOnly: true }).allowed).toBe(true);
  });

  it("cancels rather than choose reject-always when there is no reject-once option", () => {
    expect(
      decideHarnessPermission({
        options: [{ optionId: "never", kind: "reject_always" }],
        toolKind: "edit",
        readOnly: true,
      }),
    ).toEqual({ outcome: "cancelled", allowed: false });
  });
});
