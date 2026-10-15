// A package small enough to reason about by hand, for
// platform-tests/unit/ci-affected-tests.test.ts: which of its tests a change
// affects is known in advance, so the selection can be checked against it.
//
// The include list comes from a module the config imports, so a change to that
// module is a change to the config (vite's configFileDependencies). The test
// files are named *.fixture-test.mjs so that no real vitest config in this
// repository collects them.
import { defineConfig } from "vitest/config";
import { include } from "./config-dep.mjs";

export default defineConfig({
  test: {
    include,
    setupFiles: ["./setup.mjs"],
  },
});
