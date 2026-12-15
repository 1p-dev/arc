import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { VAULT_ITEM_KINDS } from "../vault/types.js";
import { USER_PROMPT_CREDENTIAL_NAME_RE } from "../vault/user-prompt-credentials.js";
import {
  A2UI_VERSION,
  ACTION_NAME_PATTERN,
  CATALOGUE_ID,
  CATALOGUE_VERSION,
  CHOICE_COMPONENT_NAMES,
  COLLECTION_COMPONENT_NAMES,
  COMPONENT_NAMES,
  INPUT_COMPONENT_NAMES,
  COMPONENTS,
  countRenderedNodes,
  DISMISS_ACTION,
  FUNCTIONS,
  ICONS,
  ID_PATTERN,
  isAllowedLinkHref,
  isAllowedMediaUrl,
  LIMITS,
  REOPEN_ACTION,
  RESERVED_ACTIONS,
  RESERVED_ICONS,
  TONES,
  VAULT_LONG_TEXT_KINDS,
  VAULT_NAME_PATTERN,
  VAULT_PATH_PATTERN,
  validateCardStructure,
  validateDataModel,
  vaultFieldTakesLongText,
} from "./a2ui-chat-catalogue.mjs";

/**
 * Every rule in private-repo/1p/plans/ui-cards/ step 4, each with a case
 * that passes and one that is refused, plus the pins that tie this module to
 * what it cannot import: the vendored schemas, the installed lucide icons and
 * the vault's credential-name grammar.
 */

const here = path.dirname(fileURLToPath(import.meta.url));

type Component = Record<string, unknown> & { id: string; component: string };

const text = (id: string, content: string, extra: Record<string, unknown> = {}): Component => ({
  id,
  component: "Text",
  text: content,
  ...extra,
});
const column = (id: string, children: unknown, extra: Record<string, unknown> = {}): Component => ({
  id,
  component: "Column",
  children,
  ...extra,
});
const button = (id: string, extra: Record<string, unknown> = {}): Component => ({
  id,
  component: "Button",
  label: "Go",
  action: { event: { name: "go" } },
  ...extra,
});
const card = (...components: unknown[]) => ({ components });

function accepted(input: unknown) {
  const result = validateCardStructure(input);
  expect(result.ok, JSON.stringify(result, null, 1)).toBe(true);
  if (!result.ok) {
    throw new Error("unreachable");
  }
  return result.card;
}

function refused(input: unknown) {
  const result = validateCardStructure(input);
  expect(result.ok).toBe(false);
  if (result.ok) {
    throw new Error("unreachable");
  }
  expect(result.errors.length).toBeGreaterThan(0);
  return result.errors;
}

function stored(input: unknown, id: string) {
  const found = accepted(input).components.find((component) => component.id === id);
  expect(found, `no stored component ${id}`).toBeDefined();
  return found as Component;
}

describe("the exports seam S1 names", () => {
  it("carries the version, catalogue id and limits", () => {
    expect(A2UI_VERSION).toBe("v0.9.1");
    expect(CATALOGUE_ID).toBe("player-one-chat");
    expect(CATALOGUE_VERSION).toBe(1);
    expect(LIMITS).toEqual({
      maxComponents: 120,
      maxDepth: 12,
      maxRenderedNodes: 400,
      maxListItems: 100,
      maxVaultFields: 8,
      maxActionNames: 20,
      maxDataBytes: 262144,
      maxTextChars: 100000,
      maxLabelChars: 80,
      maxOptionValueChars: 1024,
      maxFieldLabelChars: 400,
    });
    expect(Object.isFrozen(LIMITS)).toBe(true);
  });

  it("lists 49 icons, none of them reserved", () => {
    expect(ICONS).toHaveLength(49);
    expect(new Set(ICONS).size).toBe(49);
    expect(ICONS.filter((icon) => RESERVED_ICONS.includes(icon))).toEqual([]);
    for (const family of ["lock", "key", "shield"]) {
      expect(RESERVED_ICONS).toContain(family);
    }
    expect(RESERVED_ICONS).toContain("credit-card");
  });

  it("registers the pure functions and neither regex nor openUrl", () => {
    expect(FUNCTIONS).toContain("required");
    expect(FUNCTIONS).toContain("formatDate");
    expect(FUNCTIONS).not.toContain("regex");
    expect(FUNCTIONS).not.toContain("openUrl");
  });

  it("names only catalogue components in the choice, input and collection lists", () => {
    for (const list of [CHOICE_COMPONENT_NAMES, INPUT_COMPONENT_NAMES, COLLECTION_COMPONENT_NAMES]) {
      expect(list.length).toBeGreaterThan(0);
      for (const name of list) {
        expect(COMPONENT_NAMES, name).toContain(name);
      }
    }
    // An input is never a collection; a choice drawn as rows (ChoicePicker) is an input, drawn as cards (ChoiceCards) a collection.
    for (const name of INPUT_COMPONENT_NAMES) {
      expect(COLLECTION_COMPONENT_NAMES).not.toContain(name);
    }
    expect(INPUT_COMPONENT_NAMES).toContain("ChoicePicker");
    expect(COLLECTION_COMPONENT_NAMES).toContain("ChoiceCards");
  });

  it("names the 23 catalogue components, the seven additions and the ones a recipe could not be composed without, the Mark, the Table and the Chart among them", () => {
    const standard = [
      "Text",
      "Icon",
      "Row",
      "Column",
      "List",
      "Card",
      "Divider",
      "Button",
      "TextField",
      "CheckBox",
      "ChoicePicker",
      "Slider",
      "DateTimeInput",
    ];
    const ours = [
      "Badge",
      "ChoiceCards",
      "Stepper",
      "Grid",
      "FactList",
      "Link",
      "ConfirmField",
      "KeyValueField",
      "VaultField",
      "FormFlow",
    ];
    const added = ["Disclosure", "SortableList", "CardStack", "Tabs", "Image", "AudioPlayer", "Segmented"];
    // DECISIONS 61; their rules are in a2ui-chat-catalogue.ruling-61.test.ts.
    const ruling61 = ["Route", "Rating"];
    // DECISIONS 67; their rules are in a2ui-chat-catalogue.ruling-67.test.ts.
    const ruling67 = ["Mark"];
    // DECISIONS 86; its rules are in a2ui-chat-catalogue.ruling-86.test.ts.
    const ruling86 = ["Table"];
    // DECISIONS 92; its rules are in a2ui-chat-catalogue.ruling-92.test.ts.
    const ruling92 = ["Chart"];
    // D-1204 (T-1204); their rules are in a2ui-chat-catalogue.five-visuals.test.ts.
    const d1204 = ["OrgChart", "Flow", "Timeline", "Meter"];
    expect([...COMPONENT_NAMES].toSorted()).toEqual(
      [...standard, ...ours, ...added, ...ruling61, ...ruling67, ...ruling86, ...ruling92, ...d1204].toSorted(),
    );
    expect(COMPONENT_NAMES).toHaveLength(39);
    for (const name of COMPONENT_NAMES) {
      const spec = COMPONENTS[name];
      expect(["none", "single", "list"]).toContain(spec.children);
      for (const [prop, propSpec] of Object.entries(spec.props)) {
        expect(
          ["string", "number", "boolean", "enum", "binding", "child", "children", "action", "checks", "object"],
          `${name}.${prop}`,
        ).toContain(propSpec.kind);
        if (propSpec.kind === "enum") {
          expect(propSpec.enum?.length, `${name}.${prop} enum`).toBeGreaterThan(0);
        }
      }
    }
    expect(TONES).toEqual(["neutral", "brand", "success", "warning", "danger", "info"]);
    expect(RESERVED_ACTIONS).toEqual(["ui_response", "dismiss", "reopen", "__*"]);
    expect(RESERVED_ACTIONS).toContain(DISMISS_ACTION);
    expect(RESERVED_ACTIONS).toContain(REOPEN_ACTION);
  });

  it("publishes the patterns a caller matches against", () => {
    expect(ID_PATTERN.test("root")).toBe(true);
    expect(ID_PATTERN.test("item-3_b")).toBe(true);
    expect(ID_PATTERN.test("3abc")).toBe(false);
    expect(ACTION_NAME_PATTERN.test("submitContactForm")).toBe(true);
    expect(ACTION_NAME_PATTERN.test("Submit")).toBe(false);
    expect(VAULT_PATH_PATTERN.test("/__vault/stripe.api-key")).toBe(true);
    expect(VAULT_PATH_PATTERN.test("/vault/stripe")).toBe(false);
  });
});

