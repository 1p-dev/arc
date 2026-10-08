/**
 * The lazy chunk's entry. The chat mount imports this module dynamically, so
 * everything it reaches (the engine adapter, the binding, the registry, the
 * components) stays out of the entry and chat eager graphs
 * (host/eager-graph.test.ts) and is measured as one chunk by the gate scripts
 * (host/gates/measure-chunk.mjs). `AnsweredTag` is host chrome the mount draws
 * beside the surface; `mountGateSurface` exists for the headless gates alone,
 * which render the built chunk under the runtime's CSP with no gateway behind it.
 */
export { default as UiSurface } from "../UiSurface";
export { default as AnsweredTag } from "../components/AnsweredTag";
export { InlineMarkdown } from "../components/Text";
export { mountGateSurface } from "./gates/mount";
