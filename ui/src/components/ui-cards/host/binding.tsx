/**
 * The React binding over the engine's node layer, drawing S8 components.
 *
 * Adapted from `@a2ui/react` 0.12.0, `src/v0_9/A2uiSurface.tsx` (Copyright Google LLC,
 * Apache License 2.0, http://www.apache.org/licenses/LICENSE-2.0). What is kept:
 * the resolver-per-surface subscription through `useSyncExternalStore`, the
 * per-node props subscription and the placeholder states. What is dropped: the
 * `GenericBinder` render path, the child index that maps ids back to nodes, the
 * markdown context and the styled basic catalogue.
 *
 * A node's props arrive from the resolver already resolved: a `ResolvedBinding`
 * for every dynamic value (unwrapped here; its setter becomes `onChange` when
 * the prop is `value`), a closure for every action, a node or a list of nodes
 * for every child reference. The component then receives the S8 shape
 * (components/contract.ts): resolved values, rendered children, an action prop
 * as the `{ event }` the card declared, and `onAction(event)`, which runs the
 * engine's closure for that event (the context resolved against the data
 * model at press time) or, for an event the card did not declare, hands it to
 * the host as it is.
 */
import { createContext, memo, useCallback, useContext, useMemo, useSyncExternalStore, type FC, type ReactNode } from "react";
import type { z } from "zod";
import type { CaptureSecret, ComponentProps, Density, OpenLink, UiEvent } from "../components/contract";
import { childrenOnlyControls, isAllowedLinkHref, isAllowedMediaUrl } from "./canon";
import {
  createResolver,
  isNode,
  rawProperties,
  readSignal,
  unwrapBinding,
  watchSignal,
  type EngineNode,
  type EngineSurface,
  type Signal,
  type ViewApi,
} from "./engine";
import { vaultNameOf } from "./vaultName";

/** A catalogue entry the binding can draw: the engine's api plus the component and what its props refer to. */
export type View<S extends z.ZodTypeAny = z.ZodTypeAny> = ViewApi & {
  schema: S;
  /** The component that draws it; absent until its lane merges, and the node draws a diagnostic meanwhile. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  view: FC<ComponentProps<any>> | undefined;
  /** Props that reference other components, and how (from the catalogue's `child` and `children` kinds). */
  refs: ReadonlyMap<string, "single" | "list">;
  /** Record lists whose records reference components (`Tabs.tabs`), and the fields that do (`child`). */
  nested: ReadonlyMap<string, readonly string[]>;
  /** Props that carry an action. */
  actions: ReadonlySet<string>;
  /** Props held to a list of names (icons, tones, variants): a resolved value outside it is dropped at draw time. */
  enums: ReadonlyMap<string, readonly string[]>;
  /** Props holding a URL the canon checks when literal; a bound one is checked here before it is drawn. */
  urls: ReadonlyMap<string, "link" | "media">;
};

/** What the host lends every component (DESIGN.md 3). */
export type HostBindings = {
  onAction: (event: UiEvent) => void;
  readOnly: boolean;
  density: Density;
  live: boolean;
  /** The action that settled the card, or `true` when unknown; absent while it is open (contract.ts). */
  answered?: string | true;
  /** The action on its way while a press is sent (contract.ts). */
  sending?: string;
  /** The context of that press, or of the answer: which of several controls raising its action was pressed (UiSurface.tsx). */
  pressContext?: Record<string, unknown>;
  /** Opens an answered card again, where this chat may (contract.ts), with the fields a deck's Start over clears. */
  reopen?: (values?: Record<string, unknown>) => void;
  captureSecret?: CaptureSecret;
  openLink?: OpenLink;
};

const HostContext = createContext<HostBindings>({ onAction: () => {}, readOnly: true, density: "comfortable", live: false });
export const HostProvider = HostContext.Provider;

const SurfaceContext = createContext<EngineSurface | null>(null);

export function useSurface(): EngineSurface | null {
  return useContext(SurfaceContext);
}

function useSignalValue<T>(signal: Signal<T>): T {
  const subscribe = useCallback((onChange: () => void) => watchSignal(signal, onChange), [signal]);
  const getSnapshot = useCallback(() => readSignal(signal), [signal]);
  return useSyncExternalStore(subscribe, getSnapshot);
}

/** Resolved props with their bindings unwrapped, and the setters of the writable ones. */
function splitProps(raw: Record<string, unknown>) {
  const props: Record<string, unknown> = {};
  const setters = new Map<string, (value: unknown) => void>();
  for (const [key, value] of Object.entries(raw)) {
    const binding = unwrapBinding(value);
    if (binding) {
      props[key] = binding.value;
      if (binding.set) setters.set(key, binding.set);
    } else {
      props[key] = value;
    }
  }
  return { props, setters };
}