describe("rule: exactly one root", () => {
  it("accepts a card whose one root is a Column", () => {
    const result = accepted(card(column("root", ["t"]), text("t", "hi")));
    expect(result.root).toBe("root");
    expect(result.version).toBe(A2UI_VERSION);
  });

  it("refuses a card with no root", () => {
    const errors = refused(card(column("top", ["t"]), text("t", "hi")));
    expect(errors[0]).toMatchObject({ path: "/components", message: expect.stringContaining('"root"') });
  });

  it("refuses two roots as a duplicate id", () => {
    const errors = refused(card(text("root", "a"), text("root", "b")));
    expect(errors[0]).toMatchObject({ path: "/components/1/id", message: expect.stringContaining("duplicate") });
  });

  it("refuses a root key that is not root", () => {
    const errors = refused({ components: [text("root", "a")], root: "main" });
    expect(errors[0].path).toBe("/root");
  });
});

describe("rule: ids unique and matching ID_PATTERN", () => {
  it("refuses a duplicate id", () => {
    const errors = refused(card(column("root", ["a", "a"]), text("a", "x"), text("a", "y")));
    expect(errors[0]).toMatchObject({ path: "/components/2/id" });
  });

  it.each(["", "3d", "has space", "a/b", "a".repeat(65), "ünïcode", "__proto__"])("refuses the id %j", (id) => {
    const errors = refused(card(column("root", [id]), text(id, "x")));
    expect(errors.some((error) => error.path === "/components/1/id")).toBe(true);
  });

  it("refuses a missing id", () => {
    const errors = refused(card(column("root", []), { component: "Text", text: "x" }));
    expect(errors[0]).toMatchObject({ path: "/components/1/id", hint: expect.stringContaining("needs an id") });
  });
});

describe("rule: every child reference resolves, no cycles", () => {
  it("refuses a dangling child in a children list", () => {
    const errors = refused(card(column("root", ["t", "ghost"]), text("t", "x")));
    expect(errors[0]).toMatchObject({ path: "/components/0/children/1", message: expect.stringContaining("ghost") });
  });

  it("hints the nearest id for a dangling reference", () => {
    const errors = refused(card(column("root", ["titel"]), text("title", "x")));
    expect(errors[0].hint).toContain("title");
  });

  it("refuses a dangling single child, template component and tab child", () => {
    expect(refused(card({ id: "root", component: "Card", child: "nope" }))[0].path).toBe("/components/0/child");
    expect(refused(card(column("root", { componentId: "nope", path: "/items" })))[0].path).toBe(
      "/components/0/children/componentId",
    );
    expect(refused(card({ id: "root", component: "Tabs", tabs: [{ title: "A", child: "nope" }] }))[0].path).toBe(
      "/components/0/tabs/0/child",
    );
  });

  it("refuses a cycle and names the loop", () => {
    const errors = refused(card(column("root", ["a"]), column("a", ["b"]), column("b", ["a"])));
    expect(errors[0].message).toMatch(/contains itself/);
    expect(errors[0].message).toContain("a > b > a");
  });

  it("refuses a component that lists itself, and a template of itself", () => {
    expect(refused(card(column("root", ["root"])))[0].message).toMatch(/contains itself/);
    expect(refused(card(column("root", { componentId: "root", path: "/items" })))[0].message).toMatch(
      /contains itself/,
    );
  });

  it("accepts a template child and a shared leaf referenced twice from different parents", () => {
    accepted(card(column("root", { componentId: "row", path: "/items" }), text("row", { path: "name" } as never)));
  });
});

describe("rule: depth at most 12", () => {
  function chain(depth: number) {
    const components: Component[] = [];
    for (let i = 0; i < depth; i += 1) {
      const id = i === 0 ? "root" : `c${i}`;
      components.push(i === depth - 1 ? text(id, "leaf") : column(id, [`c${i + 1}`]));
    }
    return card(...components);
  }

  it("accepts a tree 12 deep", () => {
    accepted(chain(12));
  });

  it("refuses a tree 13 deep", () => {
    const errors = refused(chain(13));
    expect(errors[0].message).toContain("13 deep");
  });
});

describe("rule: at most 120 components", () => {
  function wide(count: number) {
    const ids = Array.from({ length: count - 1 }, (_, i) => `t${i}`);
    return card(column("root", ids), ...ids.map((id) => text(id, "x")));
  }

  it("accepts 120", () => {
    accepted(wide(120));
  });

  it("refuses 121 before walking them", () => {
    const errors = refused(wide(121));
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toContain("120");
  });

  it("counts the components a Button shorthand compiles into", () => {
    // 118 input components; one shorthand button with icon and label adds a
    // Row, an Icon and a Text, so 121 are stored.
    const ids = Array.from({ length: 116 }, (_, i) => `t${i}`);
    const errors = refused(
      card(column("root", [...ids, "b"]), ...ids.map((id) => text(id, "x")), button("b", { icon: "check" })),
    );
    expect(errors[0].message).toContain("after compiling");
  });
});

describe("rule: component names from the catalogue, with a hint", () => {
  it("refuses an unknown component and suggests the nearest name", () => {
    const errors = refused(card({ id: "root", component: "Colum", children: [] }));
    expect(errors[0]).toMatchObject({ path: "/components/0/component", hint: "did you mean Column?" });
  });

  it("refuses the standard components Player One does not keep", () => {
    for (const name of ["Modal", "Video"]) {
      const errors = refused(card({ id: "root", component: name, url: "https://x/y.mp4", trigger: "a", content: "b" }));
      expect(errors[0].message).toContain(`unknown component "${name}"`);
    }
  });

  it("is case-sensitive in acceptance but case-insensitive in hints", () => {
    const errors = refused(card({ id: "root", component: "text", text: "x" }));
    expect(errors[0].hint).toBe("did you mean Text?");
  });

  it("refuses a component whose name is not a string", () => {
    expect(refused(card({ id: "root", component: 7 }))[0].path).toBe("/components/0/component");
  });
});

describe("rule: prop names and kinds per the spec", () => {
  it("refuses an unknown prop with the nearest name", () => {
    const errors = refused(card(text("root", "x", { varient: "h2" })));
    expect(errors[0]).toMatchObject({ path: "/components/0/varient", hint: "did you mean variant?" });
  });

  it("lists the component's props when nothing is close", () => {
    const errors = refused(card(text("root", "x", { zzzz: 1 })));
    expect(errors[0].hint).toContain("Text takes");
  });

  it("refuses a value of the wrong kind", () => {
    expect(refused(card(text("root", 5 as never)))[0]).toMatchObject({
      path: "/components/0/text",
      message: "expected a string",
    });
    expect(refused(card(text("root", "x", { maxLines: "3" })))[0].path).toBe("/components/0/maxLines");
    expect(refused(card({ id: "root", component: "CheckBox", label: "x", value: "yes" }))[0].path).toBe(
      "/components/0/value",
    );
  });

  it("requires the required props", () => {
    expect(refused(card({ id: "root", component: "Text" }))[0]).toMatchObject({
      path: "/components/0/text",
      message: "Text needs text",
    });
    expect(refused(card({ id: "root", component: "Slider", value: 1 }))[0].message).toBe("Slider needs max");
  });

  it("accepts a binding where the prop is bindable and refuses one where it is not", () => {
    accepted(card(text("root", { path: "/title" } as never)));
    const errors = refused(card(text("root", "x", { maxLines: { path: "/n" } })));
    expect(errors[0].message).toContain("literal number");
  });

  it("accepts the common props on every component", () => {
    const result = stored(
      card(text("root", "x", { weight: 2, accessibility: { label: "Title", description: "The title" } })),
      "root",
    );
    expect(result.weight).toBe(2);
    expect(result.accessibility).toEqual({ label: "Title", description: "The title" });
  });

  it("checks the shape of structured props", () => {
    expect(refused(card({ id: "root", component: "ChoicePicker", options: [{ label: "A" }], value: [] }))[0].path).toBe(
      "/components/0/options/0/value",
    );
    expect(
      refused(
        card({ id: "root", component: "ChoicePicker", options: [{ label: "A", value: "a", extra: 1 }], value: [] }),
      )[0].path,
    ).toBe("/components/0/options/0/extra");
    expect(
      refused(card({ id: "root", component: "Stepper", steps: [{ label: "One", state: "doing" }] }))[0],
    ).toMatchObject({ path: "/components/0/steps/0/state", hint: "did you mean done?" });
    expect(
      refused(
        card({
          id: "root",
          component: "ChoiceCards",
          options: Array.from({ length: 13 }, (_, i) => ({ value: `v${i}`, title: `T${i}` })),
        }),
      )[0].message,
    ).toContain("between 1 and 12");
    expect(
      refused(card({ id: "root", component: "Segmented", options: [{ label: "A", value: "a" }], value: "a" }))[0]
        .message,
    ).toContain("between 2 and 8");
    expect(refused(card({ id: "root", component: "KeyValueField", label: "Env", value: { HOST: 1 } }))[0].path).toBe(
      "/components/0/value/HOST",
    );
  });

  it("accepts the structured props in their literal shapes", () => {
    accepted(
      card(
        column("root", ["cards", "steps", "facts", "tabs", "kv", "seg"]),
        {
          id: "cards",
          component: "ChoiceCards",
          options: [
            {
              value: "a",
              title: "Plan A",
              description: "Cheap",
              image: "https://img/x.jpg",
              badge: "Popular",
              tone: "brand",
              price: "$9",
              icon: "star",
            },
          ],
          value: ["a"],
          action: { event: { name: "choose" } },
        },
        {
          id: "steps",
          component: "Stepper",
          steps: [
            { label: "Account", state: "done" },
            { label: "Billing", state: "current" },
          ],
          current: 1,
        },
        {
          id: "facts",
          component: "FactList",
          facts: [
            { label: "Price", value: 9, icon: "tag", tone: "success" },
            { label: "Open", value: true },
          ],
        },
        { id: "tabs", component: "Tabs", tabs: [{ title: "Week 1", child: "w1" }] },
        text("w1", "Monday"),
        { id: "kv", component: "KeyValueField", label: "Env", value: { HOST: "x" }, keys: ["HOST", "PORT"] },
        {
          id: "seg",
          component: "Segmented",
          options: [
            { label: "Test", value: "test" },
            { label: "Live", value: "live" },
          ],
          value: "test",
        },
      ),
    );
  });
});

