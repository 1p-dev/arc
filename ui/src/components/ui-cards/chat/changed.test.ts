/**
 * Whether a press changed the card it answered (chat/changed.ts), the chat's eager copy of the canon's
 * `readEditableFieldPaths` and `sameFieldValue`, held to the canon's own over the same inputs; and the answer row it
 * names: the words the person pressed, "Review changes" on a button with a `changedLabel` once the press changed a
 * field, its own label otherwise, and nothing new without the record (operator, 2026-11-07).
 */
import { describe, expect, it } from "vitest";
import { readEditableFieldPaths, sameFieldValue } from "../host/canon";
import type { CardRecord } from "../host/cardRecord";
import { describeUiResponse } from "./answerSummary";
import { editablePaths, pressChangedCard, sameValue } from "./changed";
import { parseUiResponseEntry } from "./uiResponseEntry";

const field = (component: string, value: unknown, more: Record<string, unknown> = {}) => ({ id: `f-${component}`, component, label: component, value, ...more });

const SPECS = [
  { components: [field("TextField", { path: "/to" }), field("TextField", { path: "/body" }), field("Text", { path: "/heading" })] },
  { components: [field("CheckBox", { path: "/ok" }), field("ChoicePicker", { path: "/files/kept" }), field("Slider", { path: "/n" }), field("DateTimeInput", { path: "/when" })] },
  { components: [field("ChoiceCards", { path: "/pick" }), field("Segmented", { path: "/view" }), field("SortableList", { path: "/order" }), field("KeyValueField", { path: "/vars" }), field("ConfirmField", { path: "/yes" })] },
  { components: [field("VaultField", { path: "/__vault/key" }), field("TextField", { path: "/__VAULT/key" }), field("TextField", { path: "name" }), field("TextField", "literal")] },
  { components: [field("TextField", { path: "/to" }), field("TextField", { path: "/to" }), field("TextField", { path: "/to", extra: 1 }), field("Badge", { path: "/tone" }), field("Rating", { path: "/stars" })] },
  { components: [null, "x", 3, { component: 7, value: { path: "/a" } }] },
  { components: [] },
  {},
  null,
];

const VALUES: unknown[] = [undefined, null, "", "a", "b", 0, 1, false, true, [], ["a"], ["a", "b"], ["b", "a"], {}, { a: "1" }, { a: "1", b: "2" }, { b: "2", a: "1" }, { 0: "a" }, [""]];

describe("the chat's reading of a card's editable fields", () => {
  it("agrees with the canon's readEditableFieldPaths on every card", () => {
    for (const spec of SPECS) {
      expect(editablePaths(spec as never), JSON.stringify(spec)).toEqual(readEditableFieldPaths(spec?.components));
    }
  });

  it("agrees with the canon's sameFieldValue on every pair of values", () => {
    for (const a of VALUES) {
      for (const b of VALUES) {
        expect(sameValue(a, b), JSON.stringify([a, b])).toBe(sameFieldValue(a, b));
      }
    }
  });

  it("calls a press changed when a field it carries differs from what the card drew, and not for a field it leaves out", () => {
    const spec = SPECS[0];
    const data = { to: "frank@example.com", body: "Hi Frank", heading: "Draft" };
    expect(pressChangedCard(spec, data, { to: "frank@example.com", body: "Hi Frank" })).toBe(false);
    expect(pressChangedCard(spec, data, { to: "frank@example.com", body: "Hi Frank, see attached" })).toBe(true);
    expect(pressChangedCard(spec, data, { to: "frank@example.com" })).toBe(false);
    expect(pressChangedCard(spec, data, { heading: "Not a field" })).toBe(false);
    expect(pressChangedCard(spec, { ...data, body: "" }, { body: null })).toBe(false);
  });
});

describe("the answer row's words for a press that changed the card", () => {
  const record = (over: Partial<CardRecord> = {}) =>
    ({
      title: "Email to Frank",
      finalActions: ["send", "revise"],
      round: 1,
      revision: 1,
      data: { to: "frank@example.com", body: "Hi Frank" },
      spec: {
        components: [
          { id: "root", component: "Column", children: ["to", "body", "revise", "send"] },
          { id: "to", component: "TextField", label: "To", value: { path: "/to" } },
          { id: "body", component: "TextField", label: "Message", value: { path: "/body" } },
          { id: "revise", component: "Button", child: "revise-text", changedLabel: "Review changes", doneLabel: "Changes asked", action: { event: { name: "revise" } } },
          { id: "revise-text", component: "Text", text: "Ask for changes" },
          { id: "send", component: "Button", child: "send-text", action: { event: { name: "send" } } },
          { id: "send-text", component: "Text", text: "Send" },
        ],
      },
      ...over,
    }) as unknown as CardRecord;
  const press = (values: Record<string, unknown>, revision = 1) =>
    parseUiResponseEntry("Email to Frank: revise", { uiResponse: { uiId: "ui_abcdefghijklmnopqrst", action: "revise", round: 1, revision, values } })!;

  it("leads with the changedLabel when the press's fields differ from what the card drew", () => {
    const summary = describeUiResponse(press({ to: "frank@example.com", body: "Hi Frank, numbers attached" }), record());
    expect(summary.lead).toBe("Review changes");
    expect(summary.text.split("\n")[1]).toBe("Review changes");
  });

  it("leads with the changedLabel on an answered card, whose data is the press's values, when the runtime's stamp says the press changed it", () => {
    // Live on mai: once the answer lands its values are the card's data, so the record alone saw no change.
    const edited = { to: "frank@example.com", body: "Hi Frank, numbers attached" };
    const answered = record({ state: "answered", data: edited });
    const stamped = parseUiResponseEntry("Email to Frank: revise", {
      uiResponse: { uiId: "ui_abcdefghijklmnopqrst", action: "revise", round: 1, revision: 1, values: edited, changed: true },
    })!;
    expect(stamped.changed).toBe(true);
    expect(describeUiResponse(stamped, answered).lead).toBe("Review changes");
    expect(describeUiResponse(press(edited), answered).lead).toBe("Ask for changes");
  });

  it("leads with the button's own words when nothing changed, for the card's earlier revision, or a button with no changedLabel", () => {
    expect(describeUiResponse(press({ to: "frank@example.com", body: "Hi Frank" }), record()).lead).toBe("Ask for changes");
    expect(describeUiResponse(press({ to: "frank@example.com", body: "Changed" }, 1), record({ revision: 2 })).lead).toBe("Ask for changes");
    const send = parseUiResponseEntry("Email to Frank: send", { uiResponse: { uiId: "ui_abcdefghijklmnopqrst", action: "send", round: 1, revision: 1, values: { to: "x@example.com", body: "Changed" } } })!;
    expect(describeUiResponse(send, record()).lead).toBe("Send");
  });

  it("names nothing new without the record", () => {
    expect(describeUiResponse(press({ to: "frank@example.com", body: "Changed" }), null).lead).toBeUndefined();
  });
});
