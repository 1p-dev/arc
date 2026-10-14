// Public plugin-SDK surface for the canon test-model fact.
//
// The derivation and the fault-injection flag KEY live in
// `src/canon/test-model.ts` (one owner). This subpath re-exports them so
// fixture row definitions in plugins (the dev-fake provider's `echo-error`)
// IMPORT the flag's key instead of restating the string -- the no-hardcoding
// ruling covers the exclusion vocabulary too. Import it as
// `player-one/plugin-sdk/test-model`.

export * from "../canon/test-model.js";