/** The data key an absolute `{ path }` binding writes (`/marks` to `marks`), as a press's values are keyed. */
function boundKey(raw: unknown): string | undefined {
  const path = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as { path?: unknown }).path : undefined;
  return typeof path === "string" && path.length > 1 && path.startsWith("/") ? path.slice(1) : undefined;
}

/**
 * Whether this node raises `action` with a declared context that resolves, in its own row, to something other than the
 * press's: a key both name with different values. A node whose context names none of the press's keys is not told apart.
 */
function pressedElsewhere(impl: View, declared: Record<string, unknown> | undefined, action: string, pressContext: Record<string, unknown>, surface: EngineSurface | null, scope: string): boolean {
  for (const name of impl.actions) {
    const event = declaredAction(declared?.[name])?.event;
    if (event?.name !== action || !event.context) continue;
    const mine = resolveContext(event.context, surface, scope) ?? {};
    if (Object.keys(pressContext).some((key) => key in mine && JSON.stringify(mine[key]) !== JSON.stringify(pressContext[key]))) return true;
  }
  return false;
}

/** `{ path }` bindings inside a component-built context, resolved against the data model; a relative path reads from the node's scope. */
function resolveContext(context: Record<string, unknown> | undefined, surface: EngineSurface | null, scope: string): Record<string, unknown> | undefined {
  if (!context || !surface) return context;
  const resolve = (value: unknown, depth: number): unknown => {
    if (!value || typeof value !== "object" || depth > 8) return value;
    if (Array.isArray(value)) return value.map((item) => resolve(item, depth + 1));
    const record = value as Record<string, unknown>;
    if (typeof record.path === "string" && Object.keys(record).length === 1) {
      const path = record.path.startsWith("/") ? record.path : `${scope.replace(/\/$/, "")}/${record.path}`;
      return surface.dataModel.get(path);
    }
    return Object.fromEntries(Object.entries(record).map(([key, inner]) => [key, resolve(inner, depth + 1)]));
  };
  return resolve(context, 0) as Record<string, unknown>;
}

/**
 * A record list with its records' component references drawn and their bound
 * fields unwrapped: the view gets `{ title: "Week 1", child: <rendered> }` for
 * a tab, as it would from a gallery or a test, never an engine node or a
 * binding. The engine's setters for the records' fields are left out.
 */
function drawRecords(value: unknown, keys: readonly string[], draw: (child: unknown) => ReactNode): unknown {
  if (!Array.isArray(value)) return value;
  return value.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    const record: Record<string, unknown> = {};
    for (const [key, field] of Object.entries(item as Record<string, unknown>)) {
      if (typeof field === "function") continue;
      record[key] = keys.includes(key) ? draw(field) : (unwrapBinding(field)?.value ?? field);
    }
    return record;
  });
}

/** Children declared as one component repeated per item (`{ componentId, path }`) rather than a list of ids. */
const isTemplate = (value: unknown): boolean => typeof value === "object" && value !== null && !Array.isArray(value);

/** A component's shape as the card declared it: its type, then its children's shapes (a repeated one once). */
function shapeOf(surface: EngineSurface, id: unknown, depth = 0): string {
  const model = typeof id === "string" && depth < 12 ? surface.componentsModel.get(id) : undefined;
  if (!model) return "";
  const { child, children } = model.properties as { child?: unknown; children?: unknown };
  const kids = Array.isArray(children) ? children : [(children as { componentId?: unknown } | undefined)?.componentId];
  return `${model.type}(${[child, ...kids].map((kid) => shapeOf(surface, kid, depth + 1)).join()})`;
}

/**
 * Whether a Row's or Column's children are items, each opening its one link (DECISIONS 90, components/row-link.ts):
 * one component repeated per item, or two or more written out one by one that are all Cards or all of one shape (the
 * operator's chess-engines card wrote its rows out). Children of different shapes are the parts of one thing.
 */
function itemsOf(surface: EngineSurface | null, children: unknown): boolean {
  if (isTemplate(children)) return true;
  if (!surface || !Array.isArray(children) || children.length < 2) return false;
  const shapes = children.map((id) => shapeOf(surface, id));
  return shapes.every((shape) => shape.startsWith("Card(")) || shapes.every((shape) => shape === shapes[0]);
}

/** One of the card's components as it was declared: its type beside its props. */
function declaredComponent(surface: EngineSurface, id: string) {
  const model = surface.componentsModel.get(id);
  return model ? { ...(model.properties as { child?: unknown; children?: unknown }), component: model.type } : undefined;
}

const isEvent = (value: unknown): value is UiEvent =>
  typeof value === "object" && value !== null && typeof (value as { name?: unknown }).name === "string";

