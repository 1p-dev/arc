/**
 * The engine adapter: the one module in `ui/` that imports `@a2ui/web_core`.
 *
 * Nothing else in `ui/` may import the package. The versioned subpath
 * (`@a2ui/web_core/v0_9`) and the basic catalogue carry Lit, `@lit/context`,
 * `validate-color` and an `unsafeHTML` markdown directive; the catalogue-agnostic
 * subpaths used here carry none of that. Measured on 0.12.0 by bundling each
 * subpath on its own with esbuild and listing the packages its closure reaches
 * (planning/ui-cards/lanes/spike.md, "Subpath inventory"):
 *
 *   subpath               reaches                                   unsafe idioms
 *   .                     @preact/signals-core, zod, zod-to-json-schema   none (the root index has no Lit either)
 *   ./catalog             zod, zod-to-json-schema                   none   used here
 *   ./state               @preact/signals-core, zod, zod-to-json-schema   none   used here
 *   ./processing          @preact/signals-core, zod, zod-to-json-schema   none   not used (see "The applier")
 *   ./resolution          @preact/signals-core, zod                 none   used here (./rendering is an alias)
 *   ./reactivity          @preact/signals-core                      none   used here
 *   ./validation          @preact/signals-core, zod, zod-to-json-schema   none   used here (PayloadValidator)
 *   ./validating          zod, zod-to-json-schema                   none
 *   ./adapters            zod                                       none
 *   ./rpc                 @preact/signals-core, zod                 none
 *   ./expressions ./events ./semver   nothing                       none
 *   ./errors              nothing                                   none   used here
 *   ./v0_9                + lit, @lit/context, validate-color       unsafeHTML (basic_catalog/directives/markdown.js)   never
 *   ./v0_9/basic_catalog  as ./v0_9                                 unsafeHTML                                          never
 *   ./v0_9/universal      + lit                                     none                                                never
 *   ./v0_8 ./v0_8/basic_catalog ./v1_0 ./v1_0/basic_catalog   zod (+ signals)   none   other protocol versions, unused
 *   ./data/* ./types/* ./styles/*   v0.8 files, no externals                      unused
 *
 * The applier. Cards speak v0.9.1 only, and the four messages a card needs
 * (`createSurface`, `updateComponents`, `updateDataModel`, `deleteSurface`)
 * are applied here straight onto the engine's own `SurfaceModel`, as
 * `MessageProcessor` applies them, with the engine's own `PayloadValidator`
 * checking each component against the catalogue. `MessageProcessor` is not
 * used: its default version-adapter factory is a static import of the v0.8,
 * v0.9 and v1.0 adapters and their message schemas, and it brings the RPC
 * handler and the capabilities generator, about 57 KB minified (16 KB gzip)
 * of the cards chunk that a v0.9.1 card never runs
 * (planning/ui-cards/lanes/perf.md). What the processor did for a v0.9 card
 * and this does too: every message's shape is checked before any is applied,
 * a component is validated before any is applied, an unknown type is admitted
 * (the default strictness: no validation config) and drawn as a diagnostic by
 * the resolver, a refused message changes nothing and is reported. What it did
 * that cards never use and this does not: theme validation (no theme schema),
 * composition constraints (no catalogue entry declares allowed parents or
 * children), topology checks (only with a validation config), renderer
 * function calls and agent RPC.
 *
 * What the package does not export through a Lit-free subpath: the v0.9 zod prop
 * helpers (`dynamicString`, `childList`, `componentId`) and `markChildRef`. They
 * are reproduced below as `prop.*`. The engine recognises a prop's kind by the
 * `REF:` marker in its zod description (generic-binder `getRefDefName`,
 * reference-map `checkDescriptionChildRef`, schema_generator `cleanSchemaNode`),
 * so carrying the same markers keeps the binder, the child-reference map, the
 * generated catalogue schema and `Catalog.fromSchema` in agreement.
 *
 * Wire shape in 0.12.0 (and the official v0.9.1 catalogue JSON): a component is
 * FLAT, `{ id, component: "Text", text: "..." }`; the type name is the string
 * value of `component`, and the props sit beside it. There is no
 * `{ component: { Text: {...} } }` envelope at this version.
 */
import { Catalog, type ComponentApi, type FunctionImplementation } from "@a2ui/web_core/catalog";
import { A2uiStateError, A2uiValidationError } from "@a2ui/web_core/errors";
import {
  NodeResolver,
  ResolvedBinding,
  extractRefFields,
  isComponentNode,
  isWritable,
  scrapeSchemaBehavior,
  type ComponentNode,
} from "@a2ui/web_core/resolution";
import { effect, getValue, peekValue, type Signal } from "@a2ui/web_core/reactivity";
import { ComponentModel, SurfaceModel, type A2uiErrorPayload, type ActionPayload } from "@a2ui/web_core/state";
import { PayloadValidator } from "@a2ui/web_core/validation";
import { z } from "zod";
import { A2UI_VERSION } from "./canon";

