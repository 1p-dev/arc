/**
 * The process's own plugin runtime factory, published by `runtime/index.ts`
 * as it is evaluated and read by the plugin loader (#874).
 *
 * The loader builds a plugin's runtime lazily and must not import the runtime
 * statically (that graph is thousands of modules). It used to load the module
 * through its jiti instance instead, which from source transpiles the whole
 * graph synchronously on the first touch of `api.runtime`: five minutes of a
 * blocked event loop on a cold cache, and a second copy of every runtime
 * module. The gateway's graph already holds the module, so the loader takes the
 * factory from here and falls back to loading the module only when nothing in
 * the process has evaluated it (a CLI path, say).
 *
 * A `Symbol.for` slot, not module scope, so a second module graph reads the
 * one the first graph published; the first copy evaluated wins.
 */
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import type { CreatePluginRuntimeOptions } from "./index.js";
import type { PluginRuntime } from "./types.js";

export type PluginRuntimeFactory = (options?: CreatePluginRuntimeOptions) => PluginRuntime;

const PUBLISHED_FACTORY_SYMBOL = Symbol.for("player-one.plugins.runtime.published-factory");

const slot = resolveGlobalSingleton<{ factory: PluginRuntimeFactory | null }>(PUBLISHED_FACTORY_SYMBOL, () => ({
  factory: null,
}));

/** Publish the factory, unless an earlier copy of the module already did. */
export function publishPluginRuntimeFactory(factory: PluginRuntimeFactory): void {
  slot.factory ??= factory;
}

/** The factory the process published, or null when none has been. */
export function publishedPluginRuntimeFactory(): PluginRuntimeFactory | null {
  return slot.factory;
}
