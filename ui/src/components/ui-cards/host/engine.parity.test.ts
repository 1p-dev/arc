// The lean applier (engine.ts, "The applier") against the engine's own
// `MessageProcessor`, which it replaced to keep the other protocol versions
// out of the cards chunk (planning/ui-cards/lanes/perf.md). Every accepted
// template fixture, and a set of refusals, is run through both: the same
// outcome, the same error code, the same component validation text, and the
// same surfaces afterwards (component types and props, and the data model).
// This is the one file besides engine.ts allowed to import the package
// (eager-graph.test.ts names it): the processor is the reference, never shipped.
import fs from "node:fs";
import path from "node:path";
import { Catalog, type FunctionImplementation } from "@a2ui/web_core/catalog";
import { MessageProcessor, type ProcessableMessage } from "@a2ui/web_core/processing";
import { describe, expect, it } from "vitest";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "./canon";
import { cardMessages, type CardSpec } from "./cardRecord";
import { Engine, type A2uiMessage, type EngineSurface, type ViewApi } from "./engine";
import { VIEWS } from "./registry";

const FIXTURES = path.resolve(__dirname, "../../../../../runtime/src/ui-cards/templates/fixtures");
const CATALOGUE = `${CATALOGUE_ID}@${CATALOGUE_VERSION}`;
const SURFACE = "ui_paritycard000001";

type Snapshot = Record<string, { components: Record<string, { type: string; properties: unknown }>; data: unknown }>;
type Outcome = { ok: boolean; code?: string; message?: string; surfaces: Snapshot };

function snapshot(surfaces: Array<EngineSurface | undefined>): Snapshot {
  const out: Snapshot = {};
  for (const surface of surfaces) {
    if (!surface) continue;
    const components: Snapshot[string]["components"] = {};
    for (const [id, model] of surface.componentsModel.entries) components[id] = { type: model.type, properties: model.properties };
    out[surface.id] = { components, data: surface.dataModel.get("/") };
  }
  return out;
}

const surfaceIds = (messages: unknown[]) =>
  [...new Set(messages.flatMap((m) => Object.values((m ?? {}) as Record<string, { surfaceId?: unknown }>).map((body) => body?.surfaceId)))].filter(
    (id): id is string => typeof id === "string",
  );

function lean(messages: unknown[]): Outcome {
  const engine = new Engine({ catalogueId: CATALOGUE, views: VIEWS, onAction: () => {} });
  const result = engine.process(messages as A2uiMessage[]);
  const surfaces = snapshot(surfaceIds(messages).map((id) => engine.surface(id)));
  // ui/ compiles without strictNullChecks, so only `=== false` narrows the result.
  return result.ok === false ? { ok: false, code: result.error.code, message: result.error.message, surfaces } : { ok: true, surfaces };
}

function reference(messages: unknown[]): Outcome {
  const catalogue = new Catalog<ViewApi, FunctionImplementation>(CATALOGUE, A2UI_VERSION, VIEWS, []);
  const processor = new MessageProcessor<ViewApi>([catalogue], () => {});
  let failure: { code?: string; message?: string } | null = null;
  try {
    processor.processMessages(messages as unknown as ProcessableMessage[]);
  } catch (err) {
    const e = err as { code?: string; message?: string };
    failure = { code: e.code, message: e.message };
  }
  const surfaces = snapshot(surfaceIds(messages).map((id) => processor.getSurface(id)));
  return failure ? { ok: false, ...failure, surfaces } : { ok: true, surfaces };
}

function fixtures(): Array<{ file: string; spec: CardSpec; data: Record<string, unknown> }> {
  return fs
    .readdirSync(FIXTURES)
    .filter((file) => file.endsWith(".json"))
    .sort()
    .map((file) => ({ file, expected: (JSON.parse(fs.readFileSync(path.join(FIXTURES, file), "utf8")) as { expected: { ok: boolean; spec: CardSpec; data: Record<string, unknown> } }).expected }))
    .filter((entry) => entry.expected.ok)
    .map(({ file, expected }) => ({ file, spec: expected.spec, data: expected.data }));
}

const v = A2UI_VERSION;
const create = { version: v, createSurface: { surfaceId: SURFACE, catalogId: CATALOGUE } };
const components = (list: Array<Record<string, unknown>>, surfaceId = SURFACE) => ({ version: v, updateComponents: { surfaceId, components: list } });
const data = (value: unknown, dataPath?: string, surfaceId = SURFACE) => ({ version: v, updateDataModel: { surfaceId, ...(dataPath ? { path: dataPath } : {}), value } });
const column = { id: "root", component: "Column", children: ["t"] };
const text = { id: "t", component: "Text", text: "hello" };

