/**
 * The Google Workspace options form, as the manifest states it and as the
 * agent shows it: the step's ready card (`ui-cards/form-card.ts`), which
 * the connections tool hands out and the agent passes to `ui_show` as it is.
 * Every adapter step's card is pinned in `setup-forms.cards.test.ts`; this
 * file pins the options step's own questions.
 */
import { describe, expect, it } from "vitest";
import { formCard } from "../ui-cards/form-card.js";
import { GMAIL_MAILBOX, GMAIL_SETTINGS, GOOGLE_WORKSPACE_SERVICES } from "./google-workspace-config.js";
import { GOOGLE_WORKSPACE_CONNECTION_MANIFEST } from "./google-workspace.js";
import { withProviderPack } from "./provider-packs.js";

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
    expect(ids).toEqual([
      "administrator",
      "instanceScope",
      "services",
      "access",
      GMAIL_SETTINGS.option,
      GMAIL_MAILBOX.option,
    ]);
    expect(fields.at(-2)).toEqual({
      type: "confirm",
      id: "gmailSettings",
      label: "Gmail settings: filters and vacation reply",
      description: GMAIL_SETTINGS.description,
      required: false,
      default: false,
      advanced: true,
      showWhen: { field: "services", includes: "gmail" },
      confirmLabel: "Turn on",
      denyLabel: "Leave off",
    });
    expect(fields.at(-1)).toMatchObject({
      type: "confirm",
      id: "gmailMailbox",
      required: false,
      default: false,
      confirmLabel: "Turn on",
      denyLabel: "Leave off",
    });
    expect(GMAIL_SETTINGS.description).toContain("Filters can archive, delete or relabel incoming mail.");
    // Gmail settings is not a service; Workspace admin is, and is optional like the rest.
    expect(fields.find((field) => field.id === "services")?.options?.map((option) => option.value)).toEqual([
      "admin",
      "calendar",
      "docs",
      "drive",
      "gmail",
      "sheets",
      "slides",
      "tasks",
      "youtube",
    ]);
  });

  it("labels Workspace admin as optional and for admin accounts only, and never preselects a service", () => {
    const services = optionsForm().fields.find((field) => field.id === "services");
    expect(services?.options?.find((option) => option.value === "admin")?.label).toBe(
      "Workspace admin (optional, admin accounts only)",
    );
    expect(services?.options?.find((option) => option.value === "youtube")).toEqual({
      value: "youtube",
      label: "YouTube",
      description: "Read-only",
    });
    expect(services?.max).toBe(9);
    expect(services && "default" in services ? services.default : undefined).toBeUndefined();
  });

  it("gives every service in the catalogue a product mark for the Connections page", () => {
    const packed = withProviderPack(GOOGLE_WORKSPACE_CONNECTION_MANIFEST);
    const icons = packed.presentation?.optionIcons ?? {};
    for (const service of GOOGLE_WORKSPACE_SERVICES) {
      expect(icons[service], service).toMatch(/^data:image\/svg\+xml,/u);
    }
  });

  it("leaves the chat's handoff questions to the chat, and keeps admin and Gmail settings behind More options", () => {
    const fields = optionsForm().fields;
    // The agent asks these to guide the person; the runtime ignores them, so the page does not ask.
    expect(fields.filter((field) => field.chatOnly).map((field) => field.id)).toEqual([
      "administrator",
      "instanceScope",
    ]);
    const services = fields.find((field) => field.id === "services");
    expect(services?.options?.filter((option) => option.advanced).map((option) => option.value)).toEqual(["admin"]);
    expect(fields.find((field) => field.id === GMAIL_MAILBOX.option)?.showWhen).toEqual({
      field: "services",
      includes: "gmail",
    });
  });

  it("lists Gmail settings as a read/write capability and YouTube as a read-only capability", () => {
    expect(
      GOOGLE_WORKSPACE_CONNECTION_MANIFEST.capabilities.find((entry) => entry.id === "gmail-settings"),
    ).toMatchObject({
      id: "gmail-settings",
      label: GMAIL_SETTINGS.label,
      access: ["readwrite"],
    });
    expect(GOOGLE_WORKSPACE_CONNECTION_MANIFEST.capabilities.find((entry) => entry.id === "youtube")).toMatchObject({
      id: "youtube",
      label: "YouTube",
      access: ["readonly"],
    });
  });

  it("leaves the conditional Gmail switches out of the chat card and does not auto-submit", () => {
    const card = formCard(optionsForm());
    const root = card.components[0];
    const fields = card.components.filter((component) => component.id.startsWith("field-"));
    expect(fields.map((component) => component.component)).toEqual([
      "ChoicePicker",
      "ChoicePicker",
      "ChoicePicker",
      "ChoicePicker",
    ]);
    expect(fields.map((component) => (component.value as { path?: string } | undefined)?.path)).toEqual([
      "/answers/administrator",
      "/answers/instanceScope",
      "/answers/services",
      "/answers/access",
    ]);
    expect(root).toMatchObject({
      id: "root",
      component: "FormFlow",
      children: ["field-0", "field-1", "field-2", "field-3"],
    });
    expect(root).not.toHaveProperty("autoSubmit");
    expect(card.data.answers).not.toHaveProperty("gmailSettings");
    expect(card.data.answers).not.toHaveProperty("gmailMailbox");
    expect(Object.keys(card.data.answers)).toEqual(["administrator", "instanceScope", "services", "access"]);

    // Confirm fields with no explicit default keep null (so required confirms still hold submit,
    // and lone confirms still auto-submit).
    const undated = formCard({
      title: "Sure?",
      fields: [{ type: "confirm", id: "ok", label: "Proceed?", required: true }],
    });
    expect(undated.data.answers.ok).toBeNull();
    expect(undated.components[0]).toMatchObject({ component: "FormFlow", autoSubmit: true });

    const defaulted = formCard({
      title: "Optional",
      fields: [{ type: "confirm", id: "opt", label: "Enable?", default: false }],
    });
    expect(defaulted.data.answers.opt).toBe(false);
    expect(defaulted.components[0]).not.toHaveProperty("autoSubmit");
  });

  it("uses personal-Gmail-friendly labels on the manifest, options form, inbox option and upload card", () => {
    expect(GOOGLE_WORKSPACE_CONNECTION_MANIFEST.label).toBe("Google Workspace");
    expect(GOOGLE_WORKSPACE_CONNECTION_MANIFEST.description).toBe(
      "Connect one Google account, Gmail or Workspace, for the Google apps you choose.",
    );

    const options = optionsForm();
    expect(options.title).toBe("Connect your Google account");
    expect(options.fields.find((field) => field.id === "administrator")).toMatchObject({
      label: "Who does the Google page",
      description: "For your own Gmail or Google account, that's you.",
      options: [
        { value: "self", label: "I can do this" },
        { value: "another", label: "Someone else, such as your admin" },
        { value: "unsure", label: "I am not sure" },
      ],
    });
    expect(options.fields.find((field) => field.id === "instanceScope")).toMatchObject({
      label: "Arc installs",
      description: "Just this Arc, or several?",
      options: [
        { value: "current", label: "Just this one" },
        { value: "multiple", label: "Several" },
      ],
    });

    expect(GMAIL_MAILBOX.label).toBe("Let agents read this inbox");
    expect(GMAIL_MAILBOX.description).toBe(
      "Agents read the mail that arrives here, signed in with Google, with no app password. Google allows this only with full access to the mailbox, deleting included. Sending works without it. Off unless you turn it on; needs Gmail with read and write access.",
    );
    expect(GMAIL_MAILBOX.afterConnect.description).toBe(
      "Google lets Arc read the mailbox now. The inbox itself is not set up yet: the assistant does that next, with no app password.",
    );
    expect(GMAIL_MAILBOX.afterConnect.assistantPrompt).toBe(
      "Set up the email inbox for {account} with the Google connection I just connected, signing in with that connection and no app password. Let only mail from my own address reach an agent, and send nothing.",
    );

    const uploadForm = GOOGLE_WORKSPACE_CONNECTION_MANIFEST.setup.steps.find(
      (entry) => entry.stage === "credentials",
    )?.form;
    expect(uploadForm?.title).toBe("Add the file from Google");
    expect(uploadForm?.description).toBe(
      "After the steps below, add the file you downloaded from Google. It goes straight to Arc's encrypted vault, and the assistant never sees it.",
    );
    expect(uploadForm?.fields.find((field) => field.id === "credentialRef")).toMatchObject({
      label: "The file from Google",
      description: "Choose the file, or paste all of it.",
    });
  });
});
