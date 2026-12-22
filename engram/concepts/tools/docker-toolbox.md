---
created: 2026-03-08
updated: 2026-03-08
---

# Docker Toolbox

Comprehensive agent toolbox baked into the Docker image, giving agents access to common system tools without needing to install them at runtime.

## Pre-installed packages

**System (apt):** ffmpeg, poppler-utils, pandoc, graphviz, jq, sqlite3, zip, rsync, rclone, python3-pip

**Node.js (npm global):** Playwright with Chromium browser. Installed via npm (not pnpm) because the Player One monorepo's pnpm workspace rejects root-level `pnpm add` without `-w`, and store path mismatches occur when Dockerfile runs as root but base image deps were installed as `node`.

## Persistent tools volume

`/data/tools` is a Docker volume mount with three subdirectories:

| Path | Purpose | Config |
|------|---------|--------|
| `/data/tools/bin` | Standalone binaries | Added to `PATH` |
| `/data/tools/pip` | Python packages | `PIP_TARGET` + `PYTHONPATH` set |
| `/data/tools/npm` | npm packages | Added to `PATH` |

Agents can install additional tools at runtime (pip, npm, or direct binary downloads) that survive container rebuilds.

## Playwright

`PLAYWRIGHT_BROWSERS_PATH` set to `/home/node/.cache/ms-playwright` so Chromium is accessible to the `node` user. Chosen over Browserless because agent usage is sequential (no concurrency needs), and in-container avoids the network hop.

## Toolbox skill

`plugin/skills/toolbox/SKILL.md` -- always-on skill that teaches agents what tools are available and how to install additional ones persistently.

## Key Dockerfile issues

1. `ERR_PNPM_ADDING_TO_ROOT` -- pnpm workspace rejects adding deps without `-w`
2. `ERR_PNPM_UNEXPECTED_STORE` -- root vs node user store path mismatch
3. tlon extension `spawn ENOENT` -- git-hosted dep fails during prepare
4. **Solution:** use `npm install -g` for global installs to bypass all pnpm workspace issues

## History

- 2026-03-08: Initial toolbox added to Docker image; toolbox skill created; deployed to staging-host-2