/** Inputs where both must agree; `sameText` where the refusal's wording comes from the same engine code on both sides. */
const CASES: Array<{ name: string; messages: unknown[]; sameText?: boolean }> = [
  { name: "a card, then a data update at a path", messages: [create, components([column, text]), data({ a: 1 }), data("x", "/a")] },
  { name: "a component updated in place, then replaced by another type", messages: [create, components([column, text]), components([{ ...text, text: "again" }]), components([{ id: "t", component: "Badge", text: "now a badge" }])] },
  { name: "an update that names no type keeps the existing one", messages: [create, components([column, text]), components([{ id: "t", text: "typeless" }])] },
  { name: "an unknown type, admitted", messages: [create, components([column, { id: "t", component: "Nope", text: "x" }])] },
  { name: "a literal outside its list", messages: [create, components([column, { id: "t", component: "Icon", name: "not-an-icon" }])], sameText: true },
  { name: "a refused component among good ones changes nothing", messages: [create, components([column, text, { id: "i", component: "Icon", name: "nope" }])], sameText: true },
  { name: "a component with no id", messages: [create, components([column, { component: "Text", text: "x" }])], sameText: true },
  { name: "a new component with no type", messages: [create, components([column, { id: "t", text: "x" }])], sameText: true },
  { name: "a component naming another catalogue", messages: [create, components([column, { ...text, catalogId: "elsewhere" }])] },
  { name: "a component naming this catalogue", messages: [create, components([column, { ...text, catalogId: CATALOGUE }])] },
  { name: "components for a surface never created", messages: [components([column], "missing")], sameText: true },
  { name: "data for a surface never created", messages: [data({}, undefined, "missing")], sameText: true },
  { name: "the same surface created twice", messages: [create, components([column, text]), create], sameText: true },
  { name: "another catalogue", messages: [{ version: v, createSurface: { surfaceId: SURFACE, catalogId: "elsewhere" } }], sameText: true },
  { name: "a surface deleted, then written", messages: [create, { version: v, deleteSurface: { surfaceId: SURFACE } }, data({ a: 1 })], sameText: true },
  { name: "a deleted surface created again", messages: [create, components([column, text]), { version: v, deleteSurface: { surfaceId: SURFACE } }, create] },
  { name: "protocol v1.0", messages: [{ ...create, version: "v1.0" }] },
  { name: "protocol v0.8", messages: [{ ...create, version: "v0.8" }] },
  { name: "protocol v0.9", messages: [{ ...create, version: "v0.9" }, components([column, text])] },
  { name: "no version", messages: [{ createSurface: create.createSurface }] },
  { name: "two actions in one message", messages: [{ ...create, updateDataModel: { surfaceId: SURFACE, value: {} } }] },
  { name: "no action", messages: [{ version: v }] },
  { name: "an unknown key on a message", messages: [{ ...create, extra: true }] },
  { name: "an unknown key in createSurface", messages: [{ version: v, createSurface: { ...create.createSurface, extra: true } }] },
  { name: "createSurface with no catalogue", messages: [{ version: v, createSurface: { surfaceId: SURFACE } }] },
  { name: "an empty component list", messages: [create, components([])] },
  { name: "a surface id that is not a string", messages: [{ version: v, createSurface: { surfaceId: 7, catalogId: CATALOGUE } }] },
  { name: "a malformed third message refuses the batch before anything applies", messages: [create, components([column, text]), { version: v, updateDataModel: { surfaceId: SURFACE, path: 3 } }] },
];

describe("the lean applier matches the engine's MessageProcessor", () => {
  it.each(fixtures())("draws $file to the same surface", ({ spec, data: cardData }) => {
    const messages = cardMessages({ uiId: SURFACE, catalogue: CATALOGUE, spec, data: cardData });
    const ours = lean(messages);
    expect(ours.ok).toBe(true);
    expect(ours).toEqual(reference(messages));
  });

  it.each(CASES)("$name", ({ messages, sameText }) => {
    const ours = lean(messages);
    const theirs = reference(messages);
    expect({ ok: ours.ok, code: ours.code, surfaces: ours.surfaces }).toEqual({ ok: theirs.ok, code: theirs.code, surfaces: theirs.surfaces });
    if (sameText) expect(ours.message).toBe(theirs.message);
  });

  it("covers both outcomes, so agreement is not agreement on nothing", () => {
    const outcomes = CASES.map(({ messages }) => reference(messages).ok);
    expect(outcomes.filter(Boolean).length).toBeGreaterThan(5);
    expect(outcomes.filter((ok) => !ok).length).toBeGreaterThan(15);
  });
});
