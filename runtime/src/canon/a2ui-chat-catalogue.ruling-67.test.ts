import { describe, expect, it } from "vitest";
import {
  CHOICE_COMPONENT_NAMES,
  COLLECTION_COMPONENT_NAMES,
  COMPONENTS,
  countRenderedNodes,
  INPUT_COMPONENT_NAMES,
  isAllowedLinkHref,
  LINK_PROTOCOLS,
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

const one = (component: string, props: Record<string, unknown>) => ({
  components: [{ id: "root", component, ...props }],
});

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
    expect(COMPONENTS.Mark.props.code).toMatchObject({
      kind: "string",
      required: true,
      bindable: true,
      max: MARK_MAX_CHARS,
    });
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
    const component = stored(
      mark({ code: { path: "carrier" }, tone: { path: "carrierTone" }, image: { path: "/logos/0" } }),
    );
    expect(component).toMatchObject({
      code: { path: "carrier" },
      tone: { path: "carrierTone" },
      image: { path: "/logos/0" },
    });
  });

  it("refuses a name where the code goes, with the hint to put it in a Text beside the mark", () => {
    const error = refusal(mark({ code: "Lufthansa" }));
    expect(error).toMatchObject({ path: "/components/0/code", message: "at most 3 characters (got 9)" });
    expect(error.hint).toMatch(
      /one to 3 characters: a carrier's code \("BA"\) or initials \("JS"\); a name goes in a Text beside it/,
    );
  });

  it("refuses an empty code, or one of spaces only, and a missing one, each with the hint", () => {
    for (const code of ["", "   "]) {
      expect(refusal(mark({ code }))).toMatchObject({
        path: "/components/0/code",
        message: "a Mark carries one to 3 characters",
        hint: expect.stringMatching(/carrier's code/),
      });
    }
    expect(refusal(one("Mark", { tone: "info" }))).toMatchObject({
      path: "/components/0/code",
      message: "Mark needs code",
      hint: expect.stringMatching(/carrier's code/),
    });
  });

  it("refuses a logo that is not https, or is an SVG, with the hint", () => {
    for (const image of [
      "http://logos.example.com/b.png",
      "https://logos.example.com/b.svg",
      "javascript:alert(1)",
      "data:image/png;base64,AAAA",
    ]) {
      expect(refusal(mark({ image }))).toMatchObject({
        path: "/components/0/image",
        message: "a logo loads from https: only, and never an SVG",
        hint: expect.stringMatching(/https address of a logo/),
      });
    }
  });

  it("refuses a tone outside the canon's with the nearest one, and a code that is not a string", () => {
    expect(refusal(mark({ tone: "blue" }))).toMatchObject({ path: "/components/0/tone" });
    expect(refusal(mark({ tone: "sucess" }))).toMatchObject({
      path: "/components/0/tone",
      hint: "did you mean success?",
    });
    expect(refusal(mark({ code: 12 }))).toMatchObject({
      path: "/components/0/code",
      message: "expected a string",
      hint: expect.stringMatching(/carrier's code/),
    });
    expect(refusal(mark({ code: "LH", label: "Lufthansa" }))).toMatchObject({
      path: "/components/0/label",
      message: "Mark has no property label",
    });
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

describe("ChoiceCards.autoSubmit: a one-tap question (ruling 28 amended)", () => {
  const PLANS = [
    { value: "starter", title: "Starter", price: "£5 a month" },
    { value: "pro", title: "Pro", price: "£15 a month", badge: "Recommended", tone: "info" },
  ];
  const choose = { event: { name: "choose" } };
  // A prop given as undefined is left out, as JSON leaves it out.
  const question = (props: Record<string, unknown>, more: Record<string, unknown>[] = []) =>
    JSON.parse(
      JSON.stringify({
        components: [
          { id: "root", component: "Column", children: ["plans", ...more.map((component) => component.id)] },
          {
            id: "plans",
            component: "ChoiceCards",
            options: PLANS,
            value: { path: "/selection" },
            action: choose,
            autoSubmit: true,
            ...props,
          },
          ...more,
        ],
      }),
    ) as { components: Component[] };
  const plansOf = (input: unknown) => storedCard(input).components.find((component) => component.id === "plans");

  it("is a literal boolean on ChoiceCards", () => {
    expect(COMPONENTS.ChoiceCards.props.autoSubmit).toEqual({ kind: "boolean" });
    expect(refusal(question({ autoSubmit: "yes" }))).toMatchObject({
      path: "/components/1/autoSubmit",
      message: "expected true or false",
    });
    expect(refusal(question({ autoSubmit: { path: "/tap" } }))).toMatchObject({
      path: "/components/1/autoSubmit",
      message: "autoSubmit takes a literal boolean, not a binding",
    });
  });

  it("stores the demo's question: one pick, its action, no other input; buttons and display components beside it are fine", () => {
    expect(plansOf(question({}))).toMatchObject({ autoSubmit: true, action: choose });
    expect(plansOf(question({ variant: "mutuallyExclusive" }))).toMatchObject({ autoSubmit: true });
    const beside = [
      { id: "note", component: "Text", text: "Monthly, cancel any time." },
      { id: "stars", component: "Rating", value: { path: "/rating" } },
      { id: "skip", component: "Button", label: "Not now", action: { event: { name: "skip" } } },
      { id: "deck", component: "CardStack", children: [] },
    ];
    expect(plansOf(question({}, beside))).toMatchObject({ autoSubmit: true });
    // Left false or out, a footer answers as before.
    expect(
      plansOf(
        question({ autoSubmit: false }, [
          { id: "name", component: "TextField", label: "Name", value: { path: "/name" } },
        ]),
      ),
    ).toMatchObject({ autoSubmit: false });
  });

  it("stores a one-tap choice whose action a fill dropped: with nothing to answer it is a plain input (DECISIONS 68)", () => {
    expect(plansOf(question({ action: undefined }))).toMatchObject({ autoSubmit: true });
    expect(plansOf(question({ action: undefined }))?.action).toBeUndefined();
  });

  it("refuses a one-tap multi-pick: it keeps its footer", () => {
    expect(refusal(question({ variant: "multipleSelection", min: 1 }))).toEqual({
      path: "/components/1/autoSubmit",
      message: "a multi-pick keeps its footer: the person picks several, then presses the action",
      hint: "leave autoSubmit out; chooseLabel names the footer's button",
    });
  });

  it("refuses a one-tap choice on a card with another input, naming it: a field, a segmented control, a second choice, a deck that picks", () => {
    for (const other of [
      { id: "name", component: "TextField", label: "Name", value: { path: "/name" } },
      {
        id: "billing",
        component: "Segmented",
        value: { path: "/billing" },
        options: [
          { label: "Monthly", value: "m" },
          { label: "Yearly", value: "y" },
        ],
      },
      { id: "extras", component: "ChoiceCards", options: PLANS, value: { path: "/extras" } },
      { id: "cars", component: "CardStack", children: [], choose: true },
      { id: "agree", component: "CheckBox", label: "I agree", value: false },
    ]) {
      expect(refusal(question({}, [other])), other.component).toEqual({
        path: "/components/1/autoSubmit",
        message: `a card with another input keeps the footer: a tap would answer before "${other.id}" is set`,
        hint: "leave autoSubmit out, or ask for the other input in a card of its own",
      });
    }
  });

  it("refuses a one-tap choice inside a form, where the form owns the submit", () => {
    const input = {
      components: [
        { id: "root", component: "FormFlow", children: ["plans"], action: { event: { name: "submit" } } },
        {
          id: "plans",
          component: "ChoiceCards",
          options: PLANS,
          value: { path: "/selection" },
          action: choose,
          autoSubmit: true,
        },
      ],
    };
    expect(refusal(input)).toEqual({
      path: "/components/1/autoSubmit",
      message: "inside a FormFlow the form owns the submit",
      hint: "leave autoSubmit out here and set the FormFlow's own autoSubmit",
    });
  });
});

describe('ChoiceCards layout "columns": a button under each column of a table', () => {
  const CARS = [
    { value: "kestrel", title: "Kestrel EV" },
    { value: "arden", title: "Arden Hybrid" },
    { value: "vela", title: "Vela Sport" },
  ];
  const choose = { event: { name: "choose" } };
  const table = (props: Record<string, unknown>, more: Record<string, unknown>[] = []) =>
    JSON.parse(
      JSON.stringify({
        components: [
          { id: "root", component: "List", children: ["head", "pick", ...more.map((component) => component.id)] },
          { id: "head", component: "Row", children: [] },
          {
            id: "pick",
            component: "ChoiceCards",
            options: CARS,
            value: { path: "/selection" },
            layout: "columns",
            columns: 4,
            action: choose,
            chooseLabel: "Choose",
            ...props,
          },
          ...more,
        ],
      }),
    ) as { components: Component[] };
  const pickOf = (input: unknown) => storedCard(input).components.find((component) => component.id === "pick");

  it("is an enum of one value, its nearest offered for a slip", () => {
    expect(COMPONENTS.ChoiceCards.props.layout).toEqual({ kind: "enum", enum: ["columns"] });
    expect(refusal(table({ layout: "column" }))).toMatchObject({
      path: "/components/2/layout",
      hint: "did you mean columns?",
    });
    expect(refusal(table({ layout: { path: "/layout" } }))).toMatchObject({ path: "/components/2/layout" });
  });

  it("stores the demo's compare: three options under a four-column table, or under as many columns as options", () => {
    expect(pickOf(table({}))).toMatchObject({ layout: "columns", columns: 4, chooseLabel: "Choose" });
    expect(pickOf(table({ columns: 3 }))).toMatchObject({ layout: "columns", columns: 3 });
    expect(pickOf(table({ columns: undefined }))).toMatchObject({ layout: "columns" });
    // Bound options are counted where they are drawn.
    expect(pickOf(table({ options: { path: "/cars" } }))).toMatchObject({ options: { path: "/cars" } });
  });

  it("refuses fewer columns than options, with the count that fits a table with a label column", () => {
    expect(refusal(table({ columns: 2 }))).toEqual({
      path: "/components/2/columns",
      message: "columns counts the table's columns, its label column among them: at least the 3 options",
      hint: '"columns": 4 for a table with a label column',
    });
  });

  it("refuses a row template: the table above draws each option", () => {
    expect(
      refusal(
        table({ children: { componentId: "row", path: "/cars" } }, [
          { id: "row", component: "Text", text: { path: "title" } },
        ]),
      ),
    ).toEqual({
      path: "/components/2/children",
      message: 'layout "columns" draws a button under each column, not rows',
      hint: "leave children out; the table above draws each option",
    });
  });

  it("stores buttons under columns whose action a fill dropped: a compare to read draws none (DECISIONS 68)", () => {
    expect(pickOf(table({ action: undefined }))).toMatchObject({ layout: "columns", columns: 4 });
  });

  it("refuses what cannot answer on a press: a multi-pick, a form's choice, another input on the card", () => {
    expect(refusal(table({ variant: "multipleSelection" }))).toEqual({
      path: "/components/2/layout",
      message: "a button under each column answers one pick; a multi-pick keeps its footer",
      hint: "leave layout out for several picks; chooseLabel names the footer's button",
    });
    expect(
      refusal(table({}, [{ id: "note", component: "TextField", label: "Anything else?", value: { path: "/note" } }])),
    ).toEqual({
      path: "/components/2/layout",
      message: 'a card with another input keeps the footer: a press would answer before "note" is set',
      hint: "leave layout out, or ask for the other input in a card of its own",
    });
    const form = {
      components: [
        { id: "root", component: "FormFlow", children: ["pick"], action: { event: { name: "submit" } } },
        { id: "pick", component: "ChoiceCards", options: CARS, layout: "columns", action: choose },
      ],
    };
    expect(refusal(form)).toEqual({
      path: "/components/1/layout",
      message: "inside a FormFlow the form owns the submit",
      hint: "leave layout out here and set the FormFlow's own autoSubmit",
    });
  });
});

describe("Link: a call (tel:), the places' Call", () => {
  const link = (href: string) => one("Link", { href, label: "Call", icon: "phone" });

  it("adds tel: to the link protocols, after https: and mailto:", () => {
    expect(LINK_PROTOCOLS).toEqual(["https:", "mailto:", "tel:"]);
  });

  it("stores a call to a phone number, written the ways numbers are", () => {
    for (const href of [
      "tel:+442079460000",
      "tel:+44 20 7946 0000",
      "tel:020-7946-0000",
      "tel:(020) 7946.0000",
      "TEL:+1 555 0100",
    ]) {
      expect(stored(link(href)).href, href).toBe(href);
      expect(isAllowedLinkHref(href), href).toBe(true);
    }
  });

  it("refuses a call to anything but a number, a bare scheme, and words hidden in one, as it refuses any other scheme", () => {
    for (const href of [
      "tel:",
      "tel:+",
      "tel:12",
      "tel:javascript:alert(1)",
      "tel:+44 20 7946 0000;ext=12",
      "tel:+44\n2079460000",
      "tel:+44\u00002079460000",
      "tel:1-800-FLOWERS",
      "tel:+4420794600001234567890123456789",
      "tel:((( ))",
      "tel:(0)",
      "tel://+442079460000",
      "callto:+442079460000",
      "sms:+442079460000",
    ]) {
      expect(isAllowedLinkHref(href), href).toBe(false);
      // A control character is refused before the scheme is read, at the same pointer.
      const message = href.includes("\u0000")
        ? "control characters are not allowed"
        : "a link opens https:, mailto:, tel:, a page in Player One (a path starting with /) or a workspace:// file";
      expect(refusal(link(href)), href).toMatchObject({ path: "/components/0/href", message });
    }
  });
});

describe("ChoiceCards.detail: a row's details, opened when it is picked", () => {
  const PLACES = [
    { value: "ember", title: "Ember & Rye" },
    { value: "saffron", title: "Little Saffron" },
  ];
  const ROWS = [
    { title: "Ember & Rye", hours: "Mon to Sat 12:00 to 23:00", phone: "tel:+44 20 7946 0123" },
    { title: "Little Saffron", hours: "Every day 17:00 to 22:30", phone: "tel:+44 20 7946 0456" },
  ];
  const places = (props: Record<string, unknown>, more: Record<string, unknown>[] = []) =>
    JSON.parse(
      JSON.stringify({
        components: [
          {
            id: "root",
            component: "ChoiceCards",
            options: PLACES,
            value: { path: "/selection" },
            columns: 1,
            action: { event: { name: "choose" } },
            children: { componentId: "place", path: "/rows" },
            detail: { componentId: "place-detail", path: "/rows" },
            ...props,
          },
          { id: "place", component: "Text", text: { path: "title" }, variant: "h4" },
          { id: "place-detail", component: "Column", children: ["place-hours", "place-call"] },
          { id: "place-hours", component: "Text", text: { path: "hours" }, variant: "caption" },
          { id: "place-call", component: "Link", href: { path: "phone" }, label: "Call", icon: "phone" },
          ...more,
        ],
        data: { rows: ROWS },
      }),
    ) as { components: Component[]; data: Record<string, unknown> };

  it("is a template prop like children, held to the same shape", () => {
    expect(COMPONENTS.ChoiceCards.props.detail).toEqual({ kind: "children" });
    expect(refusal(places({ detail: { componentId: "place-detail" } }))).toMatchObject({
      path: "/components/0/detail/path",
    });
    expect(refusal(places({ detail: { componentId: "place-detail", path: "/rows", extra: 1 } }))).toMatchObject({
      path: "/components/0/detail/extra",
    });
  });

  it("stores the demo's places: rows of one pick, each with its hours and its call, and a detail with no row template", () => {
    expect(stored(places({}))).toMatchObject({ detail: { componentId: "place-detail", path: "/rows" }, columns: 1 });
    expect(stored(places({ children: undefined }))).toMatchObject({
      detail: { componentId: "place-detail", path: "/rows" },
    });
    // Without an action the rows are an input and their details still open on a pick.
    expect(stored(places({ action: undefined }))).toMatchObject({
      detail: { componentId: "place-detail", path: "/rows" },
    });
  });

  it("counts each item's detail as drawn, as a row template is counted", () => {
    const input = places({});
    const card = storedCard(input);
    // The choice, then per row: the row's Text, and the detail's Column, Text and Link.
    expect(countRenderedNodes(card, input.data)).toBe(1 + 2 * (1 + 3));
  });

  it("refuses a detail naming no component, with the nearest id, and a detail that contains its own choice", () => {
    expect(refusal(places({ detail: { componentId: "place-detial", path: "/rows" } }))).toEqual({
      path: "/components/0/detail/componentId",
      message: 'no component has the id "place-detial"',
      hint: "did you mean place-detail?",
    });
    expect(refusal(places({ detail: { componentId: "root", path: "/rows" } })).message).toMatch(/contains itself/);
  });

  it("refuses a list of ids, with the template to write", () => {
    expect(refusal(places({ detail: ["place-hours"] }))).toEqual({
      path: "/components/0/detail",
      message: "a detail is one component repeated per option, not a list of ids",
      hint: '{ "componentId": "place-detail", "path": "/rows" }: one component repeated per option, as the rows are',
    });
  });

  it("refuses a detail where there is no one row to open it under: cards, a multi-pick, a one-tap answer, buttons under columns", () => {
    expect(refusal(places({ columns: 2 }))).toEqual({
      path: "/components/0/detail",
      message: "a detail unfolds under a row: draw the options as rows",
      hint: '"columns": 1',
    });
    expect(refusal(places({ columns: undefined }))).toMatchObject({
      path: "/components/0/detail",
      message: "a detail unfolds under a row: draw the options as rows",
    });
    expect(refusal(places({ variant: "multipleSelection" }))).toEqual({
      path: "/components/0/detail",
      message: "a detail opens under the one row picked, and a multi-pick has none",
      hint: "leave detail out, or let one be picked (variant mutuallyExclusive)",
    });
    expect(refusal(places({ autoSubmit: true }))).toEqual({
      path: "/components/0/detail",
      message: "a one-tap answer comes before the detail could be read",
      hint: "leave autoSubmit out: the footer's action follows the detail",
    });
    expect(refusal(places({ layout: "columns", columns: 3, children: undefined }))).toEqual({
      path: "/components/0/detail",
      message: 'layout "columns" draws a button under each column, not rows',
      hint: "leave detail out; the table above draws each option",
    });
  });
});
