/**
 * The catalogue capabilities this build has: names a hosted catalogue can test
 * for in a row's `defaultFrom` block (catalogue-format.ts), so a claim such as
 * a provider's recommended model reaches only builds that contain the code it
 * depends on. A name is added in the same change as that code, so a revert of
 * the change removes it too; a build without the name reads the row as if the
 * block were not there. The version number is not used for this: development
 * builds pass every version floor, and a release cut from an older branch can
 * carry a newer number without the code.
 */
export const RUNTIME_CATALOGUE_CAPABILITIES: ReadonlySet<string> = new Set([
  // A chat turn on a refused recommended model goes on with its provider's next model (`agents/routing/router.ts`).
  "default-model-fallback",
  // So do helpers, jobs, entries written as a name, Auto's picks and a default taken from Arc's offer.
  "default-model-fallback-unpicked",
  // And calls outside a chat's turn: images, PDFs, phone replies, stickers and side questions (`agents/model-refusal.ts`).
  "default-model-fallback-direct-calls",
  // A coding harness behind Arc's endpoint starts on a model that took its provider's default only once an account is
  // known to offer it (`gateway/harness-pool/served-models.ts`). A build with it always has the one above.
  "harness-default-evidence",
  // Claude Code lists the served models it has no name of its own for, and handles a row that took a default as the
  // row that held it, so an open session can still switch to the old one (`agents/harnesses/claude.ts`).
  "claude-code-picker-unnamed",
  // Claude Code is told which served model its own `fable` name runs (`ANTHROPIC_DEFAULT_FABLE_MODEL`,
  // `canon/harnesses/claude.ts`), so the catalogue may give that name to a row: without it, its `fable` runs whatever its
  // release maps the name to, which Arc cannot read back.
  "claude-code-fable-name",
]);
