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
| Playwright + Chromium | See Playwright section below | Headless browser, screenshots, scraping |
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

## Playwright (headless browser)

Chromium v1208 is pre-installed in headless mode. **Do not use the built-in `browser` tool** -- it does not work in this environment. Use Playwright directly.

**Require path:**
```javascript
const { chromium } = require("playwright-core");
```

**Quick launch pattern:**
```javascript
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage();
await page.goto("https://example.com");
const title = await page.title();
const screenshot = await page.screenshot({ path: "/tmp/screenshot.png" });
await browser.close();
```

Common operations:
- **Screenshot**: `await page.screenshot({ path, fullPage: true })`
- **PDF**: `await page.pdf({ path, format: "A4" })`
- **Extract text**: `await page.textContent("body")`
- **Wait for content**: `await page.waitForSelector(".loaded")`
- **Execute JS**: `await page.evaluate(() => document.title)`

Save output files to a workspace (via `workspace_write_file`) so the operator can see them.

## Web search

Web search uses **Brave Search** as the provider. The gateway is configured with:

```yaml
tools:
  web:
    search:
      provider: brave
```

The `BRAVE_API_KEY` environment variable must be set for web search to work.

### First-time setup

**When you need web search and it is not available** (the `web_search` tool is missing from your tool list, or it fails with an auth/API-key error), tell the operator that web search requires a Brave API key and walk them through getting one:

1. Go to https://brave.com/search/api/ and sign up for a Brave Search API account.
2. The **Free** plan gives 2,000 queries/month (no credit card needed). The **Base** plan gives 20,000 queries/month.
3. Once signed in, go to the API Keys section and generate a key.
4. Add the key to the server environment:
   - **Docker Compose**: set `BRAVE_API_KEY` in your `.env` file and restart the container.
   - **Direct install**: `export BRAVE_API_KEY="your-key-here"` or add it to your shell profile.
5. Verify: run a `web_search` query. If it returns results, setup is complete.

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
