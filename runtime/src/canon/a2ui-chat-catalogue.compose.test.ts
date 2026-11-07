import { describe, expect, it } from "vitest";
import { COMPONENTS, readCollapsedFields, validateCardStructure } from "./a2ui-chat-catalogue.mjs";

/**
 * A card drawn as a mail client's compose window (the email draft): a head with no title (`Column.hideTitle`), a
 * label inside its field (`TextField.labelStyle`) and a field behind a link under the one before it
 * (`TextField.collapsed`). Each rule with a card that is stored and a wrong use refused at its JSON pointer.
 */

type Component = Record<string, unknown>;

const field = (id: string, more: Component = {}): Component => ({
  id,
  component: "TextField",
  label: id === "to" ? "To" : id === "cc" ? "Cc" : id === "bcc" ? "Bcc" : id,
  variant: "shortText",
  value: { path: `/${id}` },
  ...more,
});

/** An email's fields in its root column, with the send button under them; `parts` replace the default fields by id. */
function card(parts: Component[] = [], root: Component = {}, extra: Component[] = []) {
  const fields = new Map<string, Component>(
    [
      field("to", { labelStyle: "inline" }),
      field("cc", { labelStyle: "inline", collapsed: true }),
      field("bcc", { labelStyle: "inline", collapsed: true }),
      field("body", { label: "Message", variant: "longText", labelStyle: "hidden" }),
    ].map((component) => [component.id as string, component]),
  );
  for (const part of parts) {
    fields.set(part.id as string, part);
  }
  return {
    components: [
      { id: "root", component: "Column", children: [...fields.keys(), "send"], hideTitle: true, ...root },
      ...fields.values(),
      ...extra,
      { id: "send", component: "Button", label: "Send", action: { event: { name: "send" } } },
    ],
    data: { to: "frank@example.com", cc: "", bcc: "", body: "Hi Frank" },
  };
}

function refusedAt(input: unknown): Array<{ path: string; message: string }> {
  const result = validateCardStructure(input);
  expect(result.ok, "refused").toBe(false);
  return result.ok ? [] : result.errors;
}

const at = (input: { components: Component[] }, id: string, prop: string) =>
  `/components/${input.components.findIndex((component) => component.id === id)}/${prop}`;

