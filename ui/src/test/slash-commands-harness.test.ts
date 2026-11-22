import { describe, expect, it } from "vitest";
import { slashCommandsFor } from "@/components/chat/SlashCommandPalette";

/**
 * A harness chat's slash palette offers the commands that apply there: `/model` and `/think` change its harness's
 * model and effort (runtime `directive-handling.harness-model.ts`), and the rest are about Arc's own run.
 */
describe("the slash palette in a chat on a coding harness", () => {
  it("offers /stop, /model, /think and /whoami, and none of Arc's own run", () => {
    expect(slashCommandsFor(true).map((command) => command.command)).toEqual(["/stop", "/model", "/think", "/whoami"]);
    expect(slashCommandsFor(false).length).toBeGreaterThan(slashCommandsFor(true).length);
  });
});
