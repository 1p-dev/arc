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
import type { CardSpec, LocatedError, ValidateCardStructure } from "./types.js";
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
