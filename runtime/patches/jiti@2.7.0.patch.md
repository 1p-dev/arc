# The jiti 2.7.0 patch

Why the jiti 2.7.0 patch beside this note exists, and when to remove it. jiti ships `dist/jiti.cjs` minified onto one line, so the patch has to replace that whole line (about 380 KB). This note is the readable version of the change.

## What it changes

It inserts one statement in `jitiResolve` (`src/resolve.ts` upstream), immediately after this anchor, which occurs once in the file:

```js
isDir(c)&&(c=pathe_M_eThtNZ_join(c,"_index.js"));
```

The inserted text, exactly (`t` is the specifier, `c` the parent URL, `bi` jiti's `/\.(c|m)?j(sx?)$/`):

```js
/* arc patch, unjs/jiti#519: a relative ./x.js with no x.js on disk tries x.ts first */if(/^\.\.?[\\/]/.test(t)&&bi.test(t)){let jitiJsExists;try{jitiJsExists=require("node:fs").existsSync(pathe_M_eThtNZ_join(pathe_M_eThtNZ_dirname(fileURLToPath(c)),t))}catch{jitiJsExists=!0}if(!jitiJsExists){const jitiTsSibling=tryNativeRequireResolve(e,t.replace(bi,".$1t$2"),c,i);if(jitiTsSibling)return jitiTsSibling}}
```

It is the change in upstream PR [unjs/jiti#519](https://github.com/unjs/jiti/pull/519) (issues [#472](https://github.com/unjs/jiti/issues/472) and [#518](https://github.com/unjs/jiti/issues/518)): for a relative `./x.js` (or `.mjs`, `.cjs`, `.jsx`) specifier whose file or folder does not exist, try the TypeScript sibling (`x.ts`, `x.mts`, `x.cts`, `x.tsx`) first. Unpatched, jiti reaches that sibling only at the end of `jitiResolve`, after every condition set and extension probe has failed: about 150 failed `stat` calls and several thrown errors (each capturing an unlimited stack trace) per import. Our source writes every relative import as `./x.js`.

## Why we carry it

Resolving the anthropic provider plugin from source (`src/plugins/provider-resolution-timing.probe.test.ts`) took 46 to 67 s warm and 86 to 102 s with an empty jiti cache on the apt runners at main 6c6e272605, against a 60 s budget (T-73efe517553b). With this change: 5 to 7 s warm and 37.5 s cold, loading the same 1,782 modules. The same cost lands wherever a plugin loads from TypeScript: operator extensions with a `.ts` entry, `plugins.load.paths` pointing at a source checkout, and the matrix helper's loaders (`src/infra/matrix-plugin-helper.ts`, `src/plugins/runtime/runtime-matrix-boundary.ts`). Bundled plugins in a built dist load through Node's require and never reach jiti.

## Behaviour

- A `./x.js` that exists as a file or a folder still wins, as before.
- Package and alias specifiers are untouched: the fast path only takes relative specifiers.
- An import that fails still runs the old chain and throws the same error: the fast path returns only on a successful lookup.
- One ordering change: a file named `x.js.ts` beside `x.ts`. The old chain tried `./x.js` + `.ts` before the `.ts` swap, so it picked `x.js.ts`; now `x.ts` wins.

`src/plugins/jiti-patch.test.ts` pins all four, the installed file's hashes and the fast path itself.

## Delivery

Both halves of the two-place rule (`scripts/apply-pi-coding-agent-patch.mjs`): `pnpm.patchedDependencies` (dev trees and the Docker image), and the `jiti` entry in `PI_PATCH_MANIFEST` plus the patch in package.json `files` (bare-metal npm installs, through postinstall). jiti is a production dependency, so `pnpm check:pi-patch-pins` requires both.

## Removal

Check jiti at the next dependency bump. If the release includes #519 (or an equivalent fix), bump jiti, delete this patch and this note, and remove the `jiti` entries from `pnpm.patchedDependencies`, `files`, `PI_PATCH_MANIFEST` (with its constants and the `.d.mts` declarations) and `src/plugins/jiti-patch.test.ts`. Until then a jiti bump fails loudly: pnpm refuses a patch for a version that is no longer installed, and the postinstall driver refuses a jiti version other than 2.7.0.
