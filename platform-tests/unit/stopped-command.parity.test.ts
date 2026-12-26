import { describe, expect, it } from "vitest";
import { CONFIRM_TOKEN_PREFIX } from "../../runtime/src/agents/confirm/tokens.js";
import {
  buildConfirmRequiredResult,
  buildPermissionFileWriteResult,
  type ConfirmRequiredPayload,
} from "../../runtime/src/agents/exec-confirm/result.js";
import { maskToolResult } from "../../runtime/src/agents/tool-result-mask/mask.js";
import { extractStoppedCommand, withoutConfirmToken } from "../../ui/src/lib/tool-refusal-reason.js";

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

  it("takes it for a write to a permission file too", () => {
    const command = "1p config set agents.defaults.userTimezone Europe/London";
    const result = buildPermissionFileWriteResult({
      status: "confirm-required",
      class: "permission-file-write",
      classLabel: "direct write to the config",
      command,
      cwd: "/srv/sample",
      label: "the config",
      target: "/srv/sample/1p.json",
      confirm: { token: "confirm-sample", expiresAtMs: 120_000, expiresInSeconds: 120, how: "Run exec again." },
    });
    const expected = {
      kind: "confirm_required",
      reason: "This is a direct write to the config, so it did not run and nobody was asked.",
    };
    expect(extractStoppedCommand(textOf(result), command)).toEqual(expected);
    expect(extractStoppedCommand(JSON.stringify(result), command)).toEqual(expected);
  });

  it("takes the runtime's words for a delete it could not read in full", () => {
    const classLabel = "delete in a line that could not be read in full";
    expect(extractStoppedCommand(textOf(buildConfirmRequiredResult(payload({ classLabel }))), COMMAND)).toEqual({
      kind: "confirm_required",
      reason: `This is a ${classLabel}, so it did not run and nobody was asked.`,
    });
  });

  it("leaves the same text alone as the output of another command", () => {
    expect(extractStoppedCommand(textOf(buildConfirmRequiredResult(payload())), "cat agent.log")).toBeNull();
  });
});

describe("the chat's reading of a held command that names a stored secret", () => {
  it("takes the runtime's masked answer, with its note after the facts, as held", () => {
    const stored = ["sample", "stored", "value"].join("-");
    const command = `KEY=${stored} rm -rf build`;
    const { result, hinted } = maskToolResult(
      buildConfirmRequiredResult(payload({ command })),
      [{ name: "Sample key", value: stored }],
      "call-1",
    );
    expect(hinted).toBe(true);
    expect(JSON.stringify(result)).not.toContain(stored);
    const expected = { kind: "confirm_required", reason: REASON };
    const text = result.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
    expect(extractStoppedCommand(text, command)).toEqual(expected);
    expect(extractStoppedCommand(JSON.stringify(result), command)).toEqual(expected);
  });
});

describe("the chat's arguments of a confirmed call", () => {
  it("leave out a token by the runtime's own prefix", () => {
    expect(withoutConfirmToken({ command: COMMAND, confirm: `${CONFIRM_TOKEN_PREFIX}sample` })).toEqual({ command: COMMAND });
  });
});