describe("a compose window in the canon", () => {
  it("is three plain props: the root's hideTitle, a TextField's labelStyle and collapsed", () => {
    expect(COMPONENTS.Column.props.hideTitle?.kind).toBe("boolean");
    expect(COMPONENTS.TextField.props.labelStyle?.enum).toEqual(["above", "inline", "hidden"]);
    expect(COMPONENTS.TextField.props.collapsed?.kind).toBe("boolean");
    // Literal only: a binding could not be held to the rules below.
    expect(COMPONENTS.Column.props.hideTitle?.bindable).toBeUndefined();
    expect(COMPONENTS.TextField.props.labelStyle?.bindable).toBeUndefined();
    expect(COMPONENTS.TextField.props.collapsed?.bindable).toBeUndefined();
  });

  it("stores an email's fields: To with its label inside, Cc and Bcc behind links under it, the body's label hidden", () => {
    const result = validateCardStructure(card());
    expect(result.ok ? result.card.components.find((component) => component.id === "cc") : result.errors).toMatchObject(
      {
        collapsed: true,
        labelStyle: "inline",
      },
    );
  });

  describe("hideTitle", () => {
    it("is the root's: a Column inside the card is refused", () => {
      const input = card([], {}, [{ id: "inner", component: "Column", children: [], hideTitle: true }]);
      (input.components[0].children as string[]).splice(0, 0, "inner");
      expect(refusedAt(input)).toEqual([
        expect.objectContaining({
          path: at(input, "inner", "hideTitle"),
          message: expect.stringContaining("only the root Column"),
        }),
      ]);
    });

    it("is a literal boolean", () => {
      const input = card([], { hideTitle: { path: "/hide" } });
      expect(refusedAt(input)[0].path).toBe("/components/0/hideTitle");
    });
  });

  describe("labelStyle", () => {
    it("takes each of its styles on a field of one line, and hidden on one of several", () => {
      for (const labelStyle of ["above", "inline", "hidden"]) {
        expect(validateCardStructure(card([field("to", { labelStyle })])).ok, labelStyle).toBe(true);
        expect(validateCardStructure(card([field("to", { labelStyle, variant: "number" })])).ok, labelStyle).toBe(true);
      }
      expect(validateCardStructure(card([field("to", { labelStyle: "inline", variant: undefined })])).ok).toBe(true);
      expect(validateCardStructure(card([field("body", { variant: "longText", labelStyle: "above" })])).ok).toBe(true);
    });

    it("refuses an inline label on a field of several lines", () => {
      const input = card([field("body", { variant: "longText", labelStyle: "inline" })]);
      expect(refusedAt(input)).toEqual([
        expect.objectContaining({
          path: at(input, "body", "labelStyle"),
          message: expect.stringContaining("one line"),
        }),
      ]);
    });

    it("refuses a style it does not have", () => {
      expect(refusedAt(card([field("to", { labelStyle: "floating" })]))[0].path).toBe("/components/1/labelStyle");
    });
  });

  describe("collapsed", () => {
    it("reads each collapsed field's link inside the field before it, in order, with its label", () => {
      expect([...readCollapsedFields(card().components)]).toEqual([
        [
          "to",
          [
            { id: "cc", label: "Cc" },
            { id: "bcc", label: "Bcc" },
          ],
        ],
      ]);
    });

    it("refuses a required field behind a link", () => {
      const input = card([field("cc", { collapsed: true, required: true })]);
      expect(refusedAt(input)).toEqual([
        expect.objectContaining({ path: at(input, "cc", "required"), message: expect.stringContaining("optional") }),
      ]);
    });

    it("refuses a bound label, which its link could not say", () => {
      const input = card([field("cc", { collapsed: true, label: { path: "/ccLabel" } })]);
      expect(refusedAt(input)).toEqual([
        expect.objectContaining({ path: at(input, "cc", "label"), message: expect.stringContaining("link's words") }),
      ]);
    });

    it("refuses a hidden label, which the opened field would not show", () => {
      const input = card([field("cc", { collapsed: true, labelStyle: "hidden" })]);
      expect(refusedAt(input)).toEqual([
        expect.objectContaining({
          path: at(input, "cc", "labelStyle"),
          message: expect.stringContaining("shows its label"),
        }),
      ]);
    });

    it("refuses one with no TextField before it in its Column", () => {
      const first = {
        ...card(),
        components: card().components.map((component) =>
          component.id === "root" ? { ...component, children: ["cc", "to", "bcc", "body", "send"] } : component,
        ),
      };
      expect(refusedAt(first)).toEqual([
        expect.objectContaining({
          path: at(first, "cc", "collapsed"),
          message: expect.stringContaining("inside the one-line TextField before it"),
        }),
      ]);
      const afterText = card([], { children: ["to", "note", "cc", "bcc", "body", "send"] }, [
        { id: "note", component: "Text", text: "Copies" },
      ]);
      expect(refusedAt(afterText).map((error) => error.path)).toEqual([
        at(afterText, "cc", "collapsed"),
        at(afterText, "bcc", "collapsed"),
      ]);
    });

    it("refuses one after a TextField of several lines, which has no end of its line to hold the link", () => {
      const input = card([field("to", { labelStyle: "above", variant: "longText" })]);
      expect(refusedAt(input).map((error) => error.path)).toEqual([
        at(input, "cc", "collapsed"),
        at(input, "bcc", "collapsed"),
      ]);
      expect(readCollapsedFields(input.components).size).toBe(0);
      for (const variant of [undefined, "shortText", "number"]) {
        expect(validateCardStructure(card([field("to", { labelStyle: "inline", variant })])).ok, String(variant)).toBe(
          true,
        );
      }
    });

    it("refuses one outside a Column", () => {
      const input = card([], { children: ["fields", "body", "send"] }, [
        { id: "fields", component: "Row", children: ["to", "cc", "bcc"] },
      ]);
      expect(refusedAt(input).map((error) => error.path)).toEqual([
        at(input, "cc", "collapsed"),
        at(input, "bcc", "collapsed"),
      ]);
    });

    it("refuses one drawn per item, which one link could not open", () => {
      const input = card([], { children: ["people", "send"] }, [
        { id: "people", component: "List", children: { componentId: "person", path: "/people" } },
        { id: "person", component: "Column", children: ["name", "phone"] },
        field("name", { label: "Name", value: { path: "name" } }),
        field("phone", { label: "Phone", collapsed: true, value: { path: "phone" } }),
      ]);
      input.components = input.components.filter(
        (component) => !["to", "cc", "bcc", "body"].includes(component.id as string),
      );
      input.data = { people: [{ name: "Frank", phone: "" }] } as never;
      expect(refusedAt(input)).toEqual([
        expect.objectContaining({
          path: at(input, "phone", "collapsed"),
          message: expect.stringContaining("never repeated"),
        }),
      ]);
    });

    it("is a literal boolean", () => {
      expect(refusedAt(card([field("cc", { collapsed: { path: "/open" } })]))[0].path).toBe("/components/2/collapsed");
    });
  });
});
