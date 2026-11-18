// Lets the catalogue scripts import the runtime's own TypeScript modules that
// import each other the way the runtime does, by a `.js` specifier
// (`./catalogue-format.js` for catalogue-format.ts): Node strips the types of a
// `.ts` file but resolves its imports as written, and no `.js` file is there
// on a bare checkout. A relative `.js` specifier that finds nothing is tried
// as `.ts`; anything else resolves as Node resolves it.
//
// Import this module before any such module is loaded (a dynamic import after
// it), as check.mjs does for the request contract.

import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (err) {
      if (err?.code === "ERR_MODULE_NOT_FOUND" && /^\.\.?\//.test(specifier) && specifier.endsWith(".js")) {
        return nextResolve(`${specifier.slice(0, -".js".length)}.ts`, context);
      }
      throw err;
    }
  },
});
