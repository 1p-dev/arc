---
name: toolbox
description: "Install and manage persistent CLI tools -- pip packages, npm globals, custom binaries. Tools survive container restarts. Use when you need a tool that is not already installed."
metadata:
  {"openclaw": {"emoji": "🧰", "always": true}}
disable-model-invocation: true
---

# Toolbox -- Persistent Tool Installation

The container has a persistent `/data/tools` directory (backed by a Docker volume) where you can install additional CLI tools that survive container restarts and rebuilds.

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
pip3 install --target /data/tools/pip <package>
```

The `PIP_TARGET` and `PYTHONPATH` environment variables are pre-configured, so installed packages are immediately importable:

```bash
python3 -c "import <package>; ..."
```

If the package installs CLI scripts, they land in `/data/tools/pip/bin` (already on PATH).

### npm global packages (persist across restarts)

```bash
npm install -g --prefix /data/tools/npm <package>
```

Binaries land in `/data/tools/npm/bin` (already on PATH).

### Custom binaries

Download or compile binaries into `/data/tools/bin` (already on PATH):

```bash
curl -L https://example.com/tool -o /data/tools/bin/tool
chmod +x /data/tools/bin/tool
```

## Important

- **Check before installing.** Run `which <tool>` or `<tool> --version` first. It may already be available.
- **Use the persistent paths.** Do not `pip install` or `npm install -g` without specifying the toolbox paths -- default locations are inside the container filesystem and will be lost on restart.
- **No sudo needed.** The toolbox directories are owned by the `node` user. All installs run without root.
- **Size awareness.** The tools volume is on the server's disk. Avoid installing massive packages (ML model weights, large datasets) here -- use a workspace for those.