export { A2UI_VERSION };

/** A v0.9.1 component as the engine reads it: flat, `component` names the type. */
export type WireComponent = { id: string; component: string; [prop: string]: unknown };

export type A2uiMessage =
  | { version: typeof A2UI_VERSION; createSurface: { surfaceId: string; catalogId: string; theme?: unknown; sendDataModel?: boolean } }
  | { version: typeof A2UI_VERSION; updateComponents: { surfaceId: string; components: WireComponent[] } }
  | { version: typeof A2UI_VERSION; updateDataModel: { surfaceId: string; path?: string; value?: unknown } }
  | { version: typeof A2UI_VERSION; deleteSurface: { surfaceId: string } };

/** A press or other interaction, as the engine hands it over. */
export type UiAction = {
  name: string;
  context: Record<string, unknown>;
  surfaceId: string;
  sourceComponentId: string;
};

/** A refused message or a render-time condition, reported rather than thrown. */
export type UiError = { code: string; message: string; surfaceId?: string };

export type ProcessResult = { ok: true } | { ok: false; error: UiError };

/**
 * A catalogue entry: the engine's `ComponentApi` plus the React view that draws
 * it. The binding (binding.tsx) narrows `view`; the engine only needs `name` and
 * `schema`.
 */
export type ViewApi = ComponentApi & { view: unknown };

export type EngineSurface = SurfaceModel<ViewApi, FunctionImplementation>;
export type EngineNode = ComponentNode<ViewApi>;
export type { Signal };

// Prop schema helpers. The `REF:` markers are the engine's own vocabulary
// (common_types.json#/$defs/<Name>); see the header for who reads them.
const ref = (name: string, text?: string) => `REF:common_types.json#/$defs/${name}${text ? `|${text}` : ""}`;

const dataBinding = z.object({ path: z.string() }).strict().describe(ref("DataBinding"));
const functionCall = z
  .object({
    call: z.string(),
    args: z.record(z.string(), z.unknown()).optional(),
    returnType: z.enum(["string", "number", "boolean", "array", "object", "any", "void"]).optional(),
  })
  .strict()
  .describe(ref("FunctionCall"));
const componentId = (text?: string) => z.string().describe(ref("ComponentId", text));

export const prop = {
  /** A literal string, a `{ path }` binding or a function call. */
  string: (text?: string) => z.union([z.string(), dataBinding, functionCall]).describe(ref("DynamicString", text)),
  number: (text?: string) => z.union([z.number(), dataBinding, functionCall]).describe(ref("DynamicNumber", text)),
  boolean: (text?: string) => z.union([z.boolean(), dataBinding, functionCall]).describe(ref("DynamicBoolean", text)),
  /**
   * A value that comes from the data model (or a function). The engine has no
   * standard def for "bound, never a literal": its nearest, `DynamicValue`,
   * admits literals once the schema has been through `Catalog.fromSchema`
   * (catalogue.test.ts pins the widening), and an unmarked union of the two
   * wire forms comes back wrapped for `oneOf` exclusivity, which the binder
   * then treats as static. So the engine resolves the value and the canon's
   * validator is what refuses a literal here.
   */
  binding: (text?: string) => z.union([dataBinding, functionCall]).describe(ref("DynamicValue", text)),
  /** A literal object or list, a `{ path }` binding or a function call: the canon's bindable `object` props. */
  value: (text?: string) =>
    z.union([z.record(z.string(), z.unknown()), z.array(z.unknown()), dataBinding, functionCall]).describe(ref("DynamicValue", text)),
  /** A static choice; never bound. */
  oneOf: <const T extends readonly [string, ...string[]]>(values: T, text?: string) =>
    text ? z.enum(values).describe(text) : z.enum(values),
  /**
   * A choice that may be bound (the canon's `enum` with `bindable: true`,
   * Badge.tone for a live pill): a literal still held to the list, or a
   * `{ path }` binding or a function call, resolved by the engine as a
   * `DynamicValue`.
   */
  boundOneOf: <const T extends readonly [string, ...string[]]>(values: T, text?: string) =>
    z.union([z.enum(values), dataBinding, functionCall]).describe(ref("DynamicValue", text)),
  /** One child, by component id. */
  child: componentId,
  /** Children: a list of ids, or a template child `{ componentId, path }` over a data list. */
  children: (text?: string) =>
    z
      .union([z.array(componentId()), z.object({ componentId: componentId(), path: z.string() }).strict()])
      .describe(ref("ChildList", text)),
  /** An agent-side event. Function calls are not accepted (DESIGN.md 1). */
  action: (text?: string) =>
    z
      .object({ event: z.object({ name: z.string(), context: z.record(z.string(), z.unknown()).optional() }).strict() })
      .strict()
      .describe(ref("Action", text)),
};

