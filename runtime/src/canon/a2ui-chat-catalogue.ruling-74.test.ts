import { describe, expect, it } from "vitest";
import { COMPONENTS, INPUT_COMPONENT_NAMES, isAllowedLinkHref, validateCardStructure } from "./a2ui-chat-catalogue.mjs";

/**
 * DECISIONS 74: a card about one thing that has a page (a hotel, a product, a
 * place, a fare, an article), and that is not a choice, opens that page as a
 * whole. `Card.href` takes Link's allow-list, literal or bound; it is refused
 * at its pointer, with the way to write it, on an option of a choice and on a
 * card that holds an input, where a press already means something.
 */

type Component = Record<string, unknown> & { id: string; component: string };

const text = (id: string, value = "Grand Hotel Gozo"): Component => ({ id, component: "Text", text: value });

/** A Card holding the given body components under a Column, the Card first. */
function linkedCard(href: unknown, ...body: Component[]): { components: Component[] } {
  return {
    components: [
      { id: "root", component: "Card", child: "body", href },
      { id: "body", component: "Column", children: body.length ? body.map((c) => c.id) : ["name"] },
      ...(body.length ? body : [text("name")]),
    ],
  };
}

function stored(input: unknown) {
  const result = validateCardStructure(input);
  expect(result.ok, JSON.stringify(result, null, 1)).toBe(true);
  if (!result.ok) {
    throw new Error("unreachable");
  }
  return result.card.components as Component[];
}

function refusal(input: unknown) {
  const result = validateCardStructure(input);
  expect(result.ok).toBe(false);
  if (result.ok) {
    throw new Error("unreachable");
  }
  return result.errors;
}

describe("Card.href: the page a card is about", () => {
  it("is an optional, bindable string prop of Card, capped as Link's href", () => {
    expect(Object.keys(COMPONENTS.Card.props).toSorted()).toEqual(["accessibility", "child", "href", "weight"]);
    expect(COMPONENTS.Card.props.href).toEqual({ kind: "string", bindable: true, max: 2048 });
    expect(COMPONENTS.Card.props.href.max).toBe(COMPONENTS.Link.props.href.max);
  });

  it.each([
    "https://www.apple.com/uk/mac-studio/",
    "mailto:bookings@hotel.example",
    "tel:+1 555 0100",
    "/chat/agent/main/aa/0ec54be2",
    "/jobs/12d6eaac?tab=log#run-2",
  ])("stores a literal %j, as Link would", (href) => {
    expect(isAllowedLinkHref(href)).toBe(true);
    expect(stored(linkedCard(href))[0]).toMatchObject({ id: "root", component: "Card", href });
  });

  it("stores a binding, per item in a repeated card, for the renderer to check", () => {
    const components = stored({
      components: [
        { id: "root", component: "Grid", columns: 2, children: { componentId: "product", path: "/products" } },
        { id: "product", component: "Card", child: "name", href: { path: "href" } },
        { id: "name", component: "Text", text: { path: "name" } },
      ],
      data: { products: [{ name: "Mac Studio", href: "https://www.apple.com/uk/mac-studio/" }] },
    });
    expect(components.find((c) => c.id === "product")).toMatchObject({ href: { path: "href" } });
  });

  it("leaves a card without href as it was", () => {
    expect(stored({ components: [{ id: "root", component: "Card", child: "t" }, text("t")] })[0]).not.toHaveProperty(
      "href",
    );
  });

  it.each([
    "javascript:alert(1)",
    " javascript:alert(1)",
    "JaVaScRiPt:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "http://hotel.example/",
    "//evil.example/",
    "/\\evil.example",
    "/..//evil.example",
    "/%2e%2e//evil.example",
    "/javascript:alert(1)",
    "tel:call me",
    "hotel.example",
    "",
  ])("refuses the literal %j at its pointer with the allow-list as the hint", (href) => {
    const [error] = refusal(linkedCard(href));
    expect(error.path).toBe("/components/0/href");
    expect(error.message).toMatch(/^a card opens https:, mailto:, tel: or a page in Player One/);
    expect(error.hint).toMatch(/allowed: https:, mailto:, tel:, or a path in Player One/);
  });

  it("refuses a value that is not a string or a binding, and one past the cap", () => {
    const [kind] = refusal(linkedCard(7));
    expect(kind.path).toBe("/components/0/href");
    expect(kind.hint).toMatch(/the page the card is about/);
    const [long] = refusal(linkedCard(`https://hotel.example/${"a".repeat(2048)}`));
    expect(long.path).toBe("/components/0/href");
  });
});

