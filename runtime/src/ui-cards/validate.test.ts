/**
 * The validator's three gates in order: the data model rules, the injected
 * structural validator, ajv over the catalogue. The catalogue here is a small
 * local stand-in with the vendored shape (`components` keyed by name, each a
 * flat object with `component` as a const, absolute refs into a common-types
 * schema), enough to prove the ajv wiring, the alias registration and the
 * path translation; the vendored schemas arrive with the canon lane and are
 * wired at boot through this same seam.
 */

import { describe, expect, it, vi } from "vitest";
import { LIMITS as CANON_LIMITS, validateCardStructure, validateDataModel } from "../canon/a2ui-chat-catalogue.mjs";
import { planCardUpdate } from "./build.js";
import { fillRecipe } from "./recipes/fill.js";
import type { Recipe } from "./recipes/index.js";
import type { CardRecord, CardSpec, LocatedError, ValidateCardStructure } from "./types.js";
import { createCardValidator, MAX_LOCATED_ERRORS } from "./validate.js";

const LIMITS = { maxDataBytes: 200 };

const COMMON = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://example.test/spec/v0_9/common_types.json",
  $defs: {
    ComponentCommon: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    DynamicString: {
      anyOf: [{ type: "string" }, { type: "object", properties: { path: { type: "string" } }, required: ["path"] }],
    },
  },
};

const CATALOG = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://example.test/spec/v0_9/catalogs/basic/catalog.json",
  components: {
    Text: {
      type: "object",
      allOf: [
        { $ref: "https://example.test/spec/v0_9/common_types.json#/$defs/ComponentCommon" },
        {
          properties: {
            id: { type: "string" },
            component: { const: "Text" },
            text: { $ref: "https://example.test/spec/v0_9/common_types.json#/$defs/DynamicString" },
            tone: { type: "string", enum: ["muted", "primary"] },
          },
          required: ["component", "text"],
          additionalProperties: false,
        },
      ],
    },
    Column: {
      type: "object",
      allOf: [
        { $ref: "https://example.test/spec/v0_9/common_types.json#/$defs/ComponentCommon" },
        {
          properties: {
            id: { type: "string" },
            component: { const: "Column" },
            children: { type: "array", items: { type: "string" } },
          },
          required: ["component"],
          additionalProperties: false,
        },
      ],
    },
  },
  $defs: { anyComponent: { oneOf: [{ $ref: "#/components/Text" }, { $ref: "#/components/Column" }] } },
};

/** The envelope, with upstream's placeholder ref that resolves to `.../v0_9/catalog.json`. */
const SERVER_TO_CLIENT = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://example.test/spec/v0_9/server_to_client.json",
  type: "object",
  oneOf: [{ $ref: "#/$defs/UpdateComponentsMessage" }],
  $defs: {
    UpdateComponentsMessage: {
      type: "object",
      properties: {
        version: { enum: ["v0.9", "v0.9.1"] },
        updateComponents: {
          type: "object",
          properties: {
            surfaceId: { type: "string" },
            components: { type: "array", minItems: 1, items: { $ref: "catalog.json#/$defs/anyComponent" } },
          },
          required: ["surfaceId", "components"],
          additionalProperties: false,
        },
      },
      required: ["updateComponents", "version"],
      additionalProperties: false,
    },
  },
};

const SCHEMAS = { serverToClient: SERVER_TO_CLIENT, commonTypes: COMMON, catalog: CATALOG };

const passThrough: ValidateCardStructure = (input) => ({
  ok: true,
  card: { ...(input as CardSpec), version: "v0.9.1" },
});

function spec(components: CardSpec["components"]): CardSpec {
  return { components, root: "root" };
}