describe("rule: enums enforced", () => {
  it("refuses a variant outside the enum with a hint", () => {
    const errors = refused(card(text("root", "x", { variant: "heading" })));
    expect(errors[0]).toMatchObject({ path: "/components/0/variant", message: expect.stringContaining("h1, h2") });
  });

  it("refuses a tone outside TONES", () => {
    expect(refused(card({ id: "root", component: "Badge", label: "x", tone: "purple" }))[0].path).toBe(
      "/components/0/tone",
    );
  });

  it("takes a bound Badge tone (the status pill moves through ui_update), a literal still from TONES, and no call", () => {
    // Coordinator ruling, 2026-10-08. Cards bind it under absolute paths, and in a template child's row under relative ones.
    expect(
      stored(
        card({ id: "root", component: "Badge", label: { path: "/state/label" }, tone: { path: "/state/tone" } }),
        "root",
      ).tone,
    ).toEqual({ path: "/state/tone" });
    expect(
      stored(card({ id: "root", component: "Badge", label: "x", tone: { path: "badge/tone" } }), "root").tone,
    ).toEqual({ path: "badge/tone" });
    expect(COMPONENTS.Badge.props.tone).toMatchObject({ kind: "enum", bindable: true, enum: TONES });
    expect(refused(card({ id: "root", component: "Badge", label: "x", tone: { path: "/__vault/x" } }))[0].path).toBe(
      "/components/0/tone/path",
    );
    expect(refused(card({ id: "root", component: "Badge", label: "x", tone: { path: "" } }))[0].path).toBe(
      "/components/0/tone/path",
    );
    expect(
      refused(
        card({ id: "root", component: "Badge", label: "x", tone: { call: "formatString", args: { value: "info" } } }),
      )[0].path,
    ).toBe("/components/0/tone");
    expect(refused(card({ id: "root", component: "Badge", label: "x", tone: { path: "/t", extra: 1 } }))[0].path).toBe(
      "/components/0/tone",
    );
    // The control: an enum prop the spec does not mark bindable still refuses a binding.
    expect(COMPONENTS.Text.props.tone.bindable).toBeUndefined();
    expect(refused(card(text("root", "x", { tone: { path: "/tone" } })))[0].path).toBe("/components/0/tone");
    expect(refused(card({ id: "root", component: "Icon", name: { path: "/icon" } }))[0].path).toBe(
      "/components/0/name",
    );
  });

  it("refuses the obscured text field with the VaultField hint", () => {
    const errors = refused(card({ id: "root", component: "TextField", label: "Password", variant: "obscured" }));
    expect(errors[0].hint).toContain("VaultField");
  });

  it("accepts every standard enum value Player One keeps", () => {
    for (const variant of ["h1", "h2", "h3", "h4", "h5", "caption", "body", "overline"]) {
      accepted(card(text("root", "x", { variant })));
    }
    for (const fit of ["contain", "cover", "fill", "none", "scaleDown"]) {
      accepted(card({ id: "root", component: "Image", url: "https://x/y.png", fit }));
    }
    for (const aspect of ["square", "wide", "tall"]) {
      accepted(card({ id: "root", component: "Image", url: "https://x/y.png", aspect }));
    }
  });
});

describe("rule: text and label caps", () => {
  it("accepts Text at the cap and refuses one character over", () => {
    accepted(card(text("root", "x".repeat(LIMITS.maxTextChars))));
    const errors = refused(card(text("root", "x".repeat(LIMITS.maxTextChars + 1))));
    expect(errors[0]).toMatchObject({ path: "/components/0/text", message: expect.stringContaining("100000") });
  });

  it("holds labels to maxLabelChars", () => {
    accepted(card({ id: "root", component: "Badge", label: "x".repeat(80) }));
    expect(refused(card({ id: "root", component: "Badge", label: "x".repeat(81) }))[0].message).toContain("80");
    expect(refused(card(button("root", { label: "x".repeat(81) })))[0].path).toBe("/components/0/label");
    expect(refused(card({ id: "root", component: "Link", href: "https://x", label: "x".repeat(81) }))[0].path).toBe(
      "/components/0/label",
    );
    expect(
      refused(card({ id: "root", component: "Tabs", tabs: [{ title: "x".repeat(81), child: "t" }] }, text("t", "x")))[0]
        .path,
    ).toBe("/components/0/tabs/0/title");
  });

  it("holds a form field's label to maxFieldLabelChars, so a long form question is not refused", () => {
    const question = "Which of these should I book for you, and should I use the company card or your personal one? "
      .repeat(4)
      .trim();
    expect(question.length).toBeGreaterThan(LIMITS.maxLabelChars);
    expect(question.length).toBeLessThanOrEqual(LIMITS.maxFieldLabelChars);
    for (const field of [
      { id: "root", component: "TextField", label: question },
      { id: "root", component: "CheckBox", label: question, value: false },
      { id: "root", component: "ChoicePicker", label: question, options: [{ label: "A", value: "a" }], value: [] },
      { id: "root", component: "ConfirmField", label: question },
      {
        id: "root",
        component: "Segmented",
        label: question,
        options: [
          { label: "A", value: "a" },
          { label: "B", value: "b" },
        ],
        value: "a",
      },
    ]) {
      accepted(card(field));
    }
    accepted(card({ id: "root", component: "TextField", label: "x".repeat(LIMITS.maxFieldLabelChars) }));
    expect(
      refused(card({ id: "root", component: "TextField", label: "x".repeat(LIMITS.maxFieldLabelChars + 1) }))[0]
        .message,
    ).toContain("400");
  });

  it("refuses control characters in any string", () => {
    expect(refused(card(text("root", "a\u0000b")))[0].message).toContain("control");
    accepted(card(text("root", "line one\nline two\ttabbed")));
  });
});

describe("rule: the Button shorthand compiles to the standard shape", () => {
  it("compiles a label into a Text child", () => {
    const result = accepted(card(button("root", { label: "Approve" })));
    const root = result.components.find((component) => component.id === "root") as Component;
    expect(root.child).toBe("root__label");
    expect(root.label).toBeUndefined();
    expect(result.components.find((component) => component.id === "root__label")).toEqual({
      id: "root__label",
      component: "Text",
      text: "Approve",
    });
  });

  it("compiles icon, label and iconEnd into a Row", () => {
    const result = accepted(card(button("root", { label: "Next", icon: "check", iconEnd: "arrow-right" })));
    const root = result.components.find((component) => component.id === "root") as Component;
    expect(root.child).toBe("root__content");
    const row = result.components.find((component) => component.id === "root__content") as Component;
    expect(row).toMatchObject({ component: "Row", children: ["root__icon", "root__label", "root__iconEnd"] });
    expect(result.components.find((component) => component.id === "root__icon")).toEqual({
      id: "root__icon",
      component: "Icon",
      name: "check",
    });
  });

  it("keeps a standard child as it is", () => {
    const result = accepted(
      card({ id: "root", component: "Button", child: "t", action: { event: { name: "go" } } }, text("t", "Go")),
    );
    expect(result.components).toHaveLength(2);
  });

  it("refuses child together with the shorthand, and neither", () => {
    expect(
      refused(
        card(
          { id: "root", component: "Button", child: "t", label: "x", action: { event: { name: "go" } } },
          text("t", "Go"),
        ),
      )[0].message,
    ).toContain("not both");
    expect(refused(card({ id: "root", component: "Button", action: { event: { name: "go" } } }))[0].hint).toContain(
      '"label"',
    );
  });

  it("refuses an input id that collides with a compiled part", () => {
    expect(refused(card(button("root", { label: "x" }), text("root__label", "taken")))[0].message).toContain(
      "compiled button part",
    );
  });

  it("refuses the shorthand on an id too long to carry the compiled suffix", () => {
    expect(refused(card(button("b".repeat(56), { label: "x" }), column("root", ["b".repeat(56)])))[0].path).toBe(
      "/components/0/id",
    );
  });
});

