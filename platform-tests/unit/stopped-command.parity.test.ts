import { describe, expect, it } from "vitest";
import {
  buildConfirmRequiredResult,
  type ConfirmRequiredPayload,
} from "../../runtime/src/agents/exec-confirm/result.js";
import { extractStoppedCommand } from "../../ui/src/lib/tool-refusal-reason.js";

/**
 * The chat reads a command held for confirmation from the runtime's own answer, by its lead line and its facts. This
 * hands the chat's reader what the runtime builds, so a change to the answer on one side fails here.
 */

const COMMAND = "rm -rf build";
const REASON = "This is a recursive forced delete, so it did not run and nobody was asked.";

function payload(over: Partial<ConfirmRequiredPayload> = {}): ConfirmRequiredPayload {
  return {
    status: "confirm-required",
    class: "recursive-force-delete",
    classLabel: "recursive forced delete",
    command: COMMAND,
    cwd: "/srv/sample",
    targets: [{ operand: "build", path: "/srv/sample/build", exists: true, type: "directory", inWorkspace: true }],
    unresolved: [],
    extraCare: false,
    checklist: ["Is every target the one you mean?"],
    confirm: { token: "confirm-sample", expiresAtMs: 120_000, expiresInSeconds: 120, how: "Run exec again." },
    ...over,
  };
}

function textOf(result: ReturnType<typeof buildConfirmRequiredResult>): string {
  const block = result.content[0];
  return block?.type === "text" ? block.text : "";
}

describe("the chat's reading of a command held for confirmation", () => {
  it.each([
    ["with its targets listed", payload()],
    ["with no target listed", payload({ targets: [], unresolved: [{ operand: '"$1"', reason: "set at run time" }] })],
  ])("takes the first sentence of the runtime's answer, %s", (_what, facts) => {
    const result = buildConfirmRequiredResult(facts);
    const expected = { kind: "confirm_required", reason: REASON };
    expect(extractStoppedCommand(textOf(result), COMMAND)).toEqual(expected);
    // A running reply holds the whole result, written out as JSON.
    expect(extractStoppedCommand(JSON.stringify(result), COMMAND)).toEqual(expected);
  });

  it("leaves the same text alone as the output of another command", () => {
    expect(extractStoppedCommand(textOf(buildConfirmRequiredResult(payload())), "cat agent.log")).toBeNull();
  });
});
