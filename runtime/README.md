# Player One runtime

This directory is the runtime of the Player One platform, maintained as part of this repository. It began as a hard fork of an MIT-licensed open-source agent runtime; [LICENSE](LICENSE) and [FORK-CHANGES.md](FORK-CHANGES.md) carry the upstream attribution.

## History

- **Fork point**: upstream tag `v2026.3.23`. As of 2026-06 the fork is permanent and no longer tracks upstream.
- **Fork history**: the fork carried 215 commits on top of the base tag (161 fork changes plus 54 upstream `2026.3.23-2` correction picks). It was vendored into this repository as `runtime/` on 2026-06-11 (from fork commit `1725883`). Per-commit history older than the import lives in the archived fork repository that [FORK-CHANGES.md](FORK-CHANGES.md) names, together with the full change inventory.
- **Trim**: at import time the tree was reduced to what the Player One platform runs. Removed: the native apps (`apps/ios`, `apps/android`, `apps/macos`), the Control UI (`ui/`), the bundled skills tree (Player One ships its own skills via the plugin), upstream CI and maintainer tooling, the docs i18n pipeline, and legacy compatibility packages. Channel and provider extensions are retained.

## Licence

The upstream project is MIT-licensed. The licence and its copyright notice are preserved in [LICENSE](LICENSE) and must travel with this code wherever it is copied or distributed (including published container images). Player One's own code, including every change made to the forked code, is released under the Apache License 2.0 in the repository root's [LICENSE](../LICENSE).

## Naming

The directory is `runtime/`; the npm package is `player-one` (see [package.json](package.json)). The plugin SDK import path is `player-one/plugin-sdk/...`.

## Building

```bash
pnpm install          # workspace install (root + extensions)
pnpm build            # full build -> dist/
pnpm gateway:dev      # run the runtime from source (dev)
pnpm gateway:watch    # run from source with watch/restart
```

The production runtime image is built by the repository root `Dockerfile`, which compiles this directory from source. See [dev-skills/build/SKILL.md](../dev-skills/build/SKILL.md).
