/**
 * The lazy chunk's entry. The chat mount imports this module dynamically, so
 * everything it reaches (the engine adapter, the binding, the registry, the
 * components) stays out of the entry and chat eager graphs
 * (host/eager-graph.test.ts) and is measured as one chunk by the gate scripts
 * (host/gates/measure-chunk.mjs). `AnsweredTag` is host chrome the mount draws
 * beside the surface, with the word `readDoneLabels` reads for its answer; `mountGateSurface` exists for the headless gates alone,
 * which render the built chunk under the runtime's CSP with no gateway behind
 * it: it opens the gates' page, a chunk of its own, and hands it what it draws.
 */
import { CardEntrance } from "../chat/CardEntrance";
import UiSurface from "../UiSurface";
import { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } from "./canon";

export { readDoneLabels } from "./canon";
export { updateDraft } from "./draft";

export { UiSurface };
export { default as AnsweredTag } from "../components/AnsweredTag";
export { InlineMarkdown } from "../components/Text";

export function mountGateSurface(element: HTMLElement): Promise<void> {
  return import("./gates/mount").then((gate) => gate.mountGatePage(element, { UiSurface, CardEntrance, canon: { A2UI_VERSION, CATALOGUE_ID, CATALOGUE_VERSION } }));
}
