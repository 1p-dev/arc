import { createRequire } from "node:module";
import type { ErrorObject, ValidateFunction } from "ajv";
import {
  A2UI_VERSION,
  checkBoundLists,
  checkFilesStartKept,
  checkRenderedNodes,
  checkUnpickedQuestions,
} from "../canon/a2ui-chat-catalogue.mjs";
import { checkCardFiles } from "./file-chips-check.js";
import { checkCardMedia } from "./media.js";
import type { CardLimits, CardSpec, LocatedError, ValidateCardStructure } from "./types.js";

/**
 * The card validator the `ui_show` tool runs (lane doors, slice 1a): the data
 * model rules, the catalogue's structural validator (seam S1, injected), and
 * ajv over the vendored A2UI v0.9.1 schemas (`runtime/src/canon/a2ui/`, the
 * canon lane's; boot hands the parsed JSON in).
 *
 * The vendored `server_to_client.json` keeps upstream's placeholder
 * `$ref: "catalog.json#/..."`, which resolves against its `$id` to
 * `.../v0_9/catalog.json`; `basic_catalog.json` carries its own `$id` under
 * `catalogs/basic/`. So the catalogue is registered twice: under its own id,
 * and under the alias the placeholder names. The `$id` values read `v0_9`
 * and the version enum accepts both `v0.9` and `v0.9.1`.
 *
 * Each component is validated against its own branch of the catalogue
 * (`#/components/<Name>`), not through the eighteen-way `oneOf` of
 * `anyComponent`: a `oneOf` failure reports every branch's errors, and the
 * agent needs the one that matters, at the path that matters. The message
 * envelope (`{ version, updateComponents }`) is checked afterwards, only once
 * every component passed. Errors are translated into the card
 * (`/components/3/tone`), capped at eight, never thrown.
 *
 * The data model rules are the catalogue's (`validateDataModel`: the byte cap
 * and the `__vault` seeding rule). When boot injects it, it is the one owner;
 * the fallback here, for tests that inject no catalogue, states the same two
 * rules against the injected limits.
 *
 * Every list the card reads from the data is held to the cap of the component
 * reading it (the canon's `checkBoundLists`, imported as the media check is):
 * a ChoiceCards' options bound to a list of 17 are refused at `/data/items`
 * with the count, the cap and what to do instead, where the view used to draw
 * twelve and say nothing (steering round 32).
 */

export const MAX_LOCATED_ERRORS = 8;
export const VAULT_DATA_KEY = "__vault";
export const SURFACE_ID = "chat";

type JsonSchema = Record<string, unknown> & { $id?: string };

export type A2uiSchemas = {
  /** `server_to_client.json`, parsed: the message envelope. */
  serverToClient?: JsonSchema;
  /** `common_types.json`, parsed: what the catalogue's components reference. */
  commonTypes?: JsonSchema;
  /** `basic_catalog.json`, parsed: the components, keyed under `components`. */
  catalog?: JsonSchema;
};

export type ValidateDataModel = (data: unknown) => { ok: true } | { ok: false; errors: LocatedError[] };

export type CardValidator = {
  validate(input: { spec: unknown; data: unknown }): ValidatedCard | { ok: false; errors: LocatedError[] };
};

export type ValidatedCard = {
  ok: true;
  card: CardSpec;
  data: Record<string, unknown>;
};

type AjvLike = {
  compile: (schema: unknown) => ValidateFunction;
  addSchema: (schema: unknown, key?: string) => unknown;
  getSchema: (keyRef: string) => ValidateFunction | undefined;
};

const require = createRequire(import.meta.url);

function makeAjv(): AjvLike {
  const loaded = require("ajv/dist/2020.js") as
    | { default?: new (opts?: object) => AjvLike }
    | (new (opts?: object) => AjvLike);
  const Ctor =
    typeof loaded === "function"
      ? loaded
      : ((loaded as { default?: new (opts?: object) => AjvLike }).default as new (opts?: object) => AjvLike);
  return new Ctor({ allErrors: true, strict: false, allowUnionTypes: true });
}

/** `https://a2ui.org/specification/v0_9/server_to_client.json` -> `https://a2ui.org/specification/v0_9/catalog.json`. */
function catalogAliasFor(schemas: A2uiSchemas): string | undefined {
  const base = schemas.serverToClient?.$id ?? schemas.commonTypes?.$id;
  if (!base) {
    return undefined;
  }
  try {
    return new URL("catalog.json", base).toString();
  } catch {
    return undefined;
  }
}