function toUiError(err: unknown): UiError {
  const e = err as { code?: unknown; message?: unknown } | null;
  return {
    code: typeof e?.code === "string" ? e.code : "A2UI_ERROR",
    message: typeof e?.message === "string" ? e.message : String(err),
  };
}

export type EngineOptions = {
  /** Must equal `createSurface.catalogId` of every message. */
  catalogueId: string;
  views: ViewApi[];
  onAction: (action: UiAction) => void;
  onError?: (error: UiError) => void;
};

// The v0.9 message shapes, as the engine's own v0.9 schema states them
// (`v0_9/schema/server-to-client.js`, reachable only through the Lit-bearing
// `./v0_9` subpath): checked for every message before any is applied.
const v09 = z.enum(["v0.9", A2UI_VERSION]);
const surfaceId = z.string();
const messageSchema = z.union([
  z.object({ version: v09, createSurface: z.object({ surfaceId, catalogId: z.string(), theme: z.any().optional(), sendDataModel: z.boolean().optional() }).strict() }).strict(),
  z.object({ version: v09, updateComponents: z.object({ surfaceId, components: z.array(z.record(z.string(), z.any())).min(1) }).strict() }).strict(),
  z.object({ version: v09, updateDataModel: z.object({ surfaceId, path: z.string().optional(), value: z.any().optional() }).strict() }).strict(),
  z.object({ version: v09, deleteSurface: z.object({ surfaceId }).strict() }).strict(),
]);
const MESSAGE_KINDS = ["createSurface", "deleteSurface", "updateComponents", "updateDataModel"] as const;

/** A message's shape, or the refusal the processor would have given it. */
function checkMessage(message: unknown): A2uiMessage {
  if (!message || typeof message !== "object" || Array.isArray(message)) throw new A2uiValidationError("Invalid v0.9 message: expected an object.");
  const present = MESSAGE_KINDS.filter((kind) => kind in message);
  if (present.length !== 1) {
    throw new A2uiValidationError(`Invalid v0.9 message: message must contain exactly one update action: ${MESSAGE_KINDS.join(", ")}.`);
  }
  const result = messageSchema.safeParse(message);
  if (!result.success) {
    const issues = result.error.issues.map((issue) => `${issue.path.join(".") || "root"}: ${issue.message}`).join("; ");
    throw new A2uiValidationError(`Invalid v0.9 message: ${issues}`, result.error);
  }
  return message as A2uiMessage;
}

/** The catalogue a wire component names for itself, if any (the processor reads both spellings). */
const catalogueIdOf = (component: Record<string, unknown>): unknown => component.catalogId ?? component.catalogID;

/**
 * One engine per host: a catalogue of views and the surfaces it holds, each
 * the engine's own `SurfaceModel`. `process` never throws: a refused message
 * comes back as `{ ok: false }`, goes to `onError` too, and changes nothing.
 */
export class Engine {
  readonly catalogue: Catalog<ViewApi, FunctionImplementation>;
  private readonly surfaces = new Map<string, EngineSurface>();
  private readonly validator: PayloadValidator;
  private readonly onAction: (action: ActionPayload) => void;
  private readonly report: (error: UiError) => void;
  private readonly created = new Set<(surface: EngineSurface) => void>();
  private readonly subscriptions: Array<{ unsubscribe(): void }> = [];

  constructor(options: EngineOptions) {
    this.report = options.onError ?? (() => {});
    this.catalogue = new Catalog<ViewApi, FunctionImplementation>(options.catalogueId, A2UI_VERSION, options.views, []);
    // No validation config: the engine's default strictness, an unknown type admitted and drawn as a diagnostic.
    this.validator = new PayloadValidator(this.catalogue);
    this.onAction = (action) =>
      options.onAction({
        name: action.name,
        context: action.context ?? {},
        surfaceId: action.surfaceId,
        sourceComponentId: action.sourceComponentId,
      });
  }

  process(messages: A2uiMessage[]): ProcessResult {
    try {
      // Every message's shape first, so a malformed one refuses the batch before anything changed.
      for (const message of messages.map(checkMessage)) this.apply(message);
      return { ok: true };
    } catch (err) {
      const error = toUiError(err);
      this.report(error);
      return { ok: false, error };
    }
  }

  private apply(message: A2uiMessage): void {
    if ("createSurface" in message) return this.createSurface(message.createSurface);
    if ("updateComponents" in message) return this.updateComponents(message.updateComponents.surfaceId, message.updateComponents.components);
    if ("updateDataModel" in message) {
      const { surfaceId, path, value } = message.updateDataModel;
      this.existing(surfaceId).dataModel.set(path || "/", value);
      return;
    }
    const surface = this.surfaces.get(message.deleteSurface.surfaceId);
    if (!surface) return;
    this.surfaces.delete(surface.id);
    surface.dispose();
  }