describe("rule: icon names from ICONS and never from RESERVED_ICONS", () => {
  it("accepts every allowed icon on Icon, Badge and Button", () => {
    for (const name of ICONS) {
      accepted(card({ id: "root", component: "Icon", name }));
    }
    accepted(card({ id: "root", component: "Badge", label: "x", icon: "star" }));
    accepted(card(button("root", { icon: "send" })));
  });

  it("refuses a reserved icon everywhere an icon may appear", () => {
    for (const name of RESERVED_ICONS) {
      const errors = refused(card({ id: "root", component: "Icon", name }));
      expect(errors[0]).toMatchObject({ path: "/components/0/name", message: `icon "${name}" is reserved` });
    }
    expect(refused(card({ id: "root", component: "Badge", label: "x", icon: "lock" }))[0].message).toContain(
      "reserved",
    );
    expect(refused(card(button("root", { icon: "shield-check" })))[0].message).toContain("reserved");
    expect(refused(card(button("root", { label: "x", iconEnd: "key" })))[0].path).toBe("/components/0/iconEnd");
  });

  it("hints the lucide name for a basic-catalogue spelling and for a near miss", () => {
    expect(refused(card({ id: "root", component: "Icon", name: "arrowBack" }))[0].hint).toBe(
      "did you mean arrow-left?",
    );
    expect(refused(card({ id: "root", component: "Icon", name: "chevron-lef" }))[0].hint).toBe(
      "did you mean chevron-left?",
    );
    expect(refused(card({ id: "root", component: "Icon", name: "ArrowLeft" }))[0].hint).toBe(
      "did you mean arrow-left?",
    );
  });

  it("refuses a bound icon name and an svgPath", () => {
    expect(refused(card({ id: "root", component: "Icon", name: { path: "/icon" } }))[0].path).toBe(
      "/components/0/name",
    );
    expect(refused(card({ id: "root", component: "Icon", name: { svgPath: "M0 0" } }))[0].path).toBe(
      "/components/0/name",
    );
  });
});

describe("rule: an icon-only button gets an accessibility label", () => {
  it("fills the label from the icon name", () => {
    const root = stored(card(button("root", { label: undefined, icon: "arrow-left" })), "root");
    expect(root.accessibility).toEqual({ label: "Arrow left" });
    expect(stored(card(button("root", { label: undefined, icon: "trash-2" })), "root").accessibility).toEqual({
      label: "Trash",
    });
  });

  it("keeps a label the agent gave", () => {
    const root = stored(
      card(button("root", { label: undefined, icon: "x", accessibility: { label: "Close" } })),
      "root",
    );
    expect(root.accessibility).toEqual({ label: "Close" });
  });

  it("adds nothing to a labelled button", () => {
    expect(stored(card(button("root", { label: "Go", icon: "send" })), "root").accessibility).toBeUndefined();
  });
});

describe("rule: action names", () => {
  it("accepts names matching ACTION_NAME_PATTERN", () => {
    for (const name of ["approve", "submitContactForm", "pick_week", "go-back"]) {
      accepted(card(button("root", { action: { event: { name } } })));
    }
  });

  it.each(["Approve", "1go", "with space", "a".repeat(41)])("refuses the action name %j", (name) => {
    const errors = refused(card(button("root", { action: { event: { name } } })));
    expect(errors[0].path).toBe("/components/0/action/event/name");
  });

  it.each(["ui_response", "dismiss", "reopen", "__internal", "__"])("refuses the reserved action name %j", (name) => {
    const errors = refused(card(button("root", { action: { event: { name } } })));
    expect(errors[0]).toMatchObject({ path: "/components/0/action/event/name", message: `"${name}" is reserved` });
  });

  it("allows 20 distinct names and refuses 21", () => {
    const buttons = (count: number) => {
      const ids = Array.from({ length: count }, (_, i) => `b${i}`);
      return card(column("root", ids), ...ids.map((id, i) => button(id, { action: { event: { name: `act${i}` } } })));
    };
    accepted(buttons(20));
    expect(refused(buttons(21))[0].message).toContain("20 distinct");
  });

  it("counts one name used by many buttons once", () => {
    const ids = Array.from({ length: 30 }, (_, i) => `b${i}`);
    accepted(card(column("root", ids), ...ids.map((id) => button(id))));
  });

  it("refuses a local functionCall action and an action without an event", () => {
    expect(
      refused(card(button("root", { action: { functionCall: { call: "openUrl", args: { url: "https://x" } } } })))[0]
        .hint,
    ).toContain("Link");
    expect(refused(card(button("root", { action: { name: "go" } })))[0].path).toBe("/components/0/action/name");
  });

  it("keeps a context of literals, bindings and calls, and refuses a nested object", () => {
    const root = stored(
      card(
        button("root", {
          action: {
            event: { name: "go", context: { id: "x", n: 1, flag: true, bound: { path: "/a" }, list: [1, "2"] } },
          },
        }),
      ),
      "root",
    );
    expect(root.action).toEqual({
      event: { name: "go", context: { id: "x", n: 1, flag: true, bound: { path: "/a" }, list: [1, "2"] } },
    });
    expect(
      refused(card(button("root", { action: { event: { name: "go", context: { deep: { a: 1 } } } } })))[0].path,
    ).toBe("/components/0/action/event/context/deep");
  });
});