describe("Card.href is refused where a press already means something", () => {
  const options = [
    { value: "a", title: "Ember & Rye" },
    { value: "b", title: "The Salt House" },
  ];

  it("on an option of a ChoiceCards, its row template", () => {
    const errors = refusal({
      components: [
        {
          id: "root",
          component: "ChoiceCards",
          options,
          columns: 1,
          action: { event: { name: "choose" } },
          children: { componentId: "row", path: "/rows" },
        },
        { id: "row", component: "Card", child: "name", href: { path: "href" } },
        text("name"),
      ],
      data: { rows: options },
    });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toEqual({
      path: "/components/1/href",
      message: "a card in a choice is one of its options: a press picks it, so it opens no page",
      hint: "leave href out and put a Link to the page inside the option",
    });
  });

  it("on a card deeper inside a choice's option, and inside a choice's row detail", () => {
    const deep = refusal({
      components: [
        { id: "root", component: "ChoiceCards", options, columns: 1, children: { componentId: "row", path: "/rows" } },
        { id: "row", component: "Column", children: ["inner"] },
        { id: "inner", component: "Card", child: "name", href: "https://ember.example/" },
        text("name"),
      ],
    });
    expect(deep[0].path).toBe("/components/2/href");
    const detail = refusal({
      components: [
        {
          id: "root",
          component: "ChoiceCards",
          options,
          columns: 1,
          action: { event: { name: "choose" } },
          children: { componentId: "row", path: "/rows" },
          detail: { componentId: "more", path: "/rows" },
        },
        text("row"),
        { id: "more", component: "Card", child: "hours", href: "https://ember.example/menu" },
        text("hours", "Mon to Sat 12:00 to 23:00"),
      ],
    });
    expect(detail[0].path).toBe("/components/2/href");
  });

  it("on a face of a deck that picks, but not of a deck to browse", () => {
    const deck = (choose: boolean | undefined) => ({
      components: [
        {
          id: "root",
          component: "CardStack",
          ...(choose === undefined ? {} : { choose }),
          children: { componentId: "face", path: "/items" },
        },
        { id: "face", component: "Card", child: "name", href: { path: "href" } },
        text("name"),
      ],
      data: { items: [{ href: "https://www.mobile.de/" }] },
    });
    expect(refusal(deck(true))[0].path).toBe("/components/1/href");
    stored(deck(undefined));
    stored(deck(false));
  });

  it("on a card inside a Button, a list to reorder or a form, each with its own way to write it (the adversarial review)", () => {
    const inside = (wrapper: Component) =>
      refusal({
        components: [
          wrapper,
          { id: "page", component: "Card", child: "name", href: "/chat/agent/main/aa/0ec54be2" },
          text("name"),
        ],
      });
    expect(
      inside({ id: "root", component: "Button", child: "page", action: { event: { name: "approve" } } })[0],
    ).toEqual({
      path: "/components/1/href",
      message: "a card inside a Button is the Button's press, so it opens no page",
      hint: "leave href out, or draw the card beside the Button",
    });
    expect(inside({ id: "root", component: "SortableList", children: ["page"], value: { path: "/order" } })[0]).toEqual(
      {
        path: "/components/1/href",
        message: "a card in a list to reorder is dragged, so it opens no page",
        hint: "leave href out and put a Link to the page inside it",
      },
    );
    expect(
      inside({ id: "root", component: "FormFlow", action: { event: { name: "send" } }, children: ["page"] })[0],
    ).toEqual({
      path: "/components/1/href",
      message: "a card in a form opens no page: a press would leave the form half filled",
      hint: "leave href out and put a Link to the page in the card",
    });
  });

  it.each(INPUT_COMPONENT_NAMES.filter((name) => name !== "VaultField"))(
    "on a card that holds a %s, however deep",
    (name) => {
      const input: Component =
        name === "ChoicePicker"
          ? { id: "field", component: name, options: [{ label: "A", value: "a" }], value: { path: "/pick" } }
          : name === "Slider"
            ? { id: "field", component: name, max: 10, value: { path: "/n" } }
            : name === "CheckBox"
              ? { id: "field", component: name, label: "Breakfast", value: { path: "/breakfast" } }
              : name === "DateTimeInput"
                ? { id: "field", component: name, value: { path: "/when" } }
                : name === "SortableList"
                  ? {
                      id: "field",
                      component: name,
                      children: { componentId: "entry", path: "/entries" },
                      value: { path: "/order" },
                    }
                  : { id: "field", component: name, label: "Your name", value: { path: "/name" } };
      const errors = refusal({
        components: [
          { id: "root", component: "Card", child: "body", href: "https://hotel.example/" },
          { id: "body", component: "Column", children: ["name", "row"] },
          text("name"),
          { id: "row", component: "Row", children: ["field"] },
          input,
          ...(name === "SortableList" ? [text("entry", "A stop")] : []),
        ],
      });
      const linkError = errors.find((error) => error.path === "/components/0/href");
      expect(linkError, JSON.stringify(errors)).toEqual({
        path: "/components/0/href",
        message: 'a card that holds an input opens no page: a press on it would leave "field" half filled',
        hint: "leave href out and put a Link to the page in the card",
      });
    },
  );

  it("on a card that holds a choice, a segmented control, a deck that picks or a form", () => {
    const holding = (inner: Component[]) =>
      refusal({
        components: [{ id: "root", component: "Card", child: inner[0].id, href: "https://hotel.example/" }, ...inner],
      }).find((error) => error.path === "/components/0/href");
    expect(holding([{ id: "pick", component: "ChoiceCards", options }])).toBeDefined();
    expect(
      holding([
        {
          id: "seg",
          component: "Segmented",
          value: { path: "/v" },
          options: [
            { label: "A", value: "a" },
            { label: "B", value: "b" },
          ],
        },
      ]),
    ).toBeDefined();
    expect(
      holding([{ id: "deck", component: "CardStack", choose: true, children: ["face"] }, text("face")]),
    ).toBeDefined();
    expect(
      holding([
        { id: "form", component: "FormFlow", action: { event: { name: "send" } }, children: ["step"] },
        { id: "step", component: "Column", children: ["n"] },
        text("n"),
      ]),
    ).toBeDefined();
  });

  it("allows a Link, a Button, a picture, a disclosure and tabs inside: each keeps its own press", () => {
    stored({
      components: [
        { id: "root", component: "Card", child: "body", href: "https://www.apple.com/uk/mac-studio/" },
        { id: "body", component: "Column", children: ["picture", "name", "more", "views", "go", "link"] },
        { id: "picture", component: "Image", url: "https://www.apple.com/mac-studio.jpg", description: "Mac Studio" },
        text("name", "Mac Studio, M5 Ultra"),
        { id: "more", component: "Disclosure", summary: "Full specs", child: "specs" },
        text("specs", "96GB unified memory"),
        { id: "views", component: "Tabs", tabs: [{ title: "Front", child: "front" }] },
        text("front", "The front"),
        { id: "go", component: "Button", label: "Ask about it", action: { event: { name: "ask" } } },
        { id: "link", component: "Link", href: "https://www.apple.com/uk/mac-studio/", label: "See it at Apple" },
      ],
    });
  });

  it("allows a card with a page inside another: the inner one opens its own", () => {
    stored({
      components: [
        { id: "root", component: "Card", child: "inner", href: "https://hotel.example/" },
        { id: "inner", component: "Card", child: "name", href: "/chat/agent/main/aa/0ec54be2" },
        text("name"),
      ],
    });
  });
});
