import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { buildControlUiCspHeader, computeInlineScriptHashes } from "../../runtime/src/gateway/control-ui-csp.js";
import { SIDEKICK_EXTENSION_ORIGINS } from "../../runtime/src/gateway/sidekick-extension-origins.js";
import {
  ASSET_ORIGIN_BUILD_DIR,
  ASSET_ORIGIN_PLACEHOLDER,
  ASSET_ORIGIN_SHELL_URI,
  ASSET_SOURCES_VAR,
  generate,
  RUNTIME_DIR,
  SPA_SHELL_URI,
  TENANT_ANCESTORS_VAR,
  UI_FALLBACK_VAR,
  UI_SHELL_VAR,
} from "../../runtime/scripts/generate-ui-nginx-policy.js";

/**
 * The UI image's twin of the gateway's UI asset origin (runtime/src/gateway/control-ui-asset-origin.ts): the
 * generated on-state, nginx's switch, and the start script that flips it (ui/nginx/40-player-one-ui-asset-origin.sh).
 * What only a running nginx can settle (that it parses the maps and serves the rewritten shell under the policy)
 * is in scripts/ci/ui-image-framing-smoke.sh.
 */

const REPO = path.resolve(__dirname, "..", "..");
const CONF = readFileSync(path.join(REPO, "ui/nginx/default.conf"), "utf8");
const DOCKERFILE = readFileSync(path.join(REPO, "Dockerfile.ui"), "utf8");
const START_SCRIPT = path.join(REPO, "ui/nginx/40-player-one-ui-asset-origin.sh");
const ORIGIN = "https://assets.example.com";
const ENTRY = "/assets/index-abc12345.js";
const CSS = "/assets/index-def45678.css";
/** The built files beside index.html, as the policy stage has them (Dockerfile.ui copies the whole dist). */
const BUNDLE: Record<string, string> = { [ENTRY]: "export const build = 1;\n", [CSS]: "body { color: black; }\n" };
const sriOf = (body: string) => `sha256-${createHash("sha256").update(body).digest("base64")}`;

const INDEX_HTML = `<!doctype html>
<html><head><title>Player One</title>
<script type="module" crossorigin src="${ENTRY}"></script>
<link rel="stylesheet" crossorigin href="${CSS}">
<link rel="manifest" href="/__branding__/manifest.webmanifest" />
<script>window.__PLAYER_ONE_BOOT__ = "/assets/not-a-tag.js";</script>
</head><body><div id="root"></div></body></html>`;

