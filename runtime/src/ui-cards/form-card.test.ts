import { describe, expect, it } from "vitest";
import { formAutoSubmits, formCard, type FormCardField } from "./form-card.js";

describe("formCard showWhen handling", () => {
  it("omits conditional showWhen fields from components, FormFlow children and seeded answers", () => {
    const fields: FormCardField[] = [
      {
        type: "multi-choice",
        id: "services",
        label: "Services",
        options: [
          { value: "gmail", label: "Gmail" },
          { value: "calendar", label: "Calendar" },
        ],
      },
      {
        type: "confirm",
        id: "gmailSettings",
        label: "Gmail settings",
        default: false,
        showWhen: { field: "services", includes: "gmail" },
      },
      {
        type: "choice",
        id: "access",
        label: "Access",
        default: "readwrite",
        options: [
          { value: "readwrite", label: "Read and write" },
          { value: "readonly", label: "Read only" },
        ],
      },
      {
        type: "confirm",
        id: "gmailMailbox",
        label: "Let agents read this inbox",
        default: false,
        showWhen: { field: "services", includes: "gmail" },
      },
    ];

    const card = formCard({ title: "Connect", fields });
    const [root, ...fieldComponents] = card.components;

    expect(root).toMatchObject({
      id: "root",
      component: "FormFlow",
      children: ["field-0", "field-1"],
    });
    expect(root).not.toHaveProperty("autoSubmit");
    expect(fieldComponents.map((component) => component.id)).toEqual(["field-0", "field-1"]);
    expect(fieldComponents.map((component) => (component.value as { path?: string } | undefined)?.path)).toEqual([
      "/answers/services",
      "/answers/access",
    ]);
    expect(card.data.answers).toEqual({
      services: [],
      access: "readwrite",
    });
  });

  it("evaluates formAutoSubmits on the fields left after omitting showWhen fields", () => {
    const loneConfirmPlusConditional: FormCardField[] = [
      { type: "confirm", id: "proceed", label: "Proceed?" },
      {
        type: "confirm",
        id: "extra",
        label: "Extra",
        default: false,
        showWhen: { field: "proceed", includes: "yes" },
      },
    ];
    expect(formAutoSubmits(loneConfirmPlusConditional)).toBe(true);
    expect(formCard({ title: "Confirm", fields: loneConfirmPlusConditional }).components[0]).toMatchObject({
      component: "FormFlow",
      autoSubmit: true,
    });

    const multipleUnconditionalPlusConditional: FormCardField[] = [
      {
        type: "choice",
        id: "who",
        label: "Who",
        options: [{ value: "self", label: "Self" }],
      },
      {
        type: "choice",
        id: "scope",
        label: "Scope",
        default: "current",
        options: [{ value: "current", label: "Current" }],
      },
      {
        type: "confirm",
        id: "extra",
        label: "Extra",
        default: false,
        showWhen: { field: "who", includes: "self" },
      },
    ];
    expect(formAutoSubmits(multipleUnconditionalPlusConditional)).toBe(false);
    expect(
      formCard({ title: "Options", fields: multipleUnconditionalPlusConditional }).components[0],
    ).not.toHaveProperty("autoSubmit");
  });
});