describe("createCardValidator", () => {
  it("accepts a card the structure validator normalised and the catalogue admits, with its data", () => {
    const validator = createCardValidator({ validateCardStructure: passThrough, limits: LIMITS, schemas: SCHEMAS });
    const result = validator.validate({
      spec: spec([
        { id: "root", component: "Column", children: ["t"] },
        { id: "t", component: "Text", text: { path: "/greeting" }, tone: "muted" },
      ]),
      data: { greeting: "hi" },
    });
    expect(result).toEqual({
      ok: true,
      card: {
        components: [
          { id: "root", component: "Column", children: ["t"] },
          { id: "t", component: "Text", text: { path: "/greeting" }, tone: "muted" },
        ],
        root: "root",
        version: "v0.9.1",
      },
      data: { greeting: "hi" },
    });
  });

  it("refuses data that is not an object, seeds __vault, or is over the byte cap, before touching the spec", () => {
    const structure = vi.fn(passThrough);
    const validator = createCardValidator({ validateCardStructure: structure, limits: LIMITS });

    expect(validator.validate({ spec: spec([]), data: [1] })).toMatchObject({ ok: false, errors: [{ path: "/data" }] });
    expect(validator.validate({ spec: spec([]), data: { __vault: { k: "secret" } } })).toMatchObject({
      ok: false,
      errors: [{ path: "/data/__vault", message: "the data model may not seed __vault" }],
    });
    const big = validator.validate({ spec: spec([]), data: { blob: "x".repeat(400) } });
    expect(big).toMatchObject({
      ok: false,
      errors: [{ path: "/data", message: expect.stringContaining("the limit is 200") }],
    });
    expect(structure).not.toHaveBeenCalled();

    // The control on the same validator: a small object passes to the structure step.
    expect(validator.validate({ spec: spec([]), data: { ok: true } })).toMatchObject({ ok: true });
    expect(structure).toHaveBeenCalledTimes(1);
  });

  it("defers the data model rules to the catalogue's validateDataModel when it is injected", () => {
    const validateDataModel = vi.fn((data: unknown) =>
      (data as { bad?: boolean }).bad
        ? { ok: false as const, errors: [{ path: "/bad", message: "the catalogue said no" }] }
        : { ok: true as const },
    );
    const validator = createCardValidator({ validateCardStructure: passThrough, limits: LIMITS, validateDataModel });
    expect(validator.validate({ spec: spec([]), data: { bad: true } })).toEqual({
      ok: false,
      errors: [{ path: "/data/bad", message: "the catalogue said no" }],
    });
    // The fallback's own rules are not applied beside it: a seeded __vault passes if the catalogue passes it.
    expect(validator.validate({ spec: spec([]), data: { __vault: {} } })).toMatchObject({ ok: true });
    expect(validateDataModel).toHaveBeenCalledTimes(2);
  });

  it("treats absent data as an empty model", () => {
    const validator = createCardValidator({ validateCardStructure: passThrough, limits: LIMITS });
    expect(validator.validate({ spec: spec([]), data: undefined })).toMatchObject({ ok: true, data: {} });
  });

  it("returns the structure validator's located errors unchanged, capped at eight", () => {
    const errors: LocatedError[] = Array.from({ length: 12 }, (_, i) => ({
      path: `/components/${i}`,
      message: `bad ${i}`,
      hint: "fix",
    }));
    const validator = createCardValidator({ validateCardStructure: () => ({ ok: false, errors }), limits: LIMITS });
    const result = validator.validate({ spec: spec([]), data: {} });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors).toHaveLength(MAX_LOCATED_ERRORS);
      expect(result.errors[0]).toEqual({ path: "/components/0", message: "bad 0", hint: "fix" });
    }
  });

  it("locates a catalogue error inside the card, on the component's own branch, not through the oneOf", () => {
    const validator = createCardValidator({ validateCardStructure: passThrough, limits: LIMITS, schemas: SCHEMAS });
    const result = validator.validate({
      spec: spec([
        { id: "root", component: "Column", children: ["t"] },
        { id: "t", component: "Text", text: "hi", colour: "red", tone: "loud" },
      ]),
      data: {},
    });
    expect(result).toEqual({
      ok: false,
      errors: [
        { path: "/components/1", message: 'unknown property "colour"' },
        { path: "/components/1/tone", message: "must be equal to one of the allowed values: muted, primary" },
      ],
    });
  });

  it("refuses a component the catalogue does not know, by its path", () => {
    const validator = createCardValidator({ validateCardStructure: passThrough, limits: LIMITS, schemas: SCHEMAS });
    expect(validator.validate({ spec: spec([{ id: "root", component: "Marquee" }]), data: {} })).toEqual({
      ok: false,
      errors: [{ path: "/components/0/component", message: 'unknown component "Marquee"' }],
    });
  });

  it("checks the envelope through the placeholder ref once every component passed", () => {
    // The control: the same card with the envelope schema absent passes the
    // per-component check alone; with it, an empty list fails the envelope's
    // minItems, which no component check could see.
    const noEnvelope = createCardValidator({
      validateCardStructure: passThrough,
      limits: LIMITS,
      schemas: { commonTypes: COMMON, catalog: CATALOG },
    });
    expect(noEnvelope.validate({ spec: spec([]), data: {} })).toMatchObject({ ok: true });
    const withEnvelope = createCardValidator({ validateCardStructure: passThrough, limits: LIMITS, schemas: SCHEMAS });
    expect(withEnvelope.validate({ spec: spec([]), data: {} })).toMatchObject({
      ok: false,
      errors: [{ path: "/components", message: "must NOT have fewer than 1 items" }],
    });
  });

  it("runs without a schema, on the structure validator alone, until the vendored schema is wired", () => {
    const validator = createCardValidator({ validateCardStructure: passThrough, limits: LIMITS });
    expect(validator.validate({ spec: spec([{ id: "root", component: "Marquee" }]), data: {} })).toMatchObject({
      ok: true,
    });
  });
});

