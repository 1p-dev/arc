/**
 * The Google Workspace options form reaches the UI only through the agent's
 * `user_prompt` call, so the UI has no import path to the manifest. Its test
 * renders ui/src/test/fixtures/google-workspace-options-step.json, which is the
 * manifest's own options step; this file fails when the two drift. When the
 * form changes, regenerate it: `UPDATE_UI_FIXTURE=1 npx vitest run <this file>`
 * from runtime/.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { GMAIL_SETTINGS } from "./google-workspace-config.js";
import { GOOGLE_WORKSPACE_CONNECTION_MANIFEST } from "./google-workspace.js";

const UI_FIXTURE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../ui/src/test/fixtures/google-workspace-options-step.json",
);

function optionsForm() {
  const step = GOOGLE_WORKSPACE_CONNECTION_MANIFEST.setup.steps.find((entry) => entry.stage === "options");
  if (!step) {
    throw new Error("the Google Workspace manifest has no options step");
  }
  return step.form;
}

describe("Google Workspace options form", () => {
  it("offers Gmail settings as a separate opt-in question after the access level", () => {
    const fields = optionsForm().fields;
    const ids = fields.map((field) => field.id);
    expect(ids).toEqual(["administrator", "instanceScope", "services", "access", GMAIL_SETTINGS.option]);
    expect(fields.at(-1)).toEqual({
      type: "confirm",
      id: "gmailSettings",
      label: "Gmail settings: filters and vacation reply",
      description: GMAIL_SETTINGS.description,
      required: false,
      confirmLabel: "Turn on",
      denyLabel: "Leave off",
    });
    expect(GMAIL_SETTINGS.description).toContain("Filters can archive, delete or relabel incoming mail.");
    // The service list itself is unchanged: Gmail settings is not an eighth service.
    expect(fields.find((field) => field.id === "services")?.options?.map((option) => option.value)).toEqual([
      "calendar",
      "docs",
      "drive",
      "gmail",
      "sheets",
      "slides",
      "tasks",
    ]);
  });

  it("lists Gmail settings as a read/write capability of the connection", () => {
    expect(GOOGLE_WORKSPACE_CONNECTION_MANIFEST.capabilities.at(-1)).toMatchObject({
      id: "gmail-settings",
      label: GMAIL_SETTINGS.label,
      access: ["readwrite"],
    });
  });

  it("is the form the UI test renders", () => {
    const expected = `${JSON.stringify(optionsForm(), null, 2)}\n`;
    if (process.env.UPDATE_UI_FIXTURE === "1") {
      fs.writeFileSync(UI_FIXTURE, expected);
    }
    expect(fs.readFileSync(UI_FIXTURE, "utf8"), "regenerate with UPDATE_UI_FIXTURE=1").toBe(expected);
  });
});