  private createSurface({ surfaceId, catalogId, theme, sendDataModel }: { surfaceId: string; catalogId: string; theme?: unknown; sendDataModel?: boolean }): void {
    if (catalogId !== this.catalogue.id) throw new A2uiStateError(`Catalog not found: ${catalogId}`);
    if (this.surfaces.has(surfaceId)) throw new A2uiStateError(`Surface ${surfaceId} already exists.`);
    const surface: EngineSurface = new SurfaceModel<ViewApi, FunctionImplementation>(surfaceId, this.catalogue, undefined, theme as never, sendDataModel ?? false);
    this.surfaces.set(surfaceId, surface);
    surface.onAction.subscribe(this.onAction);
    this.subscriptions.push(
      surface.onError.subscribe((error: A2uiErrorPayload) => {
        this.report({ code: error.code, message: error.message, surfaceId: error.surfaceId ?? surface.id });
      }),
    );
    for (const handler of this.created) handler(surface);
  }

  /** Validates every component against the catalogue, then applies them all: a refused one changes nothing. */
  private updateComponents(surfaceId: string, components: Array<Record<string, unknown>>): void {
    const surface = this.existing(surfaceId);
    for (const component of components) {
      const { id } = component;
      const catalogue = catalogueIdOf(component);
      if (typeof catalogue === "string" && catalogue && catalogue !== this.catalogue.id) {
        throw new A2uiValidationError(`Unknown catalog ID '${catalogue}' for component '${String(id)}'. Available catalogs: ${this.catalogue.id}`);
      }
      this.validator.validateComponent(component, typeof id === "string" ? surface.componentsModel.get(id)?.type : undefined);
    }
    // As the processor applies them: the props are everything beside `id` and `component`.
    for (const { id, component, ...properties } of components) {
      const key = id as string;
      const existing = surface.componentsModel.get(key);
      const type = typeof component === "string" && component ? component : existing?.type;
      if (!type) throw new A2uiValidationError(`Cannot create component ${key} without a type.`);
      if (existing && existing.type === type) {
        existing.properties = properties;
        continue;
      }
      if (existing) surface.componentsModel.removeComponent(key);
      surface.componentsModel.addComponent(new ComponentModel(key, type, properties, this.catalogue));
    }
  }

  private existing(surfaceId: string): EngineSurface {
    const surface = this.surfaces.get(surfaceId);
    if (!surface) throw new A2uiStateError(`Surface not found for message: ${surfaceId}`);
    return surface;
  }

  surface(id: string): EngineSurface | undefined {
    return this.surfaces.get(id);
  }

  onSurfaceCreated(handler: (surface: EngineSurface) => void): () => void {
    this.created.add(handler);
    return () => this.created.delete(handler);
  }

  /** Stops reporting, as the processor's dispose did; the surfaces go with the engine. */
  dispose(): void {
    for (const sub of this.subscriptions.splice(0)) sub.unsubscribe();
    this.created.clear();
  }
}

// The node layer, as the binding consumes it.

export const createResolver = (surface: EngineSurface) =>
  new NodeResolver<ViewApi, FunctionImplementation>(surface, surface.defaultCatalog);

/** Calls `onChange` whenever the signal changes; returns the stop function. */
export const watchSignal = (signal: Signal<unknown>, onChange: () => void): (() => void) =>
  effect(() => {
    getValue(signal);
    onChange();
  });

/** Reads a signal without subscribing. */
export const readSignal = <T,>(signal: Signal<T>): T => peekValue(signal);

export const isNode = (value: unknown): value is EngineNode => isComponentNode(value);

/** A resolved dynamic value in a node's props, with its setter when the path is writable. */
export function unwrapBinding(value: unknown): { value: unknown; set?: (next: unknown) => void } | null {
  if (!(value instanceof ResolvedBinding)) return null;
  const binding = value as ResolvedBinding<unknown>;
  return isWritable(binding) ? { value: binding.value, set: binding.set } : { value: binding.value };
}

// Catalogue introspection, for the parity and spike tests.

/** Rebuilds a catalogue from its generated JSON schema (gate 5). */
export const loadCatalogue = (schema: Record<string, unknown>, protocolVersion = A2UI_VERSION) =>
  Catalog.fromSchema(schema, protocolVersion);

/** How the binder will treat each prop of a component schema. */
export const describeSchema = scrapeSchemaBehavior;

/** Which props of a component schema reference children, and how. */
export const refFields = extractRefFields;

/** A component's properties as the card declared them, before resolution: the action events a view shows (S8). */
export const rawProperties = (surface: EngineSurface, componentId: string): Record<string, unknown> | undefined =>
  surface.componentsModel.componentsMap.get(componentId)?.properties;