type Compiled = {
  component: (name: string) => ValidateFunction | undefined;
  envelope: ValidateFunction | null;
  catalogNames: Set<string> | null;
};

function compileSchemas(schemas: A2uiSchemas): Compiled {
  const ajv = makeAjv();
  if (schemas.commonTypes) {
    ajv.addSchema(schemas.commonTypes);
  }
  const catalog = schemas.catalog;
  let catalogId: string | undefined;
  if (catalog) {
    catalogId = typeof catalog.$id === "string" ? catalog.$id : "catalog.json";
    ajv.addSchema(catalog, catalogId);
    const alias = catalogAliasFor(schemas);
    if (alias && alias !== catalogId) {
      ajv.addSchema({ ...catalog, $id: alias });
    }
  }
  const components =
    catalog && typeof catalog.components === "object" && catalog.components
      ? (catalog.components as Record<string, unknown>)
      : null;
  const perComponent = new Map<string, ValidateFunction | undefined>();
  return {
    component: (name) => {
      if (!catalogId || !components || !Object.prototype.hasOwnProperty.call(components, name)) {
        return undefined;
      }
      if (!perComponent.has(name)) {
        perComponent.set(name, ajv.getSchema(`${catalogId}#/components/${name}`));
      }
      return perComponent.get(name);
    },
    envelope: schemas.serverToClient ? ajv.compile(schemas.serverToClient) : null,
    catalogNames: components ? new Set(Object.keys(components)) : null,
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** At most eight, each (path, message) once: a `oneOf` inside a prop repeats its leaf errors per branch. */
function take(errors: LocatedError[]): { ok: false; errors: LocatedError[] } {
  const seen = new Set<string>();
  const unique = errors.filter((error) => {
    const key = `${error.path}\u0000${error.message}`;
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
  return { ok: false, errors: unique.slice(0, MAX_LOCATED_ERRORS) };
}

function describeAjvError(error: ErrorObject): string {
  const message = error.message ?? "does not match the A2UI schema";
  if (error.keyword === "additionalProperties" || error.keyword === "unevaluatedProperties") {
    const params = error.params as { additionalProperty?: string; unevaluatedProperty?: string };
    const extra = params.additionalProperty ?? params.unevaluatedProperty;
    return extra ? `unknown property "${extra}"` : message;
  }
  if (error.keyword === "enum") {
    const allowed = (error.params as { allowedValues?: unknown[] }).allowedValues;
    return Array.isArray(allowed) ? `${message}: ${allowed.map(String).join(", ")}` : message;
  }
  return message;
}

function fallbackDataModel(limits: Pick<CardLimits, "maxDataBytes">): ValidateDataModel {
  return (data) => {
    if (!isPlainObject(data)) {
      return {
        ok: false,
        errors: [
          {
            path: "/data",
            message: "data must be an object",
            hint: "Pass the data model as a JSON object of named values.",
          },
        ],
      };
    }
    if (Object.prototype.hasOwnProperty.call(data, VAULT_DATA_KEY)) {
      return {
        ok: false,
        errors: [
          {
            path: `/data/${VAULT_DATA_KEY}`,
            message: "the data model may not seed __vault",
            hint: "Secrets are captured by a VaultField at answer time; never put them in data.",
          },
        ],
      };
    }
    const bytes = Buffer.byteLength(JSON.stringify(data), "utf8");
    if (bytes > limits.maxDataBytes) {
      return {
        ok: false,
        errors: [
          {
            path: "/data",
            message: `data is ${bytes} bytes; the limit is ${limits.maxDataBytes}`,
            hint: "Send less data: fewer list items or shorter text.",
          },
        ],
      };
    }
    return { ok: true };
  };
}

export function createCardValidator(params: {
  validateCardStructure: ValidateCardStructure;
  limits: Pick<CardLimits, "maxDataBytes">;
  /** The catalogue's data model rules (seam S1, additive). The fallback restates them when absent. */
  validateDataModel?: ValidateDataModel;
  schemas?: A2uiSchemas;
}): CardValidator {
  const validateDataModel = params.validateDataModel ?? fallbackDataModel(params.limits);
  let compiled: Compiled | null | undefined;
  const schemaCheck = (): Compiled | null => {
    if (compiled !== undefined) {
      return compiled;
    }
    compiled =
      params.schemas && (params.schemas.catalog || params.schemas.serverToClient)
        ? compileSchemas(params.schemas)
        : null;
    return compiled;
  };

  return {
    validate({ spec, data }) {
      const dataModel: Record<string, unknown> = isPlainObject(data) ? data : {};
      if (data !== undefined && data !== null) {
        const checked = validateDataModel(data);
        if (!checked.ok) {
          return take(
            checked.errors.map((error) => ({
              ...error,
              path: error.path.startsWith("/data") ? error.path : `/data${error.path}`,
            })),
          );
        }
      }

      const structure = params.validateCardStructure(spec);
      if (!structure.ok) {
        return take(structure.errors);
      }
      const card = structure.card;

      const check = schemaCheck();
      if (check) {
        const errors: LocatedError[] = [];
        card.components.forEach((component, index) => {
          if (errors.length >= MAX_LOCATED_ERRORS) {
            return;
          }
          const name = typeof component.component === "string" ? component.component : "";
          const validateComponent = check.component(name);
          if (!validateComponent) {
            if (check.catalogNames) {
              errors.push({ path: `/components/${index}/component`, message: `unknown component "${name}"` });
            }
            return;
          }
          if (validateComponent(component)) {
            return;
          }
          for (const error of validateComponent.errors ?? []) {
            errors.push({ path: `/components/${index}${error.instancePath}`, message: describeAjvError(error) });
            if (errors.length >= MAX_LOCATED_ERRORS) {
              break;
            }
          }
        });
        if (errors.length > 0) {
          return take(errors);
        }
        if (check.envelope) {
          const message = {
            version: card.version ?? A2UI_VERSION,
            updateComponents: { surfaceId: SURFACE_ID, components: card.components },
          };
          if (!check.envelope(message)) {
            const leaf = (check.envelope.errors ?? []).filter(
              (error) => error.keyword !== "oneOf" && error.keyword !== "anyOf",
            );
            // The envelope is a oneOf over message kinds; its own summary line
            // says nothing the leaf errors do not, so it is kept only alone.
            for (const error of leaf.length > 0 ? leaf : (check.envelope.errors ?? [])) {
              const inner = error.instancePath.replace(/^\/updateComponents/, "");
              errors.push({ path: inner || "/", message: describeAjvError(error) });
              if (errors.length >= MAX_LOCATED_ERRORS) {
                break;
              }
            }
            return take(errors);
          }
        }
      }
      // Every list and bound structured visual the card reads (Table, Chart, OrgChart, Flow, Timeline, Meter, and
      // capped lists), against the canon's one rule (`checkBoundLists` invokes `chartInData`, `orgChartInData`,
      // `flowInData`, `timelineInData` and `meterInData`).
      const lists = checkBoundLists(card, dataModel);
      if (!lists.ok) {
        return take(lists.errors);
      }
      // The drawn-node cap, once those lists are expanded: a card past it was stored, and the media check below, which
      // walks the drawn card up to the cap, passed what lay beyond it unread (a 100-card flip deck's back pictures).
      const nodes = checkRenderedNodes(card, dataModel);
      if (!nodes.ok) {
        return take(nodes.errors);
      }
      // A question starts unpicked (DECISIONS 88): the structure is validated without its data, so the door holds the
      // data to the canon's rule here; `ui_update` may still set the pick.
      const unpicked = checkUnpickedQuestions(card, dataModel);
      if (!unpicked.ok) {
        return take(unpicked.errors);
      }
      // A list of files starts with every file kept: the person takes files off, so one left out was never seen.
      const kept = checkFilesStartKept(card, dataModel);
      if (!kept.ok) {
        return take(kept.errors);
      }
      // Every picture and sound the card can draw (seam S10, the media lane's).
      const media = checkCardMedia(card, dataModel);
      if (!media.ok) {
        return take(media.errors);
      }
      // Every path a list of files offers, under the rule a workspace picture's path is held to.
      const files = checkCardFiles(card, dataModel);
      if (!files.ok) {
        return take(files.errors);
      }
      return { ok: true, card, data: dataModel };
    },
  };
}
