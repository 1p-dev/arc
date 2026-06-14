// Public plugin-SDK surface for the gateway-owned curated model catalogue.
//
// The catalogue DATA + projections live in `src/catalog/curated-models.ts`
// (the gateway's single source of truth). This subpath re-exports that surface
// so plugins (the team-orchestration `inject-curated-models` and the
// `easy-models` display plugin) read the SAME catalogue the gateway dispatches
// from, instead of carrying their own copy. Import it as
// `openclaw/plugin-sdk/curated-models`.

export * from "../catalog/curated-models.js";
