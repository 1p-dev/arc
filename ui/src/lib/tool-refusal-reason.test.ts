import { describe, expect, it } from "vitest";
import { extractToolRefusal } from "./tool-refusal-reason";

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