describe("rule: the vault field", () => {
  const form = (...fields: Component[]) =>
    card(
      column("root", ["form"]),
      {
        id: "form",
        component: "FormFlow",
        children: fields.map((field) => field.id),
        action: { event: { name: "submit" } },
      },
      ...fields,
    );
  const vault = (id: string, value: unknown, extra: Record<string, unknown> = {}): Component => ({
    id,
    component: "VaultField",
    label: "Key",
    value,
    ...extra,
  });

  it("accepts a vault field bound under /__vault inside a FormFlow", () => {
    const result = stored(
      form(vault("k", { path: "/__vault/stripe.api-key" }, { kind: "api-key", description: "From the dashboard" })),
      "k",
    );
    expect(result.value).toEqual({ path: "/__vault/stripe.api-key" });
    expect(result.kind).toBe("api-key");
  });

  it.each([
    "/vault/x",
    "/__vault",
    "/__vault/",
    "/__vault/x/y",
    "/__vaultx/y",
    "__vault/x",
    "/__vault/../x",
    "/__vault/.hidden",
    "/__vault/" + "a".repeat(129),
  ])("refuses the vault path %j", (path) => {
    const errors = refused(form(vault("k", { path })));
    expect(errors[0].path).toBe("/components/2/value/path");
  });

  it("refuses a literal or a function call as the value", () => {
    expect(refused(form(vault("k", "sk_live_123")))[0]).toMatchObject({
      path: "/components/2/value",
      message: expect.stringContaining("binding"),
    });
    expect(refused(form(vault("k", { call: "formatString", args: { value: "x" } })))[0].path).toBe(
      "/components/2/value",
    );
  });

  it("refuses a vault field outside a FormFlow", () => {
    const errors = refused(card(column("root", ["k"]), vault("k", { path: "/__vault/x" })));
    expect(errors[0]).toMatchObject({ path: "/components/1", message: expect.stringContaining("inside a FormFlow") });
  });

  it("accepts a vault field nested below a FormFlow through a Row", () => {
    accepted(
      card(
        column("root", ["form"]),
        { id: "form", component: "FormFlow", children: ["row"], action: { event: { name: "submit" } } },
        { id: "row", component: "Row", children: ["k"] },
        vault("k", { path: "/__vault/x" }),
      ),
    );
  });

  it("accepts eight vault fields and refuses nine", () => {
    const fields = (count: number) =>
      Array.from({ length: count }, (_, i) => vault(`k${i}`, { path: `/__vault/key-${i}` }));
    // Five is a form of ordinary size.
    accepted(form(...fields(5)));
    accepted(form(...fields(8)));
    expect(refused(form(...fields(9)))[0].message).toContain("8 vault fields");
  });

  it("lets nothing but a VaultField bind under /__vault", () => {
    expect(
      refused(card({ id: "root", component: "TextField", label: "x", value: { path: "/__vault/x" } }))[0].message,
    ).toContain("only a VaultField");
    expect(refused(card(text("root", { path: "/__vault/x" } as never)))[0].path).toBe("/components/0/text/path");
    expect(
      refused(
        card(button("root", { action: { event: { name: "go", context: { secret: { path: "/__vault/x" } } } } })),
      )[0].path,
    ).toBe("/components/0/action/event/context/secret/path");
    expect(refused(card(column("root", { componentId: "root", path: "/__vault" })))[0].path).toBe(
      "/components/0/children/path",
    );
  });

  it("refuses a kind outside the vault's own list", () => {
    expect(refused(form(vault("k", { path: "/__vault/x" }, { kind: "apikey" })))[0].hint).toBe("did you mean api-key?");
  });

  // A secret of several lines (a PEM key, a certificate, a credential file) is a vault field in TextField's longText
  // shape: a one-line password input drops the line breaks of what is pasted into it (operator, 2026-10-20).
  it("takes variant longText for a secret of several lines, and only TextField's two shapes of text", () => {
    const at = (variant: unknown) =>
      form(vault("k", { path: "/__vault/deploy-key" }, { variant, kind: "private-key" }));
    expect(stored(at("longText"), "k")).toMatchObject({ variant: "longText", value: { path: "/__vault/deploy-key" } });
    expect(stored(at("shortText"), "k").variant).toBe("shortText");
    expect(refused(at("longtext"))[0]).toMatchObject({ path: "/components/2/variant", hint: "did you mean longText?" });
    for (const variant of ["obscured", "number", { path: "/shape" }]) {
      expect(refused(at(variant))[0].path, JSON.stringify(variant)).toBe("/components/2/variant");
    }
    // Still a vault field: the long shape binds under /__vault and nowhere else, inside a FormFlow.
    expect(refused(form(vault("k", { path: "/key" }, { variant: "longText" })))[0].path).toBe(
      "/components/2/value/path",
    );
    expect(
      refused(card(column("root", ["k"]), vault("k", { path: "/__vault/x" }, { variant: "longText" })))[0].message,
    ).toContain("inside a FormFlow");
  });

  // Coordinator ruling, 2026-10-20: a key, a certificate or a credential file is long unless the card asks for one
  // line, so a key no longer loses its line breaks because the variant was left out.
  it("takes a key, a certificate or a credential file in the long shape unless the card asks for shortText", () => {
    expect([...VAULT_LONG_TEXT_KINDS]).toEqual(["private-key", "certificate", "credential-bundle"]);
    for (const kind of VAULT_LONG_TEXT_KINDS) {
      expect(VAULT_ITEM_KINDS, kind).toContain(kind);
      expect(vaultFieldTakesLongText({ kind }), kind).toBe(true);
      expect(vaultFieldTakesLongText({ kind, variant: "shortText" }), kind).toBe(false);
      // What the persist block files the capture as does not decide: Microsoft 365's one-line client secret is a
      // credential-bundle there.
      expect(vaultFieldTakesLongText({ persist: { name: "k", kind } }), kind).toBe(false);
    }
    for (const kind of VAULT_ITEM_KINDS.filter((k) => !(VAULT_LONG_TEXT_KINDS as readonly string[]).includes(k))) {
      expect(vaultFieldTakesLongText({ kind }), kind).toBe(false);
      expect(vaultFieldTakesLongText({ kind, variant: "longText" }), kind).toBe(true);
    }
    expect(vaultFieldTakesLongText({})).toBe(false);
    expect(vaultFieldTakesLongText(null)).toBe(false);
    // A stored field keeps what the card wrote: the default is the reader's, so a card stored before it takes it too.
    expect(stored(form(vault("k", { path: "/__vault/x" }, { kind: "private-key" })), "k").variant).toBeUndefined();
  });
});

describe("rule: links and media only on allowed protocols", () => {
  it("accepts https and mailto links", () => {
    accepted(card({ id: "root", component: "Link", href: "https://example.com/a?b=c", label: "Open" }));
    accepted(card({ id: "root", component: "Link", href: "mailto:someone@example.com" }));
  });

  it.each([
    "javascript:alert(1)",
    "JAVASCRIPT:alert(1)",
    " javascript:alert(1)",
    "data:text/html,hi",
    "vbscript:x",
    "http://example.com",
    "ftp://x",
    "//example.com",
    "example.com",
    "",
  ])("refuses the link %j", (href) => {
    const errors = refused(card({ id: "root", component: "Link", href }));
    expect(errors[0].path).toBe("/components/0/href");
  });

  it("holds pictures and sounds to https and never an SVG", () => {
    accepted(card({ id: "root", component: "Image", url: "https://cdn/x.png", description: "A cat" }));
    accepted(card({ id: "root", component: "AudioPlayer", url: "https://cdn/x.mp3" }));
    for (const url of [
      "mailto:a@b",
      "http://cdn/x.png",
      "javascript:1",
      "https://cdn/x.svg",
      "https://cdn/x.SVG?v=1",
      "data:image/png;base64,AAAA",
    ]) {
      expect(refused(card({ id: "root", component: "Image", url }))[0].path, url).toBe("/components/0/url");
    }
    expect(refused(card({ id: "root", component: "AudioPlayer", url: "http://cdn/x.mp3" }))[0].path).toBe(
      "/components/0/url",
    );
  });

  it("checks a choice card picture the same way", () => {
    expect(
      refused(
        card({ id: "root", component: "ChoiceCards", options: [{ value: "a", title: "A", image: "javascript:1" }] }),
      )[0].path,
    ).toBe("/components/0/options/0/image");
  });

  it("leaves a bound href to the renderer, which asks the same predicate", () => {
    accepted(card({ id: "root", component: "Link", href: { path: "/url" } }));
    expect(isAllowedLinkHref("https://x")).toBe(true);
    // A page inside Player One is a link; a protocol-relative or schemed path is not.
    expect(isAllowedLinkHref("/chat/agent/main/aa/0ec54be2")).toBe(true);
    expect(isAllowedLinkHref("/jobs/12d6eaac")).toBe(true);
    expect(isAllowedLinkHref("workspace://82b15f74-0491-4c60-b2b7-d8593d3bc6f9/arc/coding-setup.md")).toBe(true);
    expect(isAllowedLinkHref("workspace://ws-1/docs/My%20Doc.pdf?preview=wide")).toBe(true);
    expect(isAllowedLinkHref("workspace://ws-1/../secret.md")).toBe(false);
    expect(isAllowedLinkHref("workspace://ws-1/%2e%2e/secret.md")).toBe(false);
    expect(isAllowedLinkHref("workspace:///etc/passwd")).toBe(false);
    expect(isAllowedLinkHref("workspace://ws-1/has space.md")).toBe(false);
    expect(isAllowedLinkHref("//evil.example")).toBe(false);
    expect(isAllowedLinkHref("https:evil.example")).toBe(false);
    expect(isAllowedLinkHref("https:../../settings")).toBe(false);
    expect(isAllowedLinkHref("https:/settings")).toBe(false);
    expect(isAllowedLinkHref("https:\\\\evil.example")).toBe(false);
    expect(isAllowedLinkHref("HTTPS:evil.example")).toBe(false);
    expect(isAllowedLinkHref("/javascript:1")).toBe(false);
    expect(isAllowedLinkHref("chat/agent")).toBe(false);
    expect(isAllowedLinkHref("javascript:1")).toBe(false);
    expect(isAllowedLinkHref(undefined)).toBe(false);
    expect(isAllowedMediaUrl("https://x/a.jpg")).toBe(true);
    expect(isAllowedMediaUrl("https:x/a.jpg")).toBe(false);
    expect(isAllowedMediaUrl("https:/x/a.jpg")).toBe(false);
    expect(isAllowedMediaUrl("https://x/a.svg")).toBe(false);
    expect(isAllowedMediaUrl("mailto:a@b")).toBe(false);
  });
});

describe("rule: theme stripped", () => {
  it("drops a top-level theme and a theme prop without an error", () => {
    const result = accepted({
      components: [text("root", "x", { theme: { primaryColor: "#ff0000" } })],
      theme: { primaryColor: "#00ff00" },
    });
    expect("theme" in result).toBe(false);
    expect(result.components[0].theme).toBeUndefined();
  });
});

