import { describe, expect, it } from "vitest";
import { extractStoppedCommand, extractToolRefusal, withoutConfirmToken } from "./tool-refusal-reason";

describe("extractToolRefusal", () => {
  it("extracts confirm_required reasons and strips the model retry tail and confirm token", () => {
    const payload = JSON.stringify({
      status: "error",
      error: "confirm_required",
      message:
        "'Launch docs' belongs to project Arc; this chat is in project Player One. If you mean to reach it, send the same workspace_write_file call again with confirm: \"confirm-tok-123\" and reason: one line on why. The token works once, for this exact call, for the next 2 minutes.",
    });

    expect(extractToolRefusal(payload)).toEqual({
      kind: "confirm_required",
      reason: "'Launch docs' belongs to project Arc; this chat is in project Player One.",
    });
  });

  it("handles stale-token confirm_required and recursive delete confirmation shapes", () => {
    const stale = {
      status: "forbidden",
      error: "confirm_required",
      message:
        "'Launch docs' belongs to project Arc; this chat is in project Player One. The token sent was not taken: that token was issued to another chat or another run. If you mean to reach it, send the same workspace_write_file call again with confirm: \"confirm-tok-456\" and reason: one line on why.",
    };
    expect(extractToolRefusal(stale)).toEqual({
      kind: "confirm_required",
      reason:
        "'Launch docs' belongs to project Arc; this chat is in project Player One. The token sent was not taken: that token was issued to another chat or another run.",
    });

    const del = {
      status: "error",
      error: "workspace_delete_confirm_required",
      message:
        'Deleting docs removes everything inside it and cannot be undone. Repeat the exact path to confirm: confirm: "docs".',
    };
    expect(extractToolRefusal(del)).toEqual({
      kind: "confirm_required",
      reason: "Deleting docs removes everything inside it and cannot be undone.",
    });
  });

  it("extracts coded refusals and strips leading snake_case prefixes", () => {
    expect(
      extractToolRefusal(
        JSON.stringify({
          status: "error",
          error: "workspace_owned_by_another_agent",
          message: "workspace_owned_by_another_agent: 'Team notes' is another agent's private workspace.",
        }),
      ),
    ).toEqual({
      kind: "refused",
      reason: "'Team notes' is another agent's private workspace.",
    });

    expect(
      extractToolRefusal({
        status: "error",
        error: "owner_only",
        message: "Only your own chats can load Manage cron.",
      }),
    ).toEqual({
      kind: "refused",
      reason: "Only your own chats can load Manage cron.",
    });

    expect(
      extractToolRefusal({
        details: { refusal: true, error: "protected_path", message: "Protected path cannot be written directly." },
      }),
    ).toEqual({
      kind: "refused",
      reason: "Protected path cannot be written directly.",
    });
  });

  it("returns null for ordinary non-refusal failures and malformed payloads", () => {
    expect(extractToolRefusal("Command exited with code 1")).toBeNull();
    expect(extractToolRefusal(JSON.stringify({ status: "error", error: "timeout", message: "Timed out" }))).toBeNull();
    expect(extractToolRefusal({ status: "error", error: "confirm_required", message: "   " })).toBeNull();
    expect(extractToolRefusal(null)).toBeNull();
  });
});

describe("withoutConfirmToken", () => {
  it("leaves the one-time token out, and nothing else", () => {
    expect(withoutConfirmToken({ command: "rm -rf build", confirm: "confirm-sample", reason: "old build" })).toEqual({
      command: "rm -rf build",
      reason: "old build",
    });
    expect(withoutConfirmToken({ confirm: " confirm-sample " })).toEqual({});
  });

  it.each([[{ path: "docs", confirm: "docs" }], [{ confirm: true }], [{ command: "ls" }], [undefined]])(
    "gives back %j as it is",
    (args) => {
      expect(withoutConfirmToken(args as Record<string, unknown> | undefined)).toBe(args);
    },
  );
});

describe("extractStoppedCommand with a stored secret in the command", () => {
  const reason = "This is a recursive forced delete, so it did not run and nobody was asked.";
  const note = "[masked] stands for a stored secret (Sample key) taken out of this result.";
  const held = (command: string) =>
    `${reason} Check the facts below.\n${JSON.stringify(
      { status: "confirm-required", classLabel: "recursive forced delete", command, confirm: { token: "confirm-sample" } },
      null,
      2,
    )}`;

  it("reads it as held when the runtime's note follows the facts", () => {
    const expected = { kind: "confirm_required", reason };
    expect(extractStoppedCommand(`${held("KEY=[masked] rm -rf build")}\n${note}`, "KEY=sample-value rm -rf build")).toEqual(expected);
    expect(extractStoppedCommand(`${held("a [masked] b [masked]")}\n${note}`, "a one b two")).toEqual(expected);
  });

  it.each([
    ["another command", `${held("KEY=[masked] rm -rf build")}\n${note}`, "KEY=sample-value rm -rf dist"],
    ["the same words in another order", `${held("a [masked] b [masked] c")}\n${note}`, "a b c"],
    ["a masked command without the note", held("KEY=[masked] rm -rf build"), "KEY=sample-value rm -rf build"],
    ["other text after the facts", `${held("rm -rf build")}\nlast line`, "rm -rf build"],
  ])("does not for %s", (_what, result, command) => {
    expect(extractStoppedCommand(result, command)).toBeNull();
  });
});
