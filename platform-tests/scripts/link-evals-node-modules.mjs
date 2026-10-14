// The evals live in ../evals and run with this package's vitest, but Node
// resolves a bare specifier from the IMPORTING file's directory, so a suite in
// ../evals cannot see `vitest`, `player-one-test` or `typescript` at all.
// Aliasing them one at a time in the config fixes whichever import failed most
// recently and nothing else; one link fixes the whole class.
//
// Relative on purpose: an absolute link breaks the moment the checkout moves,
// which is exactly what the directory rename did to every lane worktree.
import { existsSync, lstatSync, symlinkSync, unlinkSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const link = resolve(here, "../../evals/node_modules");

if (!existsSync(resolve(here, "../node_modules"))) {
  console.log("[link-evals] platform-tests/node_modules is absent; nothing to link yet.");
  process.exit(0);
}
if (!existsSync(resolve(here, "../../evals"))) process.exit(0);

let existing = null;
try {
  existing = lstatSync(link);
} catch {
  /* not there */
}

if (existing?.isSymbolicLink()) {
  if (existsSync(link)) {
    console.log("[link-evals] evals/node_modules already linked.");
    process.exit(0);
  }
  // Dangling: the target moved out from under it.
  unlinkSync(link);
} else if (existing) {
  console.log("[link-evals] evals/node_modules is a real directory; leaving it alone.");
  process.exit(0);
}

symlinkSync("../platform-tests/node_modules", link);
console.log("[link-evals] evals/node_modules -> ../platform-tests/node_modules");
