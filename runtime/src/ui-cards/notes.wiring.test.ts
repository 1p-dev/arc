/**
 * A button that asks for notes (`Button.notes`, operator 2026-11-07, the email card's "Suggest changes"): what is
 * written in the notes is no change for the button's `changedLabel` or the press's stamp, and with no other field
 * changed the press needs the notes written. The canon holds the prop, and the door refuses a press that breaks it,
 * whatever the browser did.
 */

import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import {
  COMPONENTS,
  LIMITS,
  missingNotes,
  readNotesFields,
  validateCardStructure,
  validateDataModel,
} from "../canon/a2ui-chat-catalogue.mjs";
import { migration } from "../migrations/2026-10-07-ui-instances.js";
import { migratePlayerOneDb } from "../player-one-db/schema.js";
import { createUiResponseAcceptor, type UiResponseAcceptor } from "./accept.js";
import { createCardBuilder } from "./build.js";
import { createUiInstancesStore } from "./store.js";

const SESSION = "agent:main:main";
const UI_ID = "ui_abcdefghijklmnopqrst";

type Component = Record<string, unknown>;

const components = (revise: Component = {}, extra: Component[] = []): Component[] => [
  {
    id: "root",
    component: "Column",
    children: ["to", "body", "notes", "actions", ...extra.map((c) => c.id as string)],
  },
  { id: "to", component: "TextField", label: "To", value: { path: "/to" } },
  { id: "body", component: "TextField", label: "Message", variant: "longText", value: { path: "/body" } },
  {
    id: "notes",
    component: "TextField",
    label: "Notes",
    labelStyle: "hidden",
    variant: "longText",
    value: { path: "/notes" },
  },
  { id: "actions", component: "Row", children: ["revise", "send"] },
  {
    id: "revise",
    component: "Button",
    label: "Suggest changes",
    changedLabel: "Review changes",
    notes: "/notes",
    action: { event: { name: "revise" } },
    ...revise,
  },
  { id: "send", component: "Button", label: "Send", action: { event: { name: "send" } } },
  ...extra,
];
const DATA = { to: "frank@example.com", body: "Hi Frank", notes: "" };

describe("Button.notes in the canon", () => {
  it("is a literal path, read per action", () => {
    expect(COMPONENTS.Button.props.notes?.kind).toBe("string");
    expect(COMPONENTS.Button.props.notes?.bindable).toBeUndefined();
    const result = validateCardStructure({ components: components(), data: DATA });
    expect(result.ok).toBe(true);
    expect([...readNotesFields(result.ok ? result.card.components : [])]).toEqual([["revise", "/notes"]]);
  });

  it("refuses a path no TextField of the card binds, a display's, a bound one, and two for one action", () => {
    for (const notes of ["/nothing", "notes", "/heading", { path: "/notes" }]) {
      const input = {
        components: components({ notes }, [{ id: "heading", component: "Text", text: { path: "/heading" } }]),
        data: DATA,
      };
      const result = validateCardStructure(input);
      expect(result.ok, JSON.stringify(notes)).toBe(false);
      expect(result.ok ? [] : result.errors.map((error) => error.path), JSON.stringify(notes)).toContain(
        "/components/5/notes",
      );
    }
    const twice = components({}, [
      { id: "other-notes", component: "TextField", label: "More", value: { path: "/more" } },
      { id: "revise-too", component: "Button", label: "Again", notes: "/more", action: { event: { name: "revise" } } },
    ]);
    const result = validateCardStructure({ components: twice, data: DATA });
    expect(result.ok ? [] : result.errors).toEqual([
      expect.objectContaining({ path: "/components/8/notes", message: expect.stringContaining("one notes field") }),
    ]);
  });

  it("asks for the notes only when nothing else changed", () => {
    const spec = components();
    expect(missingNotes(spec, DATA, "revise", { to: "frank@example.com", body: "Hi Frank", notes: "" })).toBe("notes");
    expect(missingNotes(spec, DATA, "revise", { to: "frank@example.com", body: "Hi Frank", notes: "  " })).toBe(
      "notes",
    );
    expect(
      missingNotes(spec, DATA, "revise", { to: "frank@example.com", body: "Hi Frank", notes: "Shorter" }),
    ).toBeNull();
    expect(
      missingNotes(spec, DATA, "revise", { to: "frank@example.com", body: "Hi Frank, see attached", notes: "" }),
    ).toBeNull();
    expect(missingNotes(spec, DATA, "send", { to: "frank@example.com", body: "Hi Frank", notes: "" })).toBeNull();
  });
});

describe("a press on a button that asks for notes, at the door", () => {
  let accept: UiResponseAcceptor;
  beforeEach(() => {
    const db = new DatabaseSync(":memory:");
    migratePlayerOneDb(db);
    migration.run({ db, log: { info() {}, warn() {} } });
    const store = createUiInstancesStore({ db, now: () => 0 });
    accept = createUiResponseAcceptor({ store, now: () => 0, limits: LIMITS });
    const built = createCardBuilder({
      validate: validateCardStructure,
      validateDataModel,
      limits: LIMITS,
      catalogue: "player-one-chat@1",
    }).build(
      { title: "Email to Frank", finalActions: ["send", "revise"], components: components(), data: DATA },
      { sessionKey: SESSION },
      { uiId: UI_ID, at: "t0" },
    );
    if (!built.ok) {
      throw new Error(JSON.stringify(built.errors));
    }
    store.create(built.record);
  });
  const press = (values: Record<string, unknown>, key = "press-1") =>
    accept({
      uiResponse: { uiId: UI_ID, round: 1, revision: 1, action: "revise", values, idempotencyKey: key },
      sessionKey: SESSION,
      operatorConnection: true,
      transcriptPath: "/tmp/main.jsonl",
    });

  it("refuses a revise with nothing changed and no notes", () => {
    expect(press({ to: "frank@example.com", body: "Hi Frank", notes: "" })).toMatchObject({
      ok: false,
      reason: "invalid_values",
      details: { path: "/values/notes" },
    });
  });

  it("takes notes alone, stamped as no change of the card's", () => {
    const result = press({ to: "frank@example.com", body: "Hi Frank", notes: "Make it shorter" });
    expect(result.ok).toBe(true);
    expect(result.ok ? result.stamp.changed : "refused").toBeUndefined();
  });

  it("takes a changed field with no notes, stamped changed", () => {
    const result = press({ to: "frank@example.com", body: "Hi Frank, numbers attached", notes: "" });
    expect(result.ok).toBe(true);
    expect(result.ok ? result.stamp.changed : "refused").toBe(true);
  });
});
