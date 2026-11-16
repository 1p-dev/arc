/**
 * The agent model choice gate (`agent-model-choice.ts`) behind a `*.runtime.ts`
 * boundary, for the one-call gate (`one-call-model.ts`). That gate sits in
 * every tool an agent names a model in, and `agent-model-choice` reads the
 * operator's recorded words through the session store, arc approvals and
 * pinned files, whose imports reach the tool set itself: loaded statically
 * from a tool, the tool's own module was waiting on itself (the image tool's
 * test, whose mock of the tool set imports the image tool, hung at import).
 * Loaded with a dynamic import only when a named row is used only when picked.
 * Nothing imports this file statically.
 */

export { resolveAgentModelChoice } from "./agent-model-choice.js";