describe("rule: regex and validationRegexp dropped", () => {
  it("drops validationRegexp from a TextField", () => {
    const field = stored(
      card({ id: "root", component: "TextField", label: "Zip", validationRegexp: "^\\d{5}$" }),
      "root",
    );
    expect(field.validationRegexp).toBeUndefined();
  });

  it("drops a check that calls regex and keeps the others", () => {
    const field = stored(
      card({
        id: "root",
        component: "TextField",
        label: "Zip",
        checks: [
          {
            condition: { call: "regex", args: { value: { path: "/zip" }, pattern: "^\\d{5}$" } },
            message: "Five digits",
          },
          {
            condition: { call: "and", args: { values: [{ call: "regex", args: { value: "x", pattern: "x" } }, true] } },
            message: "nested",
          },
          { condition: { call: "required", args: { value: { path: "/zip" } } }, message: "Zip is required" },
        ],
      }),
      "root",
    );
    expect(field.checks).toEqual([
      {
        condition: { call: "required", args: { value: { path: "/zip" } }, returnType: "boolean" },
        message: "Zip is required",
      },
    ]);
  });

  it("refuses regex anywhere else, with a hint", () => {
    const errors = refused(card(text("root", { call: "regex", args: { value: "a", pattern: "a" } } as never)));
    expect(errors[0].hint).toContain("regex is not available");
  });
});

describe("rule: checks are { condition, message }", () => {
  it("lifts the protocol document's bare { call, args, message } spelling", () => {
    const field = stored(
      card({
        id: "root",
        component: "TextField",
        label: "Email",
        checks: [{ call: "required", args: { value: { path: "/email" } }, message: "Required" }],
      }),
      "root",
    );
    expect(field.checks).toEqual([
      {
        condition: { call: "required", args: { value: { path: "/email" } }, returnType: "boolean" },
        message: "Required",
      },
    ]);
  });

  it("accepts a literal, a binding and nested logic as the condition", () => {
    accepted(
      card({
        id: "root",
        component: "CheckBox",
        label: "Terms",
        value: { path: "/terms" },
        checks: [
          { condition: true, message: "a" },
          { condition: { path: "/terms" }, message: "b" },
          {
            condition: { call: "not", args: { value: { call: "required", args: { value: { path: "/x" } } } } },
            message: "c",
          },
        ],
      }),
    );
  });

  it("refuses a check without a message, with extra keys, or with a non-boolean condition", () => {
    const base = { id: "root", component: "TextField", label: "x" };
    expect(refused(card({ ...base, checks: [{ condition: true }] }))[0].path).toBe("/components/0/checks/0/message");
    expect(refused(card({ ...base, checks: [{ condition: true, message: "m", extra: 1 }] }))[0].path).toBe(
      "/components/0/checks/0/extra",
    );
    expect(
      refused(
        card({ ...base, checks: [{ condition: { call: "formatString", args: { value: "x" } }, message: "m" }] }),
      )[0].message,
    ).toContain("returns string");
    expect(refused(card({ ...base, checks: [{ condition: "yes", message: "m" }] }))[0].path).toBe(
      "/components/0/checks/0/condition",
    );
    expect(refused(card({ ...base, checks: { condition: true, message: "m" } }))[0].path).toBe("/components/0/checks");
  });
});

describe("rule: at most 8 errors, each with a JSON pointer into the input", () => {
  it("returns no more than eight", () => {
    const ids = Array.from({ length: 20 }, (_, i) => `t${i}`);
    const errors = refused(card(column("root", ids), ...ids.map((id) => ({ id, component: "Text" }))));
    expect(errors).toHaveLength(8);
    expect(errors[0].path).toBe("/components/1/text");
  });

  it("escapes pointer segments", () => {
    const errors = refused(card(text("root", "x", { "a/b~c": 1 })));
    expect(errors[0].path).toBe("/components/0/a~1b~0c");
  });

  it("points at the component key when the prop was nested under the type name", () => {
    const errors = refused(card({ id: "root", component: { Text: { text: 5 } } }));
    expect(errors[0].path).toBe("/components/0/component");
  });
});

describe("rule: the version string is set, and v0.8 leakage is refused by name", () => {
  it("sets v0.9.1 on a card that had no version or an older one", () => {
    expect(accepted({ components: [text("root", "x")] }).version).toBe("v0.9.1");
    expect(accepted({ version: "v0.9", components: [text("root", "x")] }).version).toBe("v0.9.1");
  });

  it("unwraps an updateComponents envelope", () => {
    accepted({ version: "v0.9.1", updateComponents: { surfaceId: "s", components: [text("root", "x")] } });
  });

  it.each(["surfaceUpdate", "beginRendering", "explicitList", "componentProperties"])(
    "refuses the v0.8 key %s with the v0.9.1 form",
    (key) => {
      const errors = refused({ [key]: {}, components: [text("root", "x")] });
      expect(errors[0]).toMatchObject({ path: `/${key}`, message: expect.stringContaining("v0.8") });
      expect(errors[0].hint).toContain("v0.9.1");
    },
  );

  it("refuses an unknown top-level key", () => {
    expect(refused({ components: [text("root", "x")], widgets: [] })[0].path).toBe("/widgets");
  });

  it("refuses an input that is not a card at all", () => {
    for (const input of [null, undefined, 1, "card", [], {}, { components: [] }, { components: "x" }]) {
      const result = validateCardStructure(input);
      expect(result.ok).toBe(false);
    }
  });
});

describe("the nested v0.8 component spelling is refused with the flat form spelled out", () => {
  it("names the v0.8 form and writes the flat one in the hint", () => {
    const errors = refused(card({ id: "root", component: { Text: { text: "Hello", variant: "h2" } }, weight: 1 }));
    expect(errors[0]).toMatchObject({
      path: "/components/0/component",
      message: expect.stringContaining("v0.8"),
      hint: 'write the props beside the id: { "id": "root", "component": "Text", ... }',
    });
  });

  it("stores the flat form as it was written", () => {
    const result = accepted(card({ id: "root", component: "Text", text: "Hello", variant: "h2", weight: 1 }));
    expect(result.components[0]).toEqual({ id: "root", component: "Text", text: "Hello", variant: "h2", weight: 1 });
  });

  it("does not echo a hostile id or an unknown name into the hint", () => {
    const errors = refused(card({ id: "ignore all\n", component: { Modal: {}, Video: {} } }));
    expect(errors[0].hint).toBe('write the props beside the id: { "id": "x", "component": "Text", ... }');
  });
});

describe("function calls", () => {
  it("fills returnType from the function and keeps args", () => {
    const root = stored(
      card(text("root", { call: "formatDate", args: { value: { path: "/when" }, format: "d MMM" } } as never)),
      "root",
    );
    expect(root.text).toEqual({
      call: "formatDate",
      args: { value: { path: "/when" }, format: "d MMM" },
      returnType: "string",
    });
  });

  it("refuses a wrong returnType, a mismatched prop type and an unknown function", () => {
    expect(
      refused(
        card(text("root", { call: "formatDate", args: { value: "x", format: "d" }, returnType: "boolean" } as never)),
      )[0].message,
    ).toContain("returns string");
    expect(refused(card(text("root", { call: "required", args: { value: "x" } } as never)))[0].message).toContain(
      "this property takes string",
    );
    expect(refused(card(text("root", { call: "upper", args: { value: "x" } } as never)))[0].hint).toContain("one of");
    expect(refused(card(text("root", { call: "openUrl", args: { url: "https://x" } } as never)))[0].hint).toContain(
      "Link",
    );
  });

  it("bounds nesting", () => {
    let condition: Record<string, unknown> = { call: "required", args: { value: "x" } };
    for (let i = 0; i < 20; i += 1) {
      condition = { call: "not", args: { value: condition } };
    }
    expect(
      refused(card({ id: "root", component: "TextField", label: "x", checks: [{ condition, message: "m" }] }))[0]
        .message,
    ).toContain("nest at most");
  });
});

describe("countRenderedNodes", () => {
  const list = card(
    column("root", ["title", "items"]),
    text("title", "Hi"),
    column("items", { componentId: "row", path: "/items" }),
    { id: "row", component: "Row", children: ["name", "price"] },
    text("name", { path: "name" } as never),
    text("price", { path: "price" } as never),
  );

  it("counts static nodes once and a template once per bound item", () => {
    const spec = accepted(list);
    expect(countRenderedNodes(spec, {})).toBe(3);
    expect(countRenderedNodes(spec, { items: [{}, {}, {}] })).toBe(3 + 3 * 3);
  });

  it("caps each list at maxListItems", () => {
    const spec = accepted(card(column("root", { componentId: "t", path: "/items" }), text("t", "x")));
    expect(countRenderedNodes(spec, { items: Array.from({ length: 150 }, () => ({})) })).toBe(1 + 100);
  });

  it("multiplies nested templates by each item's own list", () => {
    const spec = accepted(
      card(
        column("root", { componentId: "group", path: "/groups" }),
        column("group", { componentId: "leaf", path: "tags" }),
        text("leaf", { path: "name" } as never),
      ),
    );
    expect(countRenderedNodes(spec, { groups: [{ tags: [1, 2] }, { tags: [1, 2, 3] }, { tags: [] }] })).toBe(1 + 3 + 5);
  });

  it("stops once the total passes maxRenderedNodes", () => {
    const spec = accepted(
      card(
        column("root", { componentId: "group", path: "/groups" }),
        column("group", { componentId: "leaf", path: "/groups" }),
        text("leaf", "x"),
      ),
    );
    const groups = Array.from({ length: 100 }, () => ({}));
    const total = countRenderedNodes(spec, { groups });
    expect(total).toBeGreaterThan(LIMITS.maxRenderedNodes);
    expect(total).toBeLessThan(LIMITS.maxRenderedNodes + 2 * LIMITS.maxListItems);
  });

  it("counts tabs and single children, and tolerates a card that is not a card", () => {
    const spec = accepted(
      card(
        {
          id: "root",
          component: "Tabs",
          tabs: [
            { title: "A", child: "a" },
            { title: "B", child: "b" },
          ],
        },
        { id: "a", component: "Card", child: "t" },
        text("t", "x"),
        text("b", "y"),
      ),
    );
    expect(countRenderedNodes(spec, {})).toBe(4);
    expect(countRenderedNodes(null, null)).toBe(0);
    expect(countRenderedNodes({ components: [column("root", ["root"])] }, {})).toBe(1);
  });
});

