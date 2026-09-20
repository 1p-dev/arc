/**
 * The lazy edge to `@a2a-js/sdk`, in one place.
 *
 * `sdk.runtime.ts` is the only static importer of the SDK; this is the only
 * dynamic importer of that file. Splitting the two keeps the rule from
 * `runtime/AGENTS.md` -- never mix a static and a dynamic import of one module
 * in a production path -- provable by reading two short files rather than by
 * grepping the feature.
 *
 * The promise is held rather than the module, so a second caller arriving while
 * the first is still resolving waits on the same import instead of starting a
 * second one.
 */

export type A2aSdk = typeof import("./sdk.runtime.js");

let loading: Promise<A2aSdk> | null = null;

export async function loadA2aSdk(): Promise<A2aSdk> {
  loading ??= import("./sdk.runtime.js");
  return await loading;
}
