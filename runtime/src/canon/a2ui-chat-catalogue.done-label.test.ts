import { describe, expect, it } from "vitest";
import { createCardBuilder } from "../ui-cards/build.js";
import {
  COMPONENTS,
  DONE_LABEL_MAX_CHARS,
  LIMITS,
  readDoneLabels,
  validateCardStructure,
  validateDataModel,
} from "./a2ui-chat-catalogue.mjs";

/**
 * What an answered card reads as (`Button.doneLabel`, operator 2026-11-07: an email sent is not "Answered"): the word
 * the pressed button shows in place of "Done" and the card's head in place of "Answered". Each rule with a card that
 * is stored and a wrong use refused at its JSON pointer, the door's final-action rule with them.
 */

type Component = Record<string, unknown>;

const button = (id: string, name: string, more: Component = {}): Component => ({
  id,
  component: "Button",
  label: id,
  action: { event: { name } },
  ...more,
});

function card(buttons: Component[]) {
  return {
    components: [{ id: "root", component: "Row", children: buttons.map((b) => b.id) }, ...buttons],
  };
}

function refusedAt(input: unknown): Array<{ path: string; message: string }> {
  const result = validateCardStructure(input);
  expect(result.ok, "refused").toBe(false);
  return result.ok ? [] : result.errors;
}

const EMAIL = [
  button("revise", "revise", { doneLabel: "Changes asked" }),
  button("send", "send", { doneLabel: "Sent", variant: "primary" }),
];

describe("a button's doneLabel in the canon", () => {
  it("is a literal string on Button, held to a word or two", () => {
    expect(COMPONENTS.Button.props.doneLabel).toMatchObject({ kind: "string", max: DONE_LABEL_MAX_CHARS });
    expect(COMPONENTS.Button.props.doneLabel?.bindable).toBeUndefined();
    expect(DONE_LABEL_MAX_CHARS).toBe(24);
  });

  it("is stored on the button, and read as each action's word", () => {
    const result = validateCardStructure(card(EMAIL));
    expect(result.ok).toBe(true);
    const stored = result.ok ? result.card.components : [];
    expect(stored.find((component) => component.id === "send")).toMatchObject({ doneLabel: "Sent" });
    expect([...readDoneLabels(stored)]).toEqual([
      ["revise", "Changes asked"],
      ["send", "Sent"],
    ]);
    // An action no button names reads as before.
    expect(readDoneLabels(card([button("ok", "ok")]).components).size).toBe(0);
  });

  it("refuses a bound one, which the card's head could not read", () => {
    expect(refusedAt(card([button("send", "send", { doneLabel: { path: "/word" } })]))[0].path).toBe(
      "/components/1/doneLabel",
    );
  });

  it(`refuses one past ${DONE_LABEL_MAX_CHARS} characters`, () => {
    expect(
      validateCardStructure(card([button("send", "send", { doneLabel: "x".repeat(DONE_LABEL_MAX_CHARS) })])).ok,
    ).toBe(true);
    expect(refusedAt(card([button("send", "send", { doneLabel: "x".repeat(DONE_LABEL_MAX_CHARS + 1) })]))[0].path).toBe(
      "/components/1/doneLabel",
    );
  });

  it("refuses one with no word, or on two lines", () => {
    for (const doneLabel of ["", "   ", "Sent\nto Frank", "Sent "]) {
      expect(refusedAt(card([button("send", "send", { doneLabel })])), JSON.stringify(doneLabel)).toEqual([
        expect.objectContaining({ path: "/components/1/doneLabel", message: expect.stringContaining("one line") }),
      ]);
    }
  });

  it("refuses two words for one action, since the head names the action's", () => {
    const input = card([
      button("send", "send", { doneLabel: "Sent" }),
      button("send-too", "send", { doneLabel: "Gone" }),
    ]);
    expect(refusedAt(input)).toEqual([
      expect.objectContaining({ path: "/components/2/doneLabel", message: expect.stringContaining("read it alike") }),
    ]);
    // The same word twice, or one button naming it, is one word for the action.
    expect(
      validateCardStructure(
        card([button("send", "send", { doneLabel: "Sent" }), button("send-too", "send", { doneLabel: "Sent" })]),
      ).ok,
    ).toBe(true);
    expect(
      validateCardStructure(card([button("send", "send", { doneLabel: "Sent" }), button("send-too", "send")])).ok,
    ).toBe(true);
  });
});

describe("a button's doneLabel at the door", () => {
  const builder = createCardBuilder({
    validate: validateCardStructure,
    validateDataModel,
    limits: LIMITS,
    catalogue: "player-one-chat@1",
  });
  const build = (finalActions: string[]) =>
    builder.build(
      { title: "Email to Frank", components: card(EMAIL).components, finalActions },
      { sessionKey: "agent:main:main" },
      { uiId: "ui_abcdefghijklmnopqrst", at: "t0" },
    );

  it("is shown when its action answers the card", () => {
    expect(build(["send", "revise"]).ok).toBe(true);
  });

  it("is refused on a button whose action does not answer the card, where it would never be drawn", () => {
    const result = build(["send"]);
    expect(result.ok).toBe(false);
    expect(result.ok ? [] : result.errors).toEqual([
      expect.objectContaining({
        path: "/components/1/doneLabel",
        message: expect.stringContaining('"revise" does not answer this card'),
      }),
    ]);
  });
});
