import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

import base from "./vitest.config.ts";

// The evals live in ../evals but are RUN from here, and that is deliberate.
//
// They need this package's node_modules (vitest itself, `player-one-test`) and,
// more importantly, its alias table -- the one that maps `player-one/plugin-sdk/*`
// onto runtime source. A config placed in ../evals cannot even load: vitest
// transpiles it to a temp module and resolves `vitest` from there, and a
// directory with no node_modules of its own has nothing to resolve. Keeping the
// config here means every path in the base table stays anchored where it was
// written, and the evals get exactly the resolution the unit battery gets.
//
// `root` is what makes the collection happen over there. The base is SPREAD
// rather than merged: `mergeConfig` concatenates arrays, so the base's relative
// `./setup.ts` would survive alongside the absolute one and then be resolved
// against the evals root, where there is no setup file.
export default defineConfig({
  ...base,
  test: {
    ...base.test,
    root: resolve(import.meta.dirname, "../evals"),
    setupFiles: [resolve(import.meta.dirname, "setup.ts")],
  },
});