describe("five visuals runtime validation seam (validate.ts, build.ts, recipes/fill.ts)", () => {
  const realValidator = createCardValidator({
    validateCardStructure,
    validateDataModel,
    limits: CANON_LIMITS,
  });

  const makeRecord = (components: CardSpec["components"], data: Record<string, unknown>): CardRecord => ({
    version: "v0.9.1",
    catalogue: "player-one-chat@1",
    uiId: "ui_aaaaaaaaaaaaaaaaaaaa",
    sessionKey: "agent:main:main",
    projectId: null,
    title: "Test",
    spec: { components, root: "root" },
    data,
    finalActions: [],
    wait: false,
    round: 1,
    revision: 1,
    state: "open",
    allowedSenders: null,
    chatPending: false,
    ownerAgentId: "main",
    notes: null,
    createdAt: "2026-12-04T00:00:00Z",
    updatedAt: "2026-12-04T00:00:00Z",
    answeredEntryId: null,
  });

  it("enforces OrgChart, Flow, Chart multi-series/sparkline, Timeline, and Meter in ui_show validator", () => {
    // OrgChart depth > 4 refused in data
    expect(
      realValidator.validate({
        spec: spec([{ id: "root", component: "OrgChart", root: { path: "/org" } }]),
        data: {
          org: {
            title: "L1",
            children: [
              { title: "L2", children: [{ title: "L3", children: [{ title: "L4", children: [{ title: "L5" }] }] }] },
            ],
          },
        },
      }),
    ).toMatchObject({ ok: false, errors: [{ path: "/data/org/children/0/children/0/children/0/children" }] });

    // Flow unknown edge target refused in data
    expect(
      realValidator.validate({
        spec: spec([{ id: "root", component: "Flow", nodes: { path: "/nodes" }, edges: { path: "/edges" } }]),
        data: { nodes: [{ id: "a", label: "A" }], edges: [{ from: "a", to: "missing" }] },
      }),
    ).toMatchObject({ ok: false, errors: [{ path: "/data/edges/0/to" }] });

    // Chart stackedBar negative refused in data
    expect(
      realValidator.validate({
        spec: spec([
          { id: "root", component: "Chart", kind: "stackedBar", series: { path: "/s" }, points: { path: "/p" } },
        ]),
        data: { s: ["A", "B"], p: [{ label: "Q1", values: [10, -2] }] },
      }),
    ).toMatchObject({ ok: false, errors: [{ path: "/data/p/0/values/1" }] });

    // Timeline impossible date refused in data
    expect(
      realValidator.validate({
        spec: spec([{ id: "root", component: "Timeline", rows: { path: "/rows" } }]),
        data: { rows: [{ label: "Task", start: "2026-02-30", end: "2026-03-02" }] },
      }),
    ).toMatchObject({ ok: false, errors: [{ path: "/data/rows/0/start" }] });

    // Meter half-supplied refused in data
    expect(
      realValidator.validate({
        spec: spec([{ id: "root", component: "Meter", value: { path: "/m/value" }, max: { path: "/m/max" } }]),
        data: { m: { value: 50 } },
      }),
    ).toMatchObject({ ok: false, errors: [{ path: "/data/m/max" }] });
  });

  it("enforces bound visual rules in ui_update (planCardUpdate) and locates errors in patches", () => {
    const meterSpec = [{ id: "root", component: "Meter", value: { path: "/m/value" }, max: { path: "/m/max" } }];
    const record = makeRecord(meterSpec, { m: { value: 50, max: 100 } });
    expect(
      planCardUpdate(record, { patches: [{ op: "set", path: "/m/value", value: -10 }] }, { limits: CANON_LIMITS }),
    ).toMatchObject({ ok: false, errors: [{ path: "/patches/0/value" }] });
    // Over-quota update succeeds
    expect(
      planCardUpdate(record, { patches: [{ op: "set", path: "/m/value", value: 120 }] }, { limits: CANON_LIMITS }),
    ).toMatchObject({ ok: true });

    const flowSpec = [{ id: "root", component: "Flow", nodes: { path: "/nodes" }, edges: { path: "/edges" } }];
    const flowRec = makeRecord(flowSpec, {
      nodes: [
        { id: "a", label: "A" },
        { id: "b", label: "B" },
      ],
      edges: [{ from: "a", to: "b" }],
    });
    expect(
      planCardUpdate(flowRec, { patches: [{ op: "set", path: "/edges/0/to", value: "a" }] }, { limits: CANON_LIMITS }),
    ).toMatchObject({ ok: false, errors: [{ path: "/patches/0/value" }] });
  });

  it("supports OrgChart recursive fill, groupedBar null gaps, and sparkline/Meter fills in fillRecipe", () => {
    const groupedRecipe: Recipe = {
      name: "grouped-bars",
      hint: "grouped or 100% stacked bars",
      when: "Comparing series",
      vary: "Fill: data shaped like the sample",
      title: "Revenue",
      components: [
        { id: "root", component: "Column", children: ["c"] },
        { id: "c", component: "Chart", kind: "groupedBar", series: { path: "/series" }, points: { path: "/points" } },
      ],
      data: {
        series: ["Direct", "Partner"],
        points: [{ label: "Q1", values: [10, 20] }],
      },
    };
    expect(
      fillRecipe(groupedRecipe, {
        data: { series: ["Direct", "Partner"], points: [{ label: "Q1", values: [10, null] }] },
      }),
    ).toMatchObject({ ok: true });

    const orgRecipe: Recipe = {
      name: "org-chart",
      hint: "hierarchy, org chart",
      when: "Org chart",
      vary: "Fill: data shaped like the sample",
      title: "Team",
      components: [
        { id: "root", component: "Column", children: ["o"] },
        { id: "o", component: "OrgChart", root: { path: "/org" } },
      ],
      data: { org: { title: "CEO", children: [{ title: "VP" }] } },
    };
    // 4-level fill passes even when sample is 2 levels
    expect(
      fillRecipe(orgRecipe, {
        data: {
          org: {
            title: "CEO",
            children: [{ title: "VP", children: [{ title: "Dir", children: [{ title: "Lead" }] }] }],
          },
        },
      }),
    ).toMatchObject({ ok: true });
    // 5-level fill refused by orgChartInData
    expect(
      fillRecipe(orgRecipe, {
        data: {
          org: {
            title: "CEO",
            children: [
              {
                title: "VP",
                children: [{ title: "Dir", children: [{ title: "Lead", children: [{ title: "IC" }] }] }],
              },
            ],
          },
        },
      }),
    ).toMatchObject({ ok: false, errors: [{ path: "/data/org/children/0/children/0/children/0/children" }] });

    const metricRecipe: Recipe = {
      name: "metric-tiles",
      hint: "KPIs with sparklines or quotas",
      when: "KPIs",
      vary: "Fill: data shaped like the sample",
      title: "Metrics",
      components: [
        { id: "root", component: "Grid", children: { componentId: "tile", path: "/stats" } },
        { id: "tile", component: "Card", child: "body" },
        { id: "body", component: "Column", children: ["spark", "meter"] },
        {
          id: "spark",
          component: "Chart",
          kind: "sparkline",
          points: { path: "sparkline" },
          tone: { path: "sparkTone" },
        },
        { id: "meter", component: "Meter", value: { path: "meter/value" }, max: { path: "meter/max" } },
      ],
      data: {
        stats: [{ sparkline: [1, 2, 3], sparkTone: "success" }, { meter: { value: 11.8, max: 10 } }],
      },
    };
    // Accepts both plain number[] and { label, value }[] sparklines and optional paired meter omit
    expect(
      fillRecipe(metricRecipe, {
        data: {
          stats: [
            {
              sparkline: [
                { label: "Mon", value: 1 },
                { label: "Tue", value: 2 },
              ],
              sparkTone: "info",
            },
            { meter: { value: 12, max: 10 } },
          ],
        },
      }),
    ).toMatchObject({ ok: true });
  });
});
