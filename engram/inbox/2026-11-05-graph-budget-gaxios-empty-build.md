# Import-graph guard fails to bundle: `gaxios` has an empty build folder

Dated 2026-11-05, on the shared dev checkout.

- **Command:** `pnpm vitest run src/plugin-sdk/plugin-graph-budget.test.ts` from `runtime/`.
- **Symptom:** "provider plugin import graph budget" and "migration seam import graph budget" fail with `Build failed with 16 errors`, every one `node_modules/google-auth-library/build/src/auth/*.js: ERROR: Could not resolve "gaxios"`.
- **Cause found:** `runtime/node_modules/gaxios/` holds `LICENSE`, `README.md`, `package.json` (7.1.5, `main` `build/cjs/src/index.js`) and an empty `build/`. The empty `build/` dates from 2026-09-25 12:35, so the install has been broken in this checkout since then, not by a recent install. Not caused by the change being tested: it is a resolution failure inside google-auth-library, which nothing in that change imports.
- **Fix (2026-11-05, operator's go):** a plain `pnpm install` in `runtime/` changes nothing, because the lockfile is satisfied and pnpm does not re-extract a package that is already linked. With the hoisted linker (`runtime/.npmrc`: `node-linker=hoisted`), removing the one package and installing again relinks it from the store: `rm -rf node_modules/gaxios && pnpm install` from `runtime/`, under the test-runner lock. After that `require('gaxios')` loads and `build/` holds `cjs` and `esm`.
