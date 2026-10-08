import { describe, expect, it } from "vitest";
import {
  CHOICE_COMPONENT_NAMES,
  COLLECTION_COMPONENT_NAMES,
  COMPONENTS,
  countRenderedNodes,
  INPUT_COMPONENT_NAMES,
  MARK_MAX_CHARS,
  readMarkCode,
  TONES,
  validateCardStructure,
} from "./a2ui-chat-catalogue.mjs";

/**
 * The canon additions of DECISIONS 67 that lane cards-canon-4b owns: the Mark,
 * and what ChoiceCards gained (the one-tap answer, a button under each of a
 * table's columns, a row's detail). Each prop with a case that is stored
 * (normalised where the canon fixes a small slip) and each wrong use refused
 * at its JSON pointer with a hint that says what to write instead.
 */

type Component = Record<string, unknown> & { id: string; component: string };

const one = (component: string, props: Record<string, unknown>) => ({ components: [{ id: "root", component, ...props }] });

function stored(input: unknown): Component {
  const result = validateCardStructure(input);
  expect(result.ok, JSON.stringify(result, null, 1)).toBe(true);
  if (!result.ok) {
    throw new Error("unreachable");
  }
  return result.card.components[0] as Component;
}

function storedCard(input: unknown) {
  const result = validateCardStructure(input);
  expect(result.ok, JSON.stringify(result, null, 1)).toBe(true);
  if (!result.ok) {
    throw new Error("unreachable");
  }
  return result.card;
}

function refusal(input: unknown) {
  const result = validateCardStructure(input);
  expect(result.ok).toBe(false);
  if (result.ok) {
    throw new Error("unreachable");
  }
  return result.errors[0];
}

describe("Mark: a carrier's, a brand's or a person's mark", () => {
  const mark = (props: Record<string, unknown>) => one("Mark", { code: "LH", ...props });

  it("is a display component with no children, taken by no choice, input or collection list", () => {
    expect(COMPONENTS.Mark.children).toBe("none");
    expect(Object.keys(COMPONENTS.Mark.props).toSorted()).toEqual(["accessibility", "code", "image", "tone", "weight"]);
    expect(COMPONENTS.Mark.props.code).toMatchObject({ kind: "string", required: true, bindable: true, max: MARK_MAX_CHARS });
    expect(COMPONENTS.Mark.props.tone).toMatchObject({ kind: "enum", enum: TONES, bindable: true });
    expect(COMPONENTS.Mark.props.image).toMatchObject({ kind: "string", bindable: true, max: 2048 });
    expect(MARK_MAX_CHARS).toBe(3);
    for (const list of [CHOICE_COMPONENT_NAMES, INPUT_COMPONENT_NAMES, COLLECTION_COMPONENT_NAMES]) {
      expect(list).not.toContain("Mark");
    }
  });

  it("stores the demo's airline mark, initials, a tone and a logo", () => {
    for (const props of [
      { code: "NW", tone: "info" },
      { code: "JdV" },
      { code: "B", tone: "brand", image: "https://logos.example.com/b.png", accessibility: { label: "Bakery Ltd" } },
    ]) {
      const input = mark(props);
      expect(stored(input)).toEqual(input.components[0]);
    }
  });

  it("trims the code, a small slip fixed rather than refused", () => {
    expect(stored(mark({ code: "  BA " })).code).toBe("BA");
  });

  it("binds per item: the code, the tone and the logo, as a flight row binds its carrier", () => {
    const component = stored(mark({ code: { path: "carrier" }, tone: { path: "carrierTone" }, image: { path: "/logos/0" } }));
    expect(component).toMatchObject({ code: { path: "carrier" }, tone: { path: "carrierTone" }, image: { path: "/logos/0" } });
  });

  it("refuses a name where the code goes, with the hint to put it in a Text beside the mark", () => {
    const error = refusal(mark({ code: "Lufthansa" }));
    expect(error).toMatchObject({ path: "/components/0/code", message: "at most 3 characters (got 9)" });
    expect(error.hint).toMatch(/one to 3 characters: a carrier's code \("BA"\) or initials \("JS"\); a name goes in a Text beside it/);
  });

  it("refuses an empty code, or one of spaces only, and a missing one, each with the hint", () => {
    for (const code of ["", "   "]) {
      expect(refusal(mark({ code }))).toMatchObject({ path: "/components/0/code", message: "a Mark carries one to 3 characters", hint: expect.stringMatching(/carrier's code/) });
    }
    expect(refusal(one("Mark", { tone: "info" }))).toMatchObject({ path: "/components/0/code", message: "Mark needs code", hint: expect.stringMatching(/carrier's code/) });
  });

  it("refuses a logo that is not https, or is an SVG, with the hint", () => {
    for (const image of ["http://logos.example.com/b.png", "https://logos.example.com/b.svg", "javascript:alert(1)", "data:image/png;base64,AAAA"]) {
      expect(refusal(mark({ image }))).toMatchObject({ path: "/components/0/image", message: "a logo loads from https: only, and never an SVG", hint: expect.stringMatching(/https address of a logo/) });
    }
  });

  it("refuses a tone outside the canon's with the nearest one, and a code that is not a string", () => {
    expect(refusal(mark({ tone: "blue" }))).toMatchObject({ path: "/components/0/tone" });
    expect(refusal(mark({ tone: "sucess" }))).toMatchObject({ path: "/components/0/tone", hint: "did you mean success?" });
    expect(refusal(mark({ code: 12 }))).toMatchObject({ path: "/components/0/code", message: "expected a string", hint: expect.stringMatching(/carrier's code/) });
    expect(refusal(mark({ code: "LH", label: "Lufthansa" }))).toMatchObject({ path: "/components/0/label", message: "Mark has no property label" });
  });

  it("reads a bound code as the card draws it and a channel reads it: one line, three characters a reader counts", () => {
    expect(readMarkCode("Lufthansa")).toBe("Luf");
    expect(readMarkCode("  LH ")).toBe("LH");
    expect(readMarkCode("J\nd\tV")).toBe("J d");
    expect(readMarkCode("A B C")).toBe("A B");
    expect(readMarkCode("AB C")).toBe("AB");
    expect(readMarkCode("e\u0301e\u0301e\u0301e\u0301")).toBe("e\u0301e\u0301e\u0301");
    expect(readMarkCode("🇲🇹🇩🇪🇬🇧🇫🇷")).toBe("🇲🇹🇩🇪🇬🇧");
    expect(readMarkCode(42)).toBe("42");
    for (const nothing of ["", "   ", null, undefined, {}, ["LH"], true]) {
      expect(readMarkCode(nothing)).toBe("");
    }
  });

  it("counts as one node, drawn once per item in a template", () => {
    const card = storedCard({
      components: [
        { id: "root", component: "List", children: { componentId: "row", path: "/flights" } },
        { id: "row", component: "Row", children: ["mark"] },
        { id: "mark", component: "Mark", code: { path: "carrier" } },
      ],
    });
    expect(countRenderedNodes(card, { flights: [{ carrier: "LH" }, { carrier: "KL" }, { carrier: "BA" }] })).toBe(7);
  });
});
