/**
 * The Google Workspace options form, as the manifest states it and as the
 * agent shows it: a `form` card (`ui_show` with the `form` template, the
 * step's form as `data`). Every adapter step's expansion is pinned in
 * `setup-forms.cards.test.ts`; this file pins the options step's own
 * questions.
 */
import { describe, expect, it } from "vitest";
import { LIMITS } from "../canon/a2ui-chat-catalogue.mjs";
import { expandTemplate } from "../ui-cards/templates/index.js";
import { GMAIL_SETTINGS } from "./google-workspace-config.js";
import { GOOGLE_WORKSPACE_CONNECTION_MANIFEST } from "./google-workspace.js";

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

  it("draws Gmail settings on the card as its own confirm, with its labels, after the access level", () => {
    const expanded = expandTemplate("form", { ...optionsForm() } as Record<string, unknown>, { limits: LIMITS });
    expect(expanded.ok).toBe(true);
    if (!expanded.ok) {
      return;
    }
    const fields = expanded.spec.components.filter((component) => component.id.startsWith("field-"));
    expect(fields.map((component) => component.component)).toEqual([
      "ChoicePicker",
      "ChoicePicker",
      "ChoicePicker",
      "ChoicePicker",
      "ConfirmField",
    ]);
    expect(fields.at(-1)).toMatchObject({ confirmLabel: "Turn on", denyLabel: "Leave off" });
    expect(fields.at(-1)?.value).toEqual({ path: "/answers/gmailSettings" });
  });
});
