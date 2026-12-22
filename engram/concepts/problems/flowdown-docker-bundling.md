---
created: 2026-04-09
updated: 2026-04-09
---

# Flowdown: Docker bundling of sibling TypeScript library

## Problem

The Flowdown linter lives in `flowdown/lib/` at the repo root. The plugin at `plugin/src/tools/flowdown-lint.ts` imports it via relative path `../../../flowdown/lib/`. esbuild bundles the plugin into `plugin/dist/index.js`, which is what ships in the Docker image. The plugin build succeeded on the host but failed in Docker because the Dockerfile only copied `plugin/` into the build context -- so esbuild could not resolve the `../../../flowdown/lib/` import during the Docker build.

## Fix

`Dockerfile` now has:

```
COPY --chown=node:node flowdown/lib /app/flowdown/lib
```

This places the library at a path that matches the relative import from the plugin source, so esbuild resolves it during the Docker build. The result is that `flowdown/lib/` is bundled into `dist/index.js`; the source files are not needed at runtime in the production container.

## Takeaway

When a plugin imports from a sibling TypeScript package via relative path, the Docker build needs that sibling package in the build context at a path that matches the relative import. Copy only `lib/` (not the whole sibling project) to keep the image small.

## Related

- [Flowdown linter](../tools/flowdown-linter.md)
- Commit `5ca4746`: fix(docker): copy flowdown/lib into build context for plugin bundling
