# EasyClaw

EasyClaw is the gateway runtime of the Easy platform: a hard fork of
[OpenClaw](https://github.com/openclaw/openclaw), maintained as part of this
repository.

## History

- **Upstream**: OpenClaw, created by Peter Steinberger and contributors,
  licensed under the MIT licence.
- **Fork point**: upstream tag `v2026.3.23`. We previously tracked upstream
  and rebased our patches onto its releases; as of 2026-06 the fork is
  permanent and no longer tracks upstream.
- **Fork history**: the fork lived at `agency-agent/openclaw` (branch `g1`)
  and carried 215 commits on top of the base tag (161 fork changes plus 54
  upstream `2026.3.23-2` correction picks). It was vendored into this
  repository as `easyclaw/` on 2026-06-11 (from fork commit `1725883`). The
  fork repository is retained, unmodified, as the historical archive;
  per-commit history older than the import lives there. The full change
  inventory is in [FORK-CHANGES.md](FORK-CHANGES.md).
- **Trim**: at import time the tree was reduced to what the Easy platform
  runs. Removed: the native apps (`apps/ios`, `apps/android`, `apps/macos`),
  the Control UI (`ui/`), the bundled skills tree (Easy ships its own skills
  via the plugin), upstream CI and maintainer tooling, the docs i18n pipeline,
  and legacy compatibility packages. Channel and provider extensions are
  retained.

## Licence

OpenClaw is MIT-licensed. The licence and its copyright notice are preserved
in [LICENSE](LICENSE) and must travel with this code wherever it is copied or
distributed (including published container images). Modifications made for the
Easy platform are proprietary and are not published under an open-source
licence.

## Naming

The directory is `easyclaw/`, but the npm package name remains `openclaw`
(see [package.json](package.json)). Do not rename the package: the plugin SDK
import path (`openclaw/plugin-sdk/...`), the runtime jiti alias, bare-metal
install paths and the state-dir conventions all key off the package name.

## Building

```bash
pnpm install          # workspace install (root + extensions)
pnpm build            # full build -> dist/
pnpm gateway:dev      # run the gateway from source (dev)
pnpm gateway:watch    # run from source with watch/restart
```

The production gateway image is built by the repository root `Dockerfile`,
which compiles this directory from source. See [dev-skills/build/SKILL.md](../dev-skills/build/SKILL.md).
