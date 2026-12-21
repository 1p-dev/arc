import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { computeInlineScriptHashes } from "../../runtime/src/gateway/control-ui-csp.js";
import { ASSET_ORIGIN_SHELL_URI, RUNTIME_DIR } from "../../runtime/scripts/generate-ui-nginx-policy.js";

const REPO = path.resolve(__dirname, "..", "..");
const DOCKERFILE = readFileSync(path.join(REPO, "Dockerfile.ui"), "utf8");
const COMPOSE = readFileSync(path.join(REPO, "deploy/docker-compose.yml"), "utf8");
const DEPLOY_SCRIPT = path.join(REPO, "ui/nginx/45-player-one-deploy-mode.sh");

const INDEX_HTML = `<!doctype html>
<html><head><title>Arc</title>
<script type="module" crossorigin src="/assets/index-abc12345.js"></script>
<script>window.__BOOT__ = true;</script>
</head><body><div id="root"></div></body></html>`;

const HASHES = computeInlineScriptHashes(INDEX_HTML);

describe("UI image self-hosted deploy marker", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  function makeRoot(withAssetOriginShell = false) {
    const root = mkdtempSync(path.join(tmpdir(), "player-one-ui-deploy-mode-"));
    roots.push(root);
    const htmlDir = path.join(root, "usr/share/nginx/html");
    mkdirSync(htmlDir, { recursive: true });
    writeFileSync(path.join(htmlDir, "index.html"), INDEX_HTML, "utf8");
    const runtimeDir = path.join(root, RUNTIME_DIR);
    if (withAssetOriginShell) {
      mkdirSync(runtimeDir, { recursive: true });
      const cdnHtml = INDEX_HTML.replace("/assets/", "https://assets.example.com/assets/");
      writeFileSync(path.join(runtimeDir, "index.html"), cdnHtml, "utf8");
      writeFileSync(path.join(runtimeDir, "asset-sources.conf"), 'on  " https://assets.example.com/assets/";\n', "utf8");
      writeFileSync(path.join(runtimeDir, "shell.conf"), `on  "${ASSET_ORIGIN_SHELL_URI}";\n`, "utf8");
    }
    const run = (deployEnv?: string) =>
      execFileSync("sh", [DEPLOY_SCRIPT], {
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          PLAYER_ONE_DEPLOY_TEST_ROOT: root,
          ...(deployEnv === undefined ? {} : { PLAYER_ONE_DEPLOY: deployEnv }),
        },
        encoding: "utf8",
      });
    return { root, runtimeDir, run };
  }

  it("wires 45-player-one-deploy-mode.sh into Dockerfile.ui and sets PLAYER_ONE_DEPLOY=compose on compose ui", () => {
    expect(existsSync(DEPLOY_SCRIPT)).toBe(true);
    expect(DOCKERFILE).toContain(
      "COPY ui/nginx/45-player-one-deploy-mode.sh /docker-entrypoint.d/45-player-one-deploy-mode.sh",
    );
    expect(DOCKERFILE).toContain("RUN chmod 0755 /docker-entrypoint.d/45-player-one-deploy-mode.sh");
    expect(DOCKERFILE).not.toMatch(/PLAYER_ONE_DEPLOY\s*=/u);

    const uiStart = COMPOSE.indexOf("\n  ui:\n");
    const gwStart = COMPOSE.indexOf("\n  gateway:\n");
    expect(uiStart).toBeGreaterThan(-1);
    expect(gwStart).toBeGreaterThan(uiStart);
    const uiBlock = COMPOSE.slice(uiStart, gwStart);
    expect(uiBlock).toContain("PLAYER_ONE_DEPLOY: compose");
  });

  it("injects the deploy meta tag and activates shell.conf when PLAYER_ONE_DEPLOY=compose without changing inline script hashes", () => {
    const r = makeRoot();
    r.run("compose");
    const html = readFileSync(path.join(r.runtimeDir, "index.html"), "utf8");
    expect(html).toContain('<meta name="player-one-deploy" content="compose" />');
    expect(computeInlineScriptHashes(html)).toEqual(HASHES);
    expect(readFileSync(path.join(r.runtimeDir, "shell.conf"), "utf8")).toBe(
      `on  "${ASSET_ORIGIN_SHELL_URI}";\n`,
    );
    expect(existsSync(path.join(r.runtimeDir, "asset-sources.conf"))).toBe(false);
  });

  it("preserves an asset-origin shell written by 40-player-one-ui-asset-origin.sh", () => {
    const r = makeRoot(true);
    r.run("compose");
    const html = readFileSync(path.join(r.runtimeDir, "index.html"), "utf8");
    expect(html).toContain("https://assets.example.com/assets/");
    expect(html).toContain('<meta name="player-one-deploy" content="compose" />');
    expect(computeInlineScriptHashes(html)).toEqual(HASHES);
  });

  it.each([undefined, "", "helm", "Compose"])(
    "writes nothing when PLAYER_ONE_DEPLOY is %j (hosted tenants keep untouched shell)",
    (value) => {
      const r = makeRoot();
      r.run(value);
      expect(existsSync(path.join(r.runtimeDir, "index.html"))).toBe(false);
      expect(existsSync(path.join(r.runtimeDir, "shell.conf"))).toBe(false);
    },
  );

  it("clears a prior deploy-mode shell when restarted without PLAYER_ONE_DEPLOY=compose", () => {
    const r = makeRoot();
    r.run("compose");
    expect(existsSync(path.join(r.runtimeDir, "shell.conf"))).toBe(true);
    r.run(undefined);
    expect(existsSync(path.join(r.runtimeDir, "index.html"))).toBe(false);
    expect(existsSync(path.join(r.runtimeDir, "shell.conf"))).toBe(false);
  });
});
