/**
 * Canon fact: the runtime package's npm name.
 *
 * Every check that asks "is this package.json the runtime?" reads it, and the
 * plugin loader's alias map keys the SDK under it (`player-one/plugin-sdk/...`).
 * Not the CLI command: that is `1p`, owned by `./cli-launcher.ts`.
 *
 * Two copies cannot import TypeScript and restate it:
 * `src/plugin-sdk/root-alias.cjs` and `scripts/stage-bundled-plugin-runtime-deps.mjs`.
 * `package-name.test.ts` pins both.
 */

export const PLAYER_ONE_PACKAGE_NAME = "player-one";

export function isPlayerOnePackageName(name: unknown): name is string {
  return name === PLAYER_ONE_PACKAGE_NAME;
}