/** The `{ event }` a card declared on an action prop, or nothing when the prop is absent or malformed. */
function declaredAction(raw: unknown): { event: UiEvent } | undefined {
  const event = (raw as { event?: unknown } | undefined)?.event;
  return isEvent(event) ? { event } : undefined;
}

/**
 * Defence in depth at draw time: a value outside its enum (an icon name the
 * canon never allowed), a bound href that is not https, mailto or tel, or a bound
 * picture or sound that is not https, is dropped before the view sees it. The
 * canon refuses the literal forms at validation; this is for what arrives
 * through the data model.
 */
function sanitise(impl: View, props: Record<string, unknown>): Record<string, unknown> {
  const out = { ...props };
  for (const [name, allowed] of impl.enums) {
    const value = out[name];
    if (value !== undefined && !(typeof value === "string" && allowed.includes(value))) out[name] = undefined;
  }
  for (const [name, kind] of impl.urls) {
    const value = out[name];
    if (value === undefined) continue;
    const allowed = kind === "link" ? isAllowedLinkHref(value) : isAllowedMediaUrl(value);
    if (!allowed) out[name] = undefined;
  }
  return out;
}

/**
 * A deck (CardStack) draws its children as cards and reports the chosen one
 * by its key, which for a template child's item is the engine's instance id
 * (`deck-card-[/items/2]`), a list position. The pick a card answers with is
 * that item's `value` (else `id`) in the data model, as the recipes write
 * it, so the agent receives "coogis", never a position; a child that is not
 * an item, or an item with neither, keeps its instance id. A deck that turns
 * over reports its marks as a record keyed by the same instance ids, mapped
 * key by key both ways (DECISIONS 88): the data model and the answer hold
 * `{ manzana: "knew" }`.
 */
function deckPicks(children: unknown, surface: EngineSurface) {
  const nodes = (Array.isArray(children) ? children : []).filter(isNode) as EngineNode[];
  const valueOf = (node: EngineNode): string => {
    for (const key of ["value", "id"]) {
      const value = node.dataPath && node.dataPath !== "/" ? surface.dataModel.get(`${node.dataPath}/${key}`) : undefined;
      if (typeof value === "string" && value) return value;
    }
    return node.instanceId;
  };
  const one = {
    toValue: (instance: unknown): unknown => {
      const node = nodes.find((candidate) => candidate.instanceId === instance);
      return node ? valueOf(node) : instance;
    },
    toInstance: (value: unknown): unknown => {
      if (typeof value !== "string" || !value) return value;
      return nodes.find((candidate) => valueOf(candidate) === value)?.instanceId ?? value;
    },
  };
  /** A record's keys mapped one by one, its values kept; anything else as one. */
  const each = (map: (key: unknown) => unknown) => (value: unknown) =>
    value && typeof value === "object" && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).map(([key, inner]) => [map(key), inner])) : map(value);
  return { toValue: each(one.toValue), toInstance: each(one.toInstance) };
}