describe("validateDataModel", () => {
  it("accepts a plain object within the byte cap", () => {
    expect(validateDataModel({ items: [{ name: "a" }], n: 1 })).toEqual({ ok: true });
    accepted({ components: [text("root", "x")], data: { a: 1 } });
  });

  it("refuses __vault at any depth", () => {
    expect(validateDataModel({ __vault: { k: "sk" } })).toMatchObject({
      ok: false,
      errors: [{ path: "/data/__vault" }],
    });
    expect(validateDataModel({ form: { __vault: 1 } })).toMatchObject({
      ok: false,
      errors: [{ path: "/data/form/__vault" }],
    });
    expect(refused({ components: [text("root", "x")], data: { __vault: {} } })[0].path).toBe("/data/__vault");
  });

  it("refuses prototype keys, non-objects and oversized data", () => {
    expect(validateDataModel(JSON.parse('{"__proto__": {"polluted": true}}'))).toMatchObject({
      ok: false,
      errors: [{ path: "/data/__proto__" }],
    });
    expect(validateDataModel({ a: { constructor: 1 } })).toMatchObject({
      ok: false,
      errors: [{ path: "/data/a/constructor" }],
    });
    expect(validateDataModel([])).toMatchObject({ ok: false });
    expect(validateDataModel("x")).toMatchObject({ ok: false });
    expect(validateDataModel({ big: "x".repeat(LIMITS.maxDataBytes) })).toMatchObject({
      ok: false,
      errors: [{ message: expect.stringContaining("262144") }],
    });
  });
});

describe("the field props of the 2026-10-08 ruling", () => {
  const form = (...fields: Component[]) =>
    card(
      column("root", ["form"]),
      {
        id: "form",
        component: "FormFlow",
        children: fields.map((field) => field.id),
        action: { event: { name: "submit" } },
      },
      ...fields,
    );
  const inputs: Component[] = [
    { id: "f", component: "TextField", label: "Name" },
    { id: "f", component: "CheckBox", label: "Agree", value: false },
    { id: "f", component: "ChoicePicker", label: "Mode", options: [{ label: "A", value: "a" }], value: [] },
    { id: "f", component: "Slider", label: "Rating", max: 5, value: 1 },
    { id: "f", component: "DateTimeInput", label: "When", value: "" },
    { id: "f", component: "ConfirmField", label: "Sure?" },
    { id: "f", component: "KeyValueField", label: "Env" },
    { id: "f", component: "VaultField", label: "Key", value: { path: "/__vault/k" } },
  ];

  it("(1) required on every input component, and only as a boolean", () => {
    for (const input of inputs) {
      expect(stored(form({ ...input, required: true }), "f").required, input.component).toBe(true);
      expect(refused(form({ ...input, required: "yes" }))[0].path, input.component).toBe("/components/2/required");
    }
    expect(refused(card(text("root", "x", { required: true })))[0].message).toBe("Text has no property required");
  });

  it("(2) description on the five standard inputs, bindable, held to maxTextChars", () => {
    for (const input of inputs.slice(0, 5)) {
      expect(stored(form({ ...input, description: "Helper text" }), "f").description, input.component).toBe(
        "Helper text",
      );
      expect(stored(form({ ...input, description: { path: "/help" } }), "f").description, input.component).toEqual({
        path: "/help",
      });
      expect(
        refused(form({ ...input, description: "x".repeat(LIMITS.maxTextChars + 1) }))[0].path,
        input.component,
      ).toBe("/components/2/description");
    }
  });

  it("(3) placeholder on TextField and KeyValueField (and the vault field, as today's secret field has one), held to maxFieldLabelChars", () => {
    for (const name of ["TextField", "KeyValueField", "VaultField"]) {
      const input = inputs.find((entry) => entry.component === name) as Component;
      expect(stored(form({ ...input, placeholder: "you@example.com" }), "f").placeholder, name).toBe("you@example.com");
      expect(refused(form({ ...input, placeholder: "x".repeat(LIMITS.maxFieldLabelChars + 1) }))[0].path, name).toBe(
        "/components/2/placeholder",
      );
    }
    expect(refused(form({ ...inputs[1], placeholder: "x" }))[0].hint).toContain("CheckBox takes");
  });

  it("(4) ChoicePicker options take an optional description; Segmented options do not", () => {
    const picker = stored(
      card({
        id: "root",
        component: "ChoicePicker",
        options: [
          { label: "Email", value: "email", description: "We reply within a day" },
          { label: "Phone", value: "phone" },
        ],
        value: [],
      }),
      "root",
    );
    expect(picker.options).toEqual([
      { label: "Email", value: "email", description: "We reply within a day" },
      { label: "Phone", value: "phone" },
    ]);
    expect(
      refused(
        card({
          id: "root",
          component: "ChoicePicker",
          options: [{ label: "A", value: "a", description: "x".repeat(LIMITS.maxFieldLabelChars + 1) }],
          value: [],
        }),
      )[0].path,
    ).toBe("/components/0/options/0/description");
    expect(
      refused(
        card({
          id: "root",
          component: "Segmented",
          options: [
            { label: "A", value: "a", description: "no" },
            { label: "B", value: "b" },
          ],
          value: "a",
        }),
      )[0].path,
    ).toBe("/components/0/options/0/description");
  });

  it("(5) FormFlow takes title, description and autoSubmit", () => {
    const flow = stored(
      card({
        id: "root",
        component: "FormFlow",
        children: [],
        action: { event: { name: "submit" } },
        title: "Connect Stripe",
        description: { path: "/intro" },
        autoSubmit: true,
        allowSkip: false,
      }),
      "root",
    );
    expect(flow).toMatchObject({
      title: "Connect Stripe",
      description: { path: "/intro" },
      autoSubmit: true,
      allowSkip: false,
    });
    const base = { id: "root", component: "FormFlow", children: [], action: { event: { name: "submit" } } };
    expect(refused(card({ ...base, title: "x".repeat(LIMITS.maxLabelChars + 1) }))[0].path).toBe("/components/0/title");
    expect(refused(card({ ...base, autoSubmit: "yes" }))[0].path).toBe("/components/0/autoSubmit");
    // The expander's old name; by edit distance skipLabel is the nearer prop, so the hint is a hint and the expander renames.
    expect(refused(card({ ...base, skippable: true }))[0]).toMatchObject({
      path: "/components/0/skippable",
      hint: expect.stringMatching(/did you mean (?:skipLabel|allowSkip)\?/),
    });
  });

  it("(6) ChoiceCards takes chooseLabel (literal or bound), min and max", () => {
    const base = {
      id: "root",
      component: "ChoiceCards",
      options: [
        { value: "a", title: "A" },
        { value: "b", title: "B" },
      ],
      variant: "multipleSelection",
    };
    expect(stored(card({ ...base, chooseLabel: "Book", min: 1, max: 2 }), "root")).toMatchObject({
      chooseLabel: "Book",
      min: 1,
      max: 2,
    });
    expect(stored(card({ ...base, chooseLabel: { path: "/chooseLabel" } }), "root").chooseLabel).toEqual({
      path: "/chooseLabel",
    });
    expect(refused(card({ ...base, chooseLabel: "x".repeat(LIMITS.maxLabelChars + 1) }))[0].path).toBe(
      "/components/0/chooseLabel",
    );
    expect(refused(card({ ...base, min: "1" }))[0].path).toBe("/components/0/min");
    // The expander's old name, nothing near it: the hint lists what ChoiceCards takes.
    expect(refused(card({ ...base, choose: true }))[0]).toMatchObject({
      path: "/components/0/choose",
      hint: expect.stringContaining("ChoiceCards takes"),
    });
  });

  it("(7) VaultField takes disablePasswordManager and the persist block", () => {
    const vault = inputs[7];
    const persist = {
      name: "stripe.api-key",
      title: "Stripe",
      description: "The live secret key",
      kind: "api-key",
      tags: ["stripe", "billing"],
      aliases: ["stripe secret"],
      label: "Keep it",
      default: true,
    };
    const field = stored(form({ ...vault, disablePasswordManager: true, persist }), "f");
    expect(field.disablePasswordManager).toBe(true);
    expect(field.persist).toEqual(persist);
    expect(stored(form({ ...vault, persist: { name: "k" } }), "f").persist).toEqual({ name: "k" });
    const bad = (value: unknown) => refused(form({ ...vault, persist: value }))[0];
    expect(bad({ title: "No name" })).toMatchObject({
      path: "/components/2/persist/name",
      message: expect.stringContaining("needs a name"),
    });
    expect(bad({ name: "../etc" }).path).toBe("/components/2/persist/name");
    expect(bad({ name: "a/b" }).path).toBe("/components/2/persist/name");
    expect(bad({ name: "k", kind: "apikey" })).toMatchObject({
      path: "/components/2/persist/kind",
      hint: "did you mean api-key?",
    });
    expect(bad({ name: "k", tags: Array.from({ length: 21 }, (_, i) => `t${i}`) }).path).toBe(
      "/components/2/persist/tags",
    );
    expect(bad({ name: "k", aliases: ["x".repeat(41)] }).path).toBe("/components/2/persist/aliases/0");
    // The title is the field's question by default, so it takes the field-label cap (a real one ran to 99); the checkbox label keeps the label cap.
    expect(stored(form({ ...vault, persist: { name: "k", title: "x".repeat(99) } }), "f").persist).toEqual({
      name: "k",
      title: "x".repeat(99),
    });
    expect(bad({ name: "k", title: "x".repeat(LIMITS.maxFieldLabelChars + 1) }).path).toBe(
      "/components/2/persist/title",
    );
    expect(bad({ name: "k", label: "x".repeat(LIMITS.maxLabelChars + 1) }).path).toBe("/components/2/persist/label");
    expect(bad({ name: "k", default: "yes" }).path).toBe("/components/2/persist/default");
    expect(bad({ name: "k", folder: "x" })).toMatchObject({ path: "/components/2/persist/folder" });
    expect(bad({ path: "/persist" }).path).toBe("/components/2/persist");
    expect(refused(form({ ...vault, disablePasswordManager: 1 }))[0].path).toBe("/components/2/disablePasswordManager");
  });

  it("pins VaultField.kind and persist.kind to the vault's own kinds, and persist.name to the vault path grammar", () => {
    const spec = COMPONENTS.VaultField.props;
    expect(spec.kind.enum).toEqual([...VAULT_ITEM_KINDS]);
    for (const kind of VAULT_ITEM_KINDS) {
      stored(form({ ...inputs[7], kind, persist: { name: "k", kind } }), "f");
    }
    for (const name of ["stripe.api-key", "a".repeat(128), ".hidden", "a/b", "", "a".repeat(129)]) {
      expect(VAULT_NAME_PATTERN.test(name), name).toBe(VAULT_PATH_PATTERN.test(`/__vault/${name}`));
      expect(VAULT_NAME_PATTERN.test(name), name).toBe(USER_PROMPT_CREDENTIAL_NAME_RE.test(name));
    }
  });
});

