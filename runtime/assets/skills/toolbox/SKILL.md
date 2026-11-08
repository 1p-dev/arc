---
name: toolbox
description: "Install and manage persistent CLI tools -- pip packages, npm globals, custom binaries. Tools survive container restarts. Use when you need a tool that is not already installed."
metadata:
  {"player-one": {"summary": "Installing persistent CLI tools for your own shell work (pip install, npm install -g, cargo, go or uv tools, downloaded binaries) so they survive container restarts, and what is pre-installed (ffmpeg, pandoc, imagemagick, Playwright and more). For when a command is not found or a needed tool is missing; a daemon that must keep running is `background-services`, and giving a bot a tool is `tools-router`.", "emoji": "🧰", "always": true}}
disable-model-invocation: true
---

# Toolbox -- Persistent Tool Installation

The machine has a persistent tools directory (exported as `$PLAYER_ONE_TOOLS` in container shells; your system prompt's "What survives a restart" section names the resolved path) where you can install additional CLI tools that survive container restarts, image rolls, and rebuilds.

Only the locations named in "What survives a restart" persist (the State directory, your Workspace, the tools directory). Everything else -- the home directory, the legacy `/data/tools`, `/usr`, and anything `apt` would touch -- is an ephemeral overlay wiped on every restart. Install into the persistent locations, nowhere else.

## Pre-installed tools

These are baked into the Docker image and always available:

| Tool | Command | Purpose |
|------|---------|---------|
| Playwright + Chromium | See the `playwright` skill | Headless browser, screenshots, scraping, web search fallback |
| ffmpeg | `ffmpeg` | Audio/video transcoding and conversion |
| poppler-utils | `pdftotext`, `pdfinfo`, `pdfimages` | PDF text extraction |
| pandoc | `pandoc` | Document format conversion (md, docx, html, epub) |
| graphviz | `dot`, `neato`, `fdp` | Diagram generation from dot notation |
| imagemagick | `convert`, `identify`, `mogrify` | Image processing |
| jq | `jq` | JSON processing |
| sqlite3 | `sqlite3` | SQLite database queries |
| git | `git` | Version control |
| rsync | `rsync` | File synchronisation |
| rclone | `rclone` | Cloud storage sync |
| python3 | `python3` | Python interpreter |
| pip | `pip3 install --target ...` | Python package manager |
| curl | `curl` | HTTP requests |
| zip/unzip | `zip`, `unzip` | Archive compression |

## Installing additional tools

### Python packages (persist across restarts)

```bash
pip3 install <package>
```

`PIP_TARGET` and `PYTHONPATH` are pre-configured to the tools directory, so installed packages are immediately importable:

```bash
python3 -c "import <package>; ..."
```

If the package installs CLI scripts, they land in the tools directory's `pip/bin` (already on PATH).

### npm / pnpm global packages (persist across restarts)

```bash
npm install -g <package>
```

`NPM_CONFIG_PREFIX` (and `PNPM_HOME`) are pre-configured, so plain global installs persist. Binaries land in the tools directory's `npm/bin` (already on PATH). Run `hash -r` before using a freshly installed binary in the same shell.

**Install it once rather than reaching for `npx` each time.** `npx` keeps a complete install tree per exact command spec -- for a large package that is hundreds of megabytes, and a differing version or flag makes another one rather than reusing the first. A global install is a single copy on PATH that survives restarts. Trees nothing has used for a fortnight are removed automatically, so `npx` for a genuine one-off is fine; it is repeated use that costs.

### Rust, Go, uv tools

`CARGO_HOME`, `RUSTUP_HOME`, `GOPATH`/`GOBIN` and the `uv` tool dirs are all pre-pointed at the tools directory; `cargo install`, `go install` and `uv tool install` persist without extra flags.

### Custom binaries

Download or compile binaries into `$PLAYER_ONE_TOOLS/bin` (already on PATH):

```bash
curl -L https://example.com/tool -o "$PLAYER_ONE_TOOLS/bin/tool"
chmod +x "$PLAYER_ONE_TOOLS/bin/tool"
```

Prefer **static (musl) builds** for downloaded binaries: a persisted glibc-linked binary can break when the base image's glibc or Node ABI moves under it on an image roll.

### Daemons / background services

A tool that must run continuously (a sync agent, a userspace VPN like Tailscale, a watcher) needs more than a persistent install: register it with `hosting host-app` (no port) so it autostarts on boot and respawns on crash. Load the `background-services` skill for the full pattern.

## Important

- **Check before installing.** Run `which <tool>` or `<tool> --version` first. It may already be available.
- **Trust the pre-configured env.** Plain `pip3 install` / `npm install -g` already target the persistent area. Never override the prefix or target to a path outside the persistent locations named in your system prompt -- everything else is wiped on restart, and `apt` installs never persist.
- **No sudo needed.** The toolbox directories are owned by the `node` user. All installs run without root.
- **Size awareness.** The tools volume is on the server's disk. Avoid installing massive packages (ML model weights, large datasets) here -- use a workspace for those.
