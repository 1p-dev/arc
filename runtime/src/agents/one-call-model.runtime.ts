/**
 * The one-call gate (`one-call-model.ts`) behind a `*.runtime.ts` boundary, for
 * the speech paths: `tts.ts` and `audio_say` are imported by much of the
 * runtime (the voice server methods, the reply pipeline), and the gate reads
 * the operator's recorded words through the session store, arc approvals and
 * pinned files. Loaded with a dynamic import only when an agent names a speech
 * provider, so none of that joins every module that merely imports speech
 * (runtime/AGENTS.md, lazy loading). Nothing imports this file statically.
 */

export { decideOneCallModel } from "./one-call-model.js";
