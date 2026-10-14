// Public plugin-SDK surface for the runtime-owned curated model catalogue.
//
// The catalogue DATA + projections live in `src/catalog/curated-models.ts`
// (the runtime's single source of truth). This subpath re-exports that surface
// so plugins (the team-orchestration `inject-curated-models` and the
// `player-one-models` display plugin) read the SAME catalogue the runtime dispatches
// from, instead of carrying their own copy. Import it as
// `player-one/plugin-sdk/curated-models`.

export * from "../catalog/curated-models.js";