function generated(html = INDEX_HTML) {
  const dir = mkdtempSync(path.join(tmpdir(), "player-one-ui-origin-policy-"));
  const file = path.join(dir, "index.html");
  writeFileSync(file, html, "utf8");
  mkdirSync(path.join(dir, "assets"));
  for (const [asset, body] of Object.entries(BUNDLE)) {
    writeFileSync(path.join(dir, asset), body);
  }
  try {
    return generate(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const OUT = generated();
const HASHES = computeInlineScriptHashes(INDEX_HTML);

/** One map's body as `key value` pairs, and its default. Enough for these maps; the full evaluator is next door. */
function mapOf(conf: string, variable: string): { values: Map<string, string>; fallback: string; body: string } {
  const head = new RegExp(String.raw`map\s+\S+\s+\$${variable}\s*\{`, "u").exec(conf);
  expect(head, `no map defining $${variable}`).not.toBeNull();
  const start = (head?.index ?? 0) + (head?.[0].length ?? 0);
  const body = conf.slice(start, conf.indexOf("\n}", start));
  const values = new Map<string, string>();
  let fallback = "";
  for (const line of body.split("\n").map((l) => l.trim())) {
    const m = /^(?:"([^"]*)"|(\S+))\s+(?:"(.*)"|([^;\s]*))\s*;$/u.exec(line);
    if (!m || line.startsWith("include")) {
      continue;
    }
    const key = m[1] ?? m[2] ?? "";
    const value = m[3] ?? m[4] ?? "";
    if (key === "default") {
      fallback = value;
    } else {
      values.set(key, value);
    }
  }
  return { values, fallback, body };
}

/** A CSP value from the map as nginx expands it: no chart drop-in, and the asset sources as given. */
function expand(value: string, assetSources: string): string {
  return value.replace(TENANT_ANCESTORS_VAR, "").replace(/ +;/gu, ";").split(ASSET_SOURCES_VAR).join(assetSources);
}

describe("the generated policy with a UI asset origin", () => {
  const csp = mapOf(OUT.maps, "player_one_content_security_policy");
  const sidekick = csp.values.get("10") ?? "";

  it("is today's policy, byte for byte, while the origin is off", () => {
    expect(expand(csp.fallback, "")).toBe(buildControlUiCspHeader({ inlineScriptHashes: HASHES }));
    expect(expand(sidekick, "")).toBe(
      buildControlUiCspHeader({ inlineScriptHashes: HASHES, frameAncestors: [...SIDEKICK_EXTENSION_ORIGINS] }),
    );
  });

  it("is the gateway's policy with the origin once the start script fills the variable in", () => {
    expect(expand(csp.fallback, ` ${ORIGIN}/assets/`)).toBe(
      buildControlUiCspHeader({ inlineScriptHashes: HASHES, assetOrigin: ORIGIN }),
    );
    expect(expand(sidekick, ` ${ORIGIN}/assets/`)).toBe(
      buildControlUiCspHeader({
        inlineScriptHashes: HASHES,
        frameAncestors: [...SIDEKICK_EXTENSION_ORIGINS],
        assetOrigin: ORIGIN,
      }),
    );
    // The CAD worker's own policy never takes it.
    expect(csp.values.get("01")).not.toContain(ASSET_SOURCES_VAR);
    expect(OUT.maps).not.toContain(ASSET_ORIGIN_PLACEHOLDER);
  });

  it("switches on only through the files the start script writes in its own folder", () => {
    const sources = mapOf(OUT.maps, ASSET_SOURCES_VAR.slice(1));
    expect(sources.fallback).toBe("");
    expect(sources.body).toContain(`include  ${RUNTIME_DIR}/asset-sources.conf*;`);
    const shell = mapOf(OUT.maps, UI_SHELL_VAR.slice(1));
    expect(shell.fallback).toBe(SPA_SHELL_URI);
    expect(shell.body).toContain(`include  ${RUNTIME_DIR}/shell.conf*;`);
    // Every page of the app takes the shell from that variable, never /index.html written down.
    const fallback = mapOf(OUT.maps, UI_FALLBACK_VAR.slice(1));
    expect([...fallback.values.values()].filter((v) => v === SPA_SHELL_URI)).toEqual([]);
    expect(fallback.values.get("/")).toBe(UI_SHELL_VAR);
  });

  it("writes the shell for the origin with a placeholder, its inline scripts untouched", () => {
    expect(OUT.entryScript).toBe(ENTRY);
    // Pinned to the built files' bytes, as the gateway's shell is.
    expect(OUT.assetOriginIndexHtml).toContain(
      `src="${ASSET_ORIGIN_PLACEHOLDER}${ENTRY}" integrity="${sriOf(BUNDLE[ENTRY] ?? "")}"`,
    );
    expect(OUT.assetOriginIndexHtml).toContain(
      `href="${ASSET_ORIGIN_PLACEHOLDER}${CSS}" integrity="${sriOf(BUNDLE[CSS] ?? "")}"`,
    );
    expect(OUT.entrySha256Hex).toBe(createHash("sha256").update(BUNDLE[ENTRY] ?? "").digest("hex"));
    expect(OUT.assetOriginIndexHtml).toContain(`href="/__branding__/manifest.webmanifest"`);
    expect(OUT.assetOriginIndexHtml).toContain(`window.__PLAYER_ONE_BOOT__ = "/assets/not-a-tag.js"`);
    expect(computeInlineScriptHashes(OUT.assetOriginIndexHtml)).toEqual(HASHES);
  });

  it("refuses a document that loads an /assets/ file the bundle does not have, whose integrity it cannot pin", () => {
    expect(() => generated(INDEX_HTML.replace(CSS, "/assets/index-gone0000.css"))).toThrow(/cannot pin its integrity/u);
  });

  it("refuses a document with no module entry under /assets/, which the start script could never check", () => {
    expect(() => generated("<html><head><script>1</script></head></html>")).toThrow(/no module entry/u);
  });
});

describe("nginx serves the shell through the switch", () => {
  function exactLocation(uri: string): string {
    const at = CONF.indexOf(`location = ${uri} {`);
    expect(at, `default.conf has no location = ${uri}`).toBeGreaterThan(-1);
    return CONF.slice(at, CONF.indexOf("}", at))
      .split("\n")
      .filter((l) => !/^\s*#/u.test(l))
      .join("\n");
  }

  it("answers / with the shell variable, as the fallback does", () => {
    expect(exactLocation("/")).toContain(`rewrite ^ ${UI_SHELL_VAR} last;`);
  });

  it("serves the rewritten shell from the start script's folder, internally, with the policy", () => {
    const block = exactLocation(ASSET_ORIGIN_SHELL_URI);
    expect(block).toContain("internal;");
    expect(block).toContain(`alias ${RUNTIME_DIR}/index.html;`);
    expect(block).toContain("default_type text/html;");
    expect(block).toContain("include /etc/nginx/player-one/policy-headers.conf;");
    expect(block).toContain('add_header Cache-Control "no-cache" always;');
  });

  it("is wired into the image: the build files, and the start script where the entrypoint runs it", () => {
    expect(DOCKERFILE).toContain(`COPY --from=policy-generator /out/asset-origin ${ASSET_ORIGIN_BUILD_DIR}`);
    expect(DOCKERFILE).toContain(
      "COPY ui/nginx/40-player-one-ui-asset-origin.sh /docker-entrypoint.d/40-player-one-ui-asset-origin.sh",
    );
    expect(DOCKERFILE).toContain("RUN chmod 0755 /docker-entrypoint.d/40-player-one-ui-asset-origin.sh");
    expect(DOCKERFILE).toContain("COPY runtime/src/gateway/control-ui-asset-origin.ts ./src/gateway/");
    // Nothing about any one origin is baked in.
    expect(DOCKERFILE).not.toMatch(/PLAYER_ONE_UI_ASSET_ORIGIN\s*=/u);
  });
});

describe("the start script", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  /**
   * A root holding the build files the image has, and a `wget` on PATH that prints `answer` as busybox's
   * `wget -S` does (to stderr, two spaces in), writes `body` to its `-O` file, and records its arguments.
   */
  function rig(answer: string, body: string = BUNDLE[ENTRY] ?? "") {
    const root = mkdtempSync(path.join(tmpdir(), "player-one-ui-origin-start-"));
    roots.push(root);
    const build = path.join(root, ASSET_ORIGIN_BUILD_DIR);
    mkdirSync(build, { recursive: true });
    writeFileSync(path.join(build, "index.html"), OUT.assetOriginIndexHtml);
    writeFileSync(path.join(build, "entry"), `${OUT.entryScript}\n`);
    writeFileSync(path.join(build, "placeholder"), `${ASSET_ORIGIN_PLACEHOLDER}\n`);
    writeFileSync(path.join(build, "entry.sha256"), `${OUT.entrySha256Hex}\n`);
    const bin = path.join(root, "bin");
    mkdirSync(bin);
    writeFileSync(path.join(root, "answer"), answer);
    writeFileSync(path.join(root, "body"), body);
    writeFileSync(
      path.join(bin, "wget"),
      [
        "#!/bin/sh",
        `printf '%s\\n' "$*" > "${root}/wget-args"`,
        'out=""; while [ $# -gt 0 ]; do [ "$1" = -O ] && out="$2"; shift; done',
        // An endless answer when asked for one: the script must stop reading on its own.
        `if [ -e "${root}/endless" ]; then src=/dev/zero; else src="${root}/body"; fi`,
        `if [ "$out" = - ]; then cat "$src"; elif [ -n "$out" ]; then cp "$src" "$out"; fi`,
        `sed 's/^/  /' "${root}/answer" >&2`,
        "",
      ].join("\n"),
    );
    chmodSync(path.join(bin, "wget"), 0o755);
    const dir = path.join(root, RUNTIME_DIR);
    const run = (origin: string | undefined) =>
      execFileSync("sh", [START_SCRIPT], {
        env: {
          PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
          PLAYER_ONE_UI_ASSET_ORIGIN_TEST_ROOT: root,
          ...(origin === undefined ? {} : { PLAYER_ONE_UI_ASSET_ORIGIN: origin }),
        },
        encoding: "utf8",
      });
    const switchedOn = () => existsSync(path.join(dir, "shell.conf")) || existsSync(path.join(dir, "asset-sources.conf"));
    return { root, dir, run, switchedOn };
  }

  const GOOD = "HTTP/1.1 200 OK\ncontent-type: text/javascript\naccess-control-allow-origin: *";

  it("switches on after a passing check, writing only its own folder", () => {
    const r = rig(GOOD);
    const out = r.run(ORIGIN);
    expect(out).toContain(`serving UI assets from ${ORIGIN}`);
    expect(readFileSync(path.join(r.dir, "asset-sources.conf"), "utf8")).toBe(`on  " ${ORIGIN}/assets/";\n`);
    expect(readFileSync(path.join(r.dir, "shell.conf"), "utf8")).toBe(`on  "${ASSET_ORIGIN_SHELL_URI}";\n`);
    const shell = readFileSync(path.join(r.dir, "index.html"), "utf8");
    expect(shell).toContain(`src="${ORIGIN}${ENTRY}"`);
    expect(shell).not.toContain(ASSET_ORIGIN_PLACEHOLDER);
    expect(computeInlineScriptHashes(shell)).toEqual(HASHES);
    const args = readFileSync(path.join(r.root, "wget-args"), "utf8");
    expect(args).toContain(`${ORIGIN}${ENTRY}`);
    expect(args).toContain("Origin: https://ui-asset-origin-check.invalid");
    // The fetched copy is not kept.
    expect(existsSync(path.join(r.dir, "tmp-entry"))).toBe(false);
  });

  it("stays off when the origin's file is not this build's bytes, however right the answer looks", () => {
    const r = rig(GOOD, "alert(document.cookie);\n");
    const out = r.run(ORIGIN);
    expect(out).toContain("differs from this build's copy");
    expect(r.switchedOn()).toBe(false);
    expect(existsSync(path.join(r.dir, "index.html"))).toBe(false);
  });

  it("stops reading an endless answer at its cap and stays off", () => {
    const r = rig(GOOD);
    writeFileSync(path.join(r.root, "endless"), "");
    const out = r.run(ORIGIN);
    expect(out).toContain("more than 16777216 bytes");
    expect(r.switchedOn()).toBe(false);
    expect(existsSync(path.join(r.dir, "tmp-entry"))).toBe(false);
  });

  it("clears half-written files a killed start left, and none of them can switch anything on", () => {
    const r = rig("HTTP/1.1 503 Service Unavailable");
    mkdirSync(r.dir, { recursive: true });
    for (const name of ["shell.conf.tmp", "asset-sources.conf.tmp", "tmp-shell", "tmp-asset-sources", "tmp-index.html"]) {
      writeFileSync(path.join(r.dir, name), 'on  "/__player_one_ui/asset-origin-shell";\n');
    }
    r.run(ORIGIN);
    expect(readdirSync(r.dir)).toEqual([]);
  });

  it("accepts a CDN that echoes the request's Origin, and a port", () => {
    const r = rig("HTTP/1.1 200 OK\nContent-Type: application/javascript\nAccess-Control-Allow-Origin: https://ui-asset-origin-check.invalid");
    r.run("https://assets.example.com:8443");
    expect(r.switchedOn()).toBe(true);
  });

  it("says nothing and writes nothing when unset", () => {
    const r = rig(GOOD);
    expect(r.run(undefined)).toBe("");
    expect(r.run("   ")).toBe("");
    expect(r.switchedOn()).toBe(false);
    expect(existsSync(path.join(r.root, "wget-args"))).toBe(false);
  });

  it.each([
    "http://assets.example.com",
    "https://assets.example.com/",
    "https://assets.example.com/assets",
    "https://Assets.example.com",
    "https://assets.example.com;script-src *",
    "https://assets.example.com'x",
    "https://assets .example.com",
    "https://assets.example.com:443",
    "https://assets.example.com:99999",
    "https://assets.example.com:0443",
    "https://user@assets.example.com",
    "https://assets.example.com|x",
    "https://assets.example.com\nhttps://evil.example.com",
  ])("refuses %j with one line, before asking anything", (origin) => {
    const r = rig(GOOD);
    const out = r.run(origin);
    expect(out).toMatch(/^player-one-ui-asset-origin: PLAYER_ONE_UI_ASSET_ORIGIN ignored/u);
    expect(out.trim().split("\n")).toHaveLength(1);
    expect(r.switchedOn()).toBe(false);
    expect(existsSync(path.join(r.root, "wget-args"))).toBe(false);
  });

  it.each([
    ["another build", "HTTP/1.1 404 Not Found\ncontent-type: text/html", "answered 404"],
    ["a redirect", "HTTP/1.1 302 Found\nlocation: https://x.example.com/\nHTTP/1.1 200 OK\ncontent-type: text/javascript\naccess-control-allow-origin: *", "answered 302"],
    ["not JavaScript", "HTTP/1.1 200 OK\ncontent-type: text/html\naccess-control-allow-origin: *", "not JavaScript"],
    ["no CORS", "HTTP/1.1 200 OK\ncontent-type: text/javascript", "Access-Control-Allow-Origin"],
    ["no answer", "wget: bad address 'assets.example.com'", "answered nothing"],
  ])("stays off on %s, and says why", (_label, answer, reason) => {
    const r = rig(answer);
    const out = r.run(ORIGIN);
    expect(out).toContain("serving UI assets from this server");
    expect(out).toContain(reason);
    expect(r.switchedOn()).toBe(false);
  });

  it("clears what an earlier start switched on before it checks again", () => {
    const r = rig(GOOD);
    r.run(ORIGIN);
    expect(r.switchedOn()).toBe(true);
    writeFileSync(path.join(r.root, "answer"), "HTTP/1.1 503 Service Unavailable");
    r.run(ORIGIN);
    expect(r.switchedOn()).toBe(false);
    expect(existsSync(path.join(r.dir, "index.html"))).toBe(false);
  });

  it("stays off, and starts, when it cannot write its folder", () => {
    const r = rig(GOOD);
    mkdirSync(path.dirname(r.dir), { recursive: true });
    writeFileSync(r.dir, "a file where the folder should be");
    const out = r.run(ORIGIN);
    expect(out).toContain("cannot write");
    expect(existsSync(path.join(r.dir, "shell.conf"))).toBe(false);
  });
});