const NodeView: FC<{ node: EngineNode }> = memo(function NodeView({ node }) {
  const surface = useContext(SurfaceContext);
  const host = useContext(HostContext);
  const resolved = useSignalValue(node.props);
  const { props, setters } = useMemo(() => splitProps(resolved), [resolved]);
  const renderChild = useCallback((child: unknown): ReactNode => {
    if (Array.isArray(child)) {
      return child.map((item) => (isNode(item) ? <NodeView key={item.instanceId} node={item} /> : null));
    }
    return isNode(child) ? <NodeView key={child.instanceId} node={child} /> : null;
  }, []);

  if (node.state === "unknown-type") {
    return (
      <div role="note" data-ui-cards="unknown">
        Unknown component: {node.type}
      </div>
    );
  }
  if (node.isPlaceholder) {
    return <div data-ui-cards="pending" aria-busy="true" />;
  }
  const impl = node.impl as View | undefined;
  if (!impl) return null;
  if (!impl.view) {
    return (
      <div role="note" data-ui-cards="unavailable">
        {impl.name} is not available yet.
      </div>
    );
  }
  const Impl = impl.view;

  const declared = surface ? rawProperties(surface, node.componentId) : undefined;
  const rendered: Record<string, unknown> = sanitise(impl, props);
  // A vault field captures under the <name> of its declared /__vault/<name> binding; its resolved value carries no path.
  if (impl.name === "VaultField") rendered.vaultName = vaultNameOf(declared?.value);
  // A Row or Column whose children are items (repeated, or written out alike) lets each open its one link (DECISIONS 90).
  if (impl.name === "Row" || impl.name === "Column") rendered.items = itemsOf(surface, declared?.children);
  // A choice whose child is only a link or a button still draws each option's own fields (ChoiceCards.tsx).
  if (impl.name === "ChoiceCards") rendered.controlsOnly = surface !== null && childrenOnlyControls(declared?.children, (id) => declaredComponent(surface, id));
  let children: ReactNode;
  for (const [name] of impl.refs) {
    const drawn = renderChild(props[name]);
    if (name === "children") children = drawn;
    else rendered[name] = drawn;
  }
  for (const [name, keys] of impl.nested) {
    rendered[name] = drawRecords(props[name], keys, renderChild);
  }
  const closures = new Map<UiEvent, () => void>();
  for (const name of impl.actions) {
    const closure = props[name];
    const action = declaredAction(declared?.[name]);
    rendered[name] = action;
    if (action && typeof closure === "function") closures.set(action.event, closure as () => void);
  }
  // The event handed back is the one the card declared: the engine's closure
  // resolves its context against the data model. A component that built its
  // own event (a selection footer, a form submit: the declared context plus
  // what it adds) has its bindings resolved here and goes to the host as it is.
  // A deck's cards are a template child's items: the stack names them by their instance, the pick is the item's own value.
  const picks = impl.name === "CardStack" && surface ? deckPicks(props.children, surface) : null;
  const onAction = (event: UiEvent) => {
    const closure = closures.get(event);
    if (closure) closure();
    else {
      const context = picks && event.context && "value" in event.context ? { ...event.context, value: picks.toValue(event.context.value) } : event.context;
      host.onAction({ name: event.name, context: resolveContext(context, surface, node.dataPath) });
    }
  };
  // Of several controls raising the same action with a declared context (a Shortlist on each row), the press or the
  // answer names one: the others neither spin nor show Done, and leave as every other control does once the card locks.
  const pressed = host.sending ?? (typeof host.answered === "string" ? host.answered : undefined);
  const elsewhere = pressed !== undefined && host.pressContext !== undefined && pressedElsewhere(impl, declared, pressed, host.pressContext, surface, node.dataPath);
  // A component's reopen may name the value its own field opens with (a deck's Start over): keyed as a press's values are.
  const valueKey = boundKey(declared?.value);
  const reopen = host.reopen ? (value?: unknown) => host.reopen!(value !== undefined && valueKey ? { [valueKey]: value } : undefined) : undefined;
  const setValue = setters.get("value");
  const onChange = setValue ? (value: unknown) => setValue(picks ? picks.toValue(value) : value) : undefined;
  if (picks) rendered.value = picks.toInstance(rendered.value);

  return (
    <Impl
      {...rendered}
      id={node.componentId}
      onAction={onAction}
      onChange={onChange}
      readOnly={host.readOnly}
      density={host.density}
      live={host.live}
      answered={elsewhere && host.answered !== undefined ? true : host.answered}
      sending={elsewhere ? undefined : host.sending}
      reopen={reopen}
      captureSecret={host.captureSecret /* secret-scan-ok */}
      openLink={host.openLink}
    >
      {children}
    </Impl>
  );
});

/**
 * Renders one surface. Its resolver is made by the first read, during the first render, so the first commit already
 * draws the card's root: made in the store's subscribe, which React runs in a passive effect, the first commit had no
 * root and drew the empty line, and on a busy page the browser painted it (the card fell from 648 to 77 px for 30 to
 * 130 ms, private-repo/1p/plans/ui-cards/). Subscribing watches it; unsubscribing disposes it, and the next read
 * makes another (React's rehearsal of a remount). A render React throws away before committing leaves its resolver to
 * the surface, which the engine disposes with the card (UiSurface.tsx makes the engine in render the same way).
 */
export const SurfaceView: FC<{ surface: EngineSurface }> = ({ surface }) => {
  const { live } = useContext(HostContext);
  // One box per surface, on purpose: the resolver inside it belongs to that surface.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const box = useMemo(() => ({ resolver: undefined as ReturnType<typeof createResolver> | undefined }), [surface]);
  const resolverOf = useCallback(() => (box.resolver ??= createResolver(surface)), [surface, box]);
  const subscribe = useCallback(
    (onChange: () => void) => {
      const resolver = resolverOf();
      const stop = watchSignal(resolver.rootNode, onChange);
      return () => {
        stop();
        resolver.dispose();
        if (box.resolver === resolver) box.resolver = undefined;
      };
    },
    [resolverOf, box],
  );
  const getSnapshot = useCallback(() => readSignal(resolverOf().rootNode), [resolverOf]);
  const root = useSyncExternalStore(subscribe, getSnapshot);
  // No root (yet): in a chat the card draws nothing rather than a line that comes and goes under the person; a gallery
  // or a preview says so.
  if (!root) return live ? null : <div data-ui-cards="empty">Nothing to show yet.</div>;
  return (
    <SurfaceContext.Provider value={surface}>
      <NodeView node={root} />
    </SurfaceContext.Provider>
  );
};
