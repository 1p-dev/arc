/**
 * A minimal React binding over the engine's node layer.
 *
 * Adapted from `@a2ui/react` 0.12.0, `src/v0_9/A2uiSurface.tsx` (Copyright Google LLC,
 * Apache License 2.0, http://www.apache.org/licenses/LICENSE-2.0). What is kept:
 * the resolver-per-surface subscription through `useSyncExternalStore`, the
 * per-node props subscription and the placeholder states. What is dropped: the
 * `GenericBinder` render path, the child index that maps ids back to nodes, the
 * markdown context and the styled basic catalogue. A view here receives resolved
 * props and the child nodes themselves; it never looks a child up by id.
 *
 * Props arrive from the resolver already resolved: a `ResolvedBinding` for every
 * dynamic value (unwrapped here, with `set` for a writable path), a closure for
 * every action, a node or a list of nodes for every child reference. Nested
 * objects are passed through as they are; none of the spike views need them.
 */
import { createContext, memo, useCallback, useContext, useMemo, useSyncExternalStore, type FC, type ReactNode } from "react";
import type { z } from "zod";
import {
  createResolver,
  isNode,
  readSignal,
  unwrapBinding,
  watchSignal,
  type EngineNode,
  type EngineSurface,
  type Signal,
  type ViewApi,
} from "./engine";

/** Whether any member of the union `T` declares the key `K` (ui/ compiles without strict null checks, so zod infers every key optional). */
type HasKey<T, K extends string> = T extends unknown ? (K extends keyof T ? true : false) : never;
/** Drops the `{ path }` and `{ call }` wire forms from a dynamic prop's type. */
type DropDynamic<T> = T extends unknown ? (true extends HasKey<T, "path"> | HasKey<T, "call"> ? never : T) : never;

/** A prop as a view sees it: actions are closures, child lists are nodes, bindings are values. */
type Resolve<T> = true extends HasKey<NonNullable<T>, "event">
  ? (() => void) | Extract<T, undefined>
  : true extends HasKey<NonNullable<T>, "componentId">
    ? EngineNode[] | Extract<T, undefined>
    : DropDynamic<T>;

export type Resolved<T> = { [K in keyof T]: Resolve<T[K]> };

export type ViewProps<P> = {
  props: P;
  /** Writes a value back to the data model through the prop's binding; a no-op for a literal. */
  set: (name: keyof P & string, value: unknown) => void;
  node: EngineNode;
  /** Renders a child node, a list of child nodes, or nothing. */
  renderChild: (child: unknown) => ReactNode;
};

export type View<S extends z.ZodTypeAny = z.ZodTypeAny> = ViewApi & {
  schema: S;
  view: FC<ViewProps<Resolved<z.infer<S>>>>;
};

export function defineView<S extends z.ZodTypeAny>(name: string, schema: S, view: FC<ViewProps<Resolved<z.infer<S>>>>): View<S> {
  return { name, schema, view };
}

const SurfaceContext = createContext<EngineSurface | null>(null);

export function useSurface(): EngineSurface | null {
  return useContext(SurfaceContext);
}

function useSignalValue<T>(signal: Signal<T>): T {
  const subscribe = useCallback((onChange: () => void) => watchSignal(signal, onChange), [signal]);
  const getSnapshot = useCallback(() => readSignal(signal), [signal]);
  return useSyncExternalStore(subscribe, getSnapshot);
}

function toViewProps(raw: Record<string, unknown>) {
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
  const set = (name: string, value: unknown) => setters.get(name)?.(value);
  return { props, set };
}

const NodeView: FC<{ node: EngineNode }> = memo(function NodeView({ node }) {
  const resolved = useSignalValue(node.props);
  const { props, set } = useMemo(() => toViewProps(resolved), [resolved]);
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
  if (!impl?.view) return null;
  const Impl = impl.view;
  return <Impl props={props as never} set={set as never} node={node} renderChild={renderChild} />;
});

/** Renders one surface: a resolver is created on mount and disposed on unmount. */
export const SurfaceView: FC<{ surface: EngineSurface }> = ({ surface }) => {
  // One box per surface, on purpose: the resolver inside it belongs to that surface.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const box = useMemo(() => ({ resolver: undefined as ReturnType<typeof createResolver> | undefined }), [surface]);
  const subscribe = useCallback(
    (onChange: () => void) => {
      const resolver = createResolver(surface);
      box.resolver = resolver;
      const stop = watchSignal(resolver.rootNode, onChange);
      return () => {
        stop();
        resolver.dispose();
        if (box.resolver === resolver) box.resolver = undefined;
      };
    },
    [surface, box],
  );
  const getSnapshot = useCallback(() => (box.resolver ? readSignal(box.resolver.rootNode) : undefined), [box]);
  const root = useSyncExternalStore(subscribe, getSnapshot);
  if (!root) return <div data-ui-cards="empty">Nothing to show yet.</div>;
  return (
    <SurfaceContext.Provider value={surface}>
      <NodeView node={root} />
    </SurfaceContext.Provider>
  );
};