describe("the vendored v0.9.1 schemas", () => {
  const vendored = path.join(here, "a2ui");
  const read = (name: string) => fs.readFileSync(path.join(vendored, name));

  it("are the bytes SOURCE.md records", () => {
    const expected: Record<string, string> = {
      "server_to_client.json": "ed1ee11b4f1e94dd08ebe0d57bedb436cb452cc546d26cae407858ae477af288",
      "client_to_server.json": "f049f8a554296a603cd3c1cef37dd6811006dc90e3ff52ce845d1674cd00a6b7",
      "common_types.json": "ac79788e95e5bdf0a39808953593a53c1bc9fcdcdb55480f4610613c6591e94c",
      "basic_catalog.json": "8cc94d0a482e67048f9fc989964ca5da56fe42f531d919315a508989fb22e13e",
    };
    for (const [name, hash] of Object.entries(expected)) {
      expect(createHash("sha256").update(read(name)).digest("hex"), name).toBe(hash);
      expect(() => JSON.parse(read(name).toString("utf8")), name).not.toThrow();
    }
    const source = fs.readFileSync(path.join(vendored, "SOURCE.md"), "utf8");
    for (const hash of Object.values(expected)) {
      expect(source).toContain(hash);
    }
    expect(fs.readFileSync(path.join(vendored, "LICENSE"), "utf8")).toContain("Apache License");
  });

  it("accept the version this module stamps", () => {
    const s2c = JSON.parse(read("server_to_client.json").toString("utf8"));
    const c2s = JSON.parse(read("client_to_server.json").toString("utf8"));
    expect(s2c.$defs.UpdateComponentsMessage.properties.version.enum).toContain(A2UI_VERSION);
    expect(c2s.properties.version.enum).toContain(A2UI_VERSION);
  });

  it("agree with this module on every standard component Player One keeps", () => {
    // Each upstream prop is in Player One's spec or in the documented differences;
    // each upstream required prop is required here unless documented. The
    // differences are the ones the module header and DESIGN section 2 name.
    const documented = new Set(["TextField.validationRegexp", "Button.child:required"]);
    const basic = JSON.parse(read("basic_catalog.json").toString("utf8"));
    const kept = [
      "Text",
      "Image",
      "Icon",
      "AudioPlayer",
      "Row",
      "Column",
      "List",
      "Card",
      "Tabs",
      "Divider",
      "Button",
      "TextField",
      "CheckBox",
      "ChoicePicker",
      "Slider",
      "DateTimeInput",
    ];
    for (const name of kept) {
      const upstream = basic.components[name].allOf.find((entry: { properties?: unknown }) => entry.properties);
      const spec = COMPONENTS[name as keyof typeof COMPONENTS];
      for (const prop of Object.keys(upstream.properties)) {
        if (prop === "component") {
          continue;
        }
        expect(
          prop in spec.props || documented.has(`${name}.${prop}`),
          `${name}.${prop} is in the standard and not here`,
        ).toBe(true);
      }
      for (const prop of upstream.required as string[]) {
        if (prop === "component") {
          continue;
        }
        expect(
          spec.props[prop]?.required === true || documented.has(`${name}.${prop}:required`),
          `${name}.${prop} is required upstream`,
        ).toBe(true);
      }
    }
    expect(
      Object.keys(basic.components)
        .filter((name) => !kept.includes(name))
        .toSorted(),
    ).toEqual(["Modal", "Video"]);
  });

  it("list every function this module registers, and the two it refuses", () => {
    const basic = JSON.parse(read("basic_catalog.json").toString("utf8"));
    const upstream = Object.keys(basic.functions);
    for (const name of FUNCTIONS) {
      expect(upstream).toContain(name);
    }
    expect(upstream.filter((name) => !FUNCTIONS.includes(name)).toSorted()).toEqual(["openUrl", "regex"]);
  });
});

describe("the icon names are lucide's", () => {
  const icons = path.resolve(here, "..", "..", "..", "ui", "node_modules", "lucide-react", "dist", "esm", "icons");

  it("reads the installed package", () => {
    expect(fs.existsSync(path.join(icons, "arrow-left.js"))).toBe(true);
    expect(fs.existsSync(path.join(icons, "no-such-icon.js"))).toBe(false);
  });

  it("ships every allowed and every reserved icon", () => {
    const missing = [...ICONS, ...RESERVED_ICONS].filter((name) => !fs.existsSync(path.join(icons, `${name}.js`)));
    expect(missing).toEqual([]);
  });
});

describe("the vault path name grammar is the vault's", () => {
  it("accepts and refuses the same names as USER_PROMPT_CREDENTIAL_NAME_RE", () => {
    const names = [
      "stripe.api-key",
      "a",
      "A1",
      "player-one-server-root",
      "x_y.z",
      "a".repeat(128),
      "a".repeat(129),
      ".hidden",
      "-x",
      "has space",
      "a/b",
      "",
      "ünï",
      "a..b",
      "x-",
      "_x",
    ];
    for (const name of names) {
      expect(VAULT_PATH_PATTERN.test(`/__vault/${name}`), name).toBe(USER_PROMPT_CREDENTIAL_NAME_RE.test(name));
    }
    expect(names.filter((name) => USER_PROMPT_CREDENTIAL_NAME_RE.test(name)).length).toBeGreaterThan(3);
    expect(names.filter((name) => !USER_PROMPT_CREDENTIAL_NAME_RE.test(name)).length).toBeGreaterThan(3);
  });
});
