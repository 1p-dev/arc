import { mkdirSync, readFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  ASSET_ORIGIN_SHELL_URI,
  ASSET_SOURCES_VAR,
  generate,
  MISSING_FILE_URI,
  SPA_SHELL_URI,
  TENANT_ANCESTORS_VAR,
  UI_FALLBACK_VAR,
  UI_SHELL_VAR,
  UNKNOWN_ROUTE_URI,
} from "../../runtime/scripts/generate-ui-nginx-policy.js";
import {
  buildControlUiCspHeader,
  buildWasmWorkerCspHeader,
  computeInlineScriptHashes,
  isWasmWorkerAsset,
} from "../../runtime/src/gateway/control-ui-csp.js";
import {
  ASSET_FILE_EXTENSIONS,
  classifyUiMiss,
  DOWNLOAD_FILE_EXTENSIONS,
  isCompactPresentationRequest,
  KNOWN_UI_ROUTE_PREFIXES,
} from "../../runtime/src/gateway/control-ui-routing.js";
import { SIDEKICK_EXTENSION_ORIGINS } from "../../runtime/src/gateway/sidekick-extension-origins.js";

/**
 * The UI image's security headers.
 *
 * On k8s tenants nginx in the UI pod is the only thing that answers a browser
 * asking for the web UI, and it used to send no Content-Security-Policy and no
 * X-Frame-Options on any route, so any site could frame a tenant (easy-32).
 * The image now generates the gateway's own policy at build time
 * (runtime/scripts/generate-ui-nginx-policy.ts).
 *
 * This asserts the half a unit test can reach: that what the generator emits is
 * what the gateway would send, and that its route map agrees with the
 * gateway's route rule. The other half -- that nginx SERVES what was generated
 * -- can only be settled by a running nginx, and is
 * scripts/ci/ui-image-framing-smoke.sh in the ui-build workflow.
 *
 * Keeping that division honest matters. The first version of this suite
 * modelled nginx's variables rather than nginx, passed on 36 assertions, and
 * shipped a policy that answered `frame-ancestors 'none'` on every Sidekick route:
 * `try_files ... /index.html` replaces the request's arguments with the
 * fallback URI's (none), so `$arg_presentation` is empty on exactly the routes
 * that matter. No unit test could have caught that, and the first real nginx
 * run did.
 */

const REPO = path.resolve(__dirname, "..", "..");
const SMOKE_SCRIPT = "scripts/ci/ui-image-framing-smoke.sh";
const CONF = readFileSync(path.join(REPO, "ui/nginx/default.conf"), "utf8");
const DOCKERFILE = readFileSync(path.join(REPO, "Dockerfile.ui"), "utf8");
const SMOKE = readFileSync(path.join(REPO, SMOKE_SCRIPT), "utf8");
const WORKFLOW = readFileSync(path.join(REPO, ".github/workflows/ui-build.yml"), "utf8");
const HEADERS_INCLUDE = "include /etc/nginx/player-one/policy-headers.conf;";

/** A config or Dockerfile with its comment lines dropped, so an assertion
 *  about what the file DOES is not satisfied or broken by prose about it. */
function directives(text: string): string {
  return text
    .split("\n")
    .filter((line) => !/^\s*#/u.test(line))
    .join("\n");
}

/** A built index.html with one inline boot script, as Vite emits. */
const INDEX_HTML = `<!doctype html>
<html><head><title>Player One</title>
<script type="module" src="/assets/index-abc12345.js"></script>
<script>window.__PLAYER_ONE_BOOT__ = Date.now();</script>
</head><body><div id="root"></div></body></html>`;

function generated(html = INDEX_HTML): { maps: string; headers: string } {
  const dir = mkdtempSync(path.join(tmpdir(), "player-one-ui-policy-"));
  const file = path.join(dir, "index.html");
  writeFileSync(file, html, "utf8");
  // The entry beside it, as the policy stage has the whole bundle: the asset-origin shell pins its integrity.
  mkdirSync(path.join(dir, "assets"));
  writeFileSync(path.join(dir, "assets", "index-abc12345.js"), "export {};\n", "utf8");
  return generate(file);
}

const OUT = generated();
const HASHES = computeInlineScriptHashes(INDEX_HTML);

// ── A small nginx map evaluator ────────────────────────────────────────────
//
// Only what these maps use: a source of one variable, `~` (case-sensitive) and
// `~*` (case-insensitive) regular-expression keys, exact string keys, and
// `default`. nginx resolves an exact key first, then regular expressions in
// the order written, then the default. The patterns the generator emits are
// plain enough that PCRE and JavaScript agree on them character for
// character, which was confirmed against nginx 1.24.

type NginxMap = { source: string; entries: { key: string; value: string; regex: RegExp | null }[]; fallback: string };

function parseMap(conf: string, variable: string): NginxMap {
  const head = new RegExp(String.raw`map\s+(\S+)\s+\$${variable}\s*\{`, "u");
  const at = head.exec(conf);
  if (!at) {
    throw new Error(`no map defining $${variable}`);
  }
  const bodyStart = at.index + at[0].length;
  const bodyEnd = conf.indexOf("}", bodyStart);
  const entries: NginxMap["entries"] = [];
  let fallback: string | null = null;
  for (const raw of conf.slice(bodyStart, bodyEnd).split("\n")) {
    const line = raw.trim();
    // `include` pulls the chart's drop-in files in; there are none in a test.
    if (!line || line.startsWith("#") || line.startsWith("include")) {
      continue;
    }
    const m = /^(?:"([^"]*)"|(\S+))\s+(?:"(.*)"|([^;\s]*))\s*;$/u.exec(line);
    if (!m) {
      throw new Error(`unparsed line in map $${variable}: ${line}`);
    }
    const key = m[1] ?? m[2] ?? "";
    const value = m[3] ?? m[4] ?? "";
    if (key === "default") {
      fallback = value;
      continue;
    }
    const regex = key.startsWith("~*")
      ? new RegExp(key.slice(2), "iu")
      : key.startsWith("~")
        ? new RegExp(key.slice(1), "u")
        : null;
    entries.push({ key, value, regex });
  }
  if (fallback === null) {
    throw new Error(`map $${variable} has no default`);
  }
  return { source: at[1].replace(/^"|"$/gu, ""), entries, fallback };
}

/**
 * The app shell a map value names, with no UI asset origin switched on: the shell variable is its map's default
 * then (/index.html), which is how every case below reads the image as it serves today. The on-state is
 * ui-image-asset-origin.test.ts.
 */
function offState(value: string): string {
  return value === UI_SHELL_VAR ? parseMap(OUT.maps, UI_SHELL_VAR.slice(1)).fallback : value;
}

function evaluate(map: NginxMap, input: string): string {
  for (const e of map.entries) {
    if (e.regex === null && e.key === input) {
      return offState(e.value);
    }
  }
  for (const e of map.entries) {
    if (e.regex?.test(input)) {
      return offState(e.value);
    }
  }
  return offState(map.fallback);
}

const routeMap = parseMap(OUT.maps, "sidekick_presentation");
const workerMap = parseMap(OUT.maps, "player_one_wasm_worker");
const cspMap = parseMap(OUT.maps, "player_one_content_security_policy");
const xfoMap = parseMap(OUT.maps, "player_one_x_frame_options");
const fallbackMap = parseMap(OUT.maps, UI_FALLBACK_VAR.slice(1));

/** The headers nginx would send for one request line, with no chart drop-in.
 *  A header whose value evaluates to empty is not added at all. */
function headersFor(requestUri: string): { csp: string; xfo: string | undefined } {
  const presentation = evaluate(routeMap, requestUri);
  const worker = evaluate(workerMap, requestUri);
  // Both variables as nginx expands them with no chart drop-in and no asset origin: empty.
  const csp = evaluate(cspMap, `${presentation}${worker}`)
    .replace(TENANT_ANCESTORS_VAR, "")
    .replaceAll(ASSET_SOURCES_VAR, "")
    .replace(/ +;/gu, ";");
  const xfo = evaluate(xfoMap, presentation);
  return { csp, xfo: xfo || undefined };
}

const LOCKED_CSP = buildControlUiCspHeader({ inlineScriptHashes: HASHES });
const SIDEKICK_CSP = buildControlUiCspHeader({
  inlineScriptHashes: HASHES,
  frameAncestors: [...SIDEKICK_EXTENSION_ORIGINS],
});

describe("the generated policy is the one the gateway sends", () => {
  it("gives the 3D viewer's CAD worker its own policy, and nothing else that policy", () => {
    // ui/src/components/workspace/viewers/model/o3dv-libs.ts: OpenCascade needs eval, which the page's policy
    // refuses, so its worker script carries the policy it runs under (buildWasmWorkerCspHeader).
    expect(workerMap.source).toBe("$request_uri");
    expect(cspMap.source).toBe("$sidekick_presentation$player_one_wasm_worker");
    const worker = "/assets/3d/occt-import-js@0.0.22/dist/occt-import-js-worker.js";
    for (const uri of [worker, `${worker}?v=1`]) {
      expect(headersFor(uri), uri).toEqual({ csp: buildWasmWorkerCspHeader(), xfo: "DENY" });
    }
    // The worker's own script is the only one: the parser it loads, any other asset, a dot segment or an encoded
    // byte dressing another file up as the worker, and a worker anywhere else all get the page's policy.
    for (const uri of [
      "/assets/3d/occt-import-js@0.0.22/dist/occt-import-js.js",
      "/assets/3d/occt-import-js@0.0.22/dist/occt-import-js.wasm",
      "/assets/index-abc123.js",
      "/assets/3d/../index-abc123-worker.js",
      "/assets/3d/./x/y-worker.js",
      "/assets/3d/x/..%2f..%2findex-worker.js",
      "/assets/3d/x%2fy-worker.js",
      "/assets/pdf-worker.js",
      "/3d/x/y-worker.js",
      "/assets/3d/x/y-worker.js.map",
      "/assets/3d/draco3d@1.5.7/draco-worker.js",
      "/assets/3d/occt-import-js@0.0.22/dist/other-worker.js",
      "/assets/3d/occt-import-js@0.0.22/x/dist/occt-import-js-worker.js",
      "/assets/3d/occt-import-js@0.0.22%2fdist/occt-import-js-worker.js",
    ]) {
      expect(headersFor(uri), uri).toEqual({ csp: LOCKED_CSP, xfo: "DENY" });
    }
    // And the gateway reads the same file the same way, off the path it serves.
    expect(isWasmWorkerAsset(worker.slice(1))).toBe(true);
    expect(isWasmWorkerAsset("assets/3d/occt-import-js@0.0.22/dist/occt-import-js.js")).toBe(false);
  });

  it("reads the route map off $request_uri and nothing else", () => {
    // Not $uri, which try_files rewrites to /index.html, and NOT
    // $arg_presentation, which try_files empties: it splits the args off its
    // own fallback URI and replaces the request's with them, so every SPA
    // route reaches add_header with no arguments. This is the bug the first
    // real nginx run caught, and the reason the source is asserted here.
    expect(routeMap.source).toBe("$request_uri");
    expect(directives(OUT.maps)).not.toContain("$arg_");
    // $uri is the source of the fallback map alone (#9), which try_files
    // reads before anything rewrites the request; no header decision uses it.
    const uriUses = directives(OUT.maps).match(/\$uri\b/gu) ?? [];
    expect(uriUses).toHaveLength(1);
    expect(fallbackMap.source).toBe("$uri");
  });

  it("is byte-for-byte what buildControlUiCspHeader returns off the same document", () => {
    expect(headersFor("/").csp).toBe(LOCKED_CSP);
    expect(headersFor("/sidekick?presentation=sidebar").csp).toBe(SIDEKICK_CSP);
  });

  it("pins the inline scripts of the document it was given", () => {
    expect(HASHES).toHaveLength(1);
    for (const hash of HASHES) {
      expect(OUT.maps).toContain(`'${hash}'`);
    }
  });

  it("refuses a document with nothing to pin", () => {
    // A CSP with no hashes silently loosens script-src to 'self', which is the
    // whole protection gone, and it would ship looking healthy.
    expect(() => generated("<!doctype html><html><body>no script</body></html>")).toThrow(/no inline <script>/u);
  });

  it("sends X-Frame-Options only where frame-ancestors is 'none'", () => {
    for (const uri of ["/", "/admin", "/chat", "/assets/index-abc123.js"]) {
      expect(headersFor(uri), uri).toEqual({ csp: LOCKED_CSP, xfo: "DENY" });
    }
    for (const uri of [
      "/sidekick?presentation=sidebar",
      "/chat?presentation=compact",
      "/sidekick/view?presentation=viewer",
    ]) {
      expect(headersFor(uri), uri).toEqual({ csp: SIDEKICK_CSP, xfo: undefined });
    }
  });

  it("lets a tenant's chart widen the Sidekick routes and nothing else", () => {
    // The chart drops a file into /etc/nginx/player-one/extra.d/; the generated map
    // includes it, and the variable is spliced into frame-ancestors by
    // buildControlUiCspHeader itself, so this file never edits a CSP string.
    expect(OUT.maps).toContain("include  /etc/nginx/player-one/extra.d/*.conf;");
    expect(evaluate(cspMap, "10")).toContain(`${SIDEKICK_EXTENSION_ORIGINS.join(" ")} ${TENANT_ANCESTORS_VAR}`);
    // The locked branch has no tenant variable at all: no chart can widen it.
    expect(cspMap.fallback).not.toContain(TENANT_ANCESTORS_VAR);
    expect(cspMap.fallback).toContain("frame-ancestors 'none'");
  });

  it("carries the extension origins their owner declares", () => {
    for (const origin of SIDEKICK_EXTENSION_ORIGINS) {
      expect(evaluate(cspMap, "10")).toContain(origin);
    }
  });

  it("sends the rest of what the gateway sends", () => {
    expect(OUT.headers).toContain('add_header X-Content-Type-Options "nosniff" always;');
    expect(OUT.headers).toContain('add_header Referrer-Policy "no-referrer" always;');
    // The control UI is never meant to be found in search. It rides the same
    // included file, so every location sends it, not only the server block.
    expect(OUT.headers).toContain('add_header X-Robots-Tag "noindex, nofollow" always;');
    expect(OUT.headers).toContain("add_header Content-Security-Policy $player_one_content_security_policy always;");
    expect(OUT.headers).toContain("add_header X-Frame-Options $player_one_x_frame_options always;");
  });
});

describe("the generated route map and the gateway's route rule agree", () => {
  // control-ui.ts parses the request line with `new URL` before the route rule
  // sees it, so dot segments and %2e are already resolved; nginx's map sees the
  // raw line. Both answers must come out the same.
  function gatewayFramesIt(requestUri: string): boolean {
    const url = new URL(requestUri, "http://localhost");
    return isCompactPresentationRequest({ basePath: "", pathname: url.pathname, search: url.search });
  }

  it.each([
    "/chat/main?presentation=compact",
    "/chat/agent/main/aa/1f2e?presentation=compact&surface=sidekick-desktop&os=Windows",
    "/chat?presentation=compact",
    "/chat/main",
    "/chat/main?presentation=full",
    "/admin/gateway?presentation=compact",
    "/?presentation=compact",
    "/chatter?presentation=compact",
    "/sidekick/main?presentation=sidebar",
    "/sidekick/main/1f2e?presentation=sidebar&surface=sidekick-desktop&os=macOS",
    "/sidekick?presentation=sidebar",
    "/sidekick/main",
    "/chat/main?presentation=sidebar",
    "/sidekick/main?presentation=compact",
    "/riderless?presentation=sidebar",
    "/sidekick/view?presentation=viewer&kind=image",
    "/sidekick/main?presentation=viewer",
    "/sidekick/view?presentation=sidebar",
    // Retired Easy Rider routes must no longer be framed.
    "/rider?presentation=sidebar&surface=rider-browser",
    "/rider/main/1f2e?presentation=sidebar&surface=rider-desktop&os=macOS",
    "/rider/view?presentation=viewer&kind=image",
    // The flag is a whole parameter, wherever it sits in the query.
    "/chat/main?surface=sidekick-browser&presentation=compact",
    "/chat/main?xpresentation=compact",
    "/chat/main?presentation=compactly",
    // Dot segments: the gateway resolves these to /admin, and the `.`/`%`
    // exclusion in the map lands in the same place.
    "/chat/../admin?presentation=compact",
    "/chat/%2e%2e/admin?presentation=compact",
    "/sidekick/%2e%2e/admin?presentation=sidebar",
  ])("%s", (requestUri) => {
    expect(headersFor(requestUri).csp === SIDEKICK_CSP).toBe(gatewayFramesIt(requestUri));
  });

  it.each(["/chat/..%2fadmin?presentation=compact", "/sidekick/..%2fadmin?presentation=sidebar"])(
    "is never more permissive than the gateway: %s",
    (requestUri) => {
      // `new URL` leaves an encoded slash alone, so the gateway reads these as
      // /chat routes; the map rules out `%` in a subpath and closes them.
      // Neither serves /admin, so this is a narrowing, not a fix.
      expect(headersFor(requestUri).csp).toBe(LOCKED_CSP);
    },
  );
});

describe("a path nothing resolves is told apart from a page (#9)", () => {
  // An unknown page path used to answer 200 with the app shell, so a broken
  // file or download link looked delivered. The generated map decides where a
  // miss goes, from the gateway's own route list and extensions; this holds
  // its answer to the gateway's rule, and default.conf to the map. That nginx
  // really answers that way is the smoke's half.

  /**
   * Where the gateway's control-ui.ts sends a miss, from the bytes the client
   * sent: its `new URL` pathname, read by classifyUiMiss.
   */
  function gatewayFallback(raw: string): string {
    const miss = classifyUiMiss(new URL(raw, "http://localhost").pathname);
    return miss === "missing-file" ? MISSING_FILE_URI : miss === "page" ? SPA_SHELL_URI : UNKNOWN_ROUTE_URI;
  }

  /**
   * The `$uri` nginx hands the map for the same bytes: every escape decoded,
   * repeated slashes merged and dot segments resolved. A model, as the map
   * evaluator is; the smoke sends these bytes to a real nginx.
   */
  function nginxUri(raw: string): string {
    const parts = decodeURIComponent(raw).split("/");
    const segments: string[] = [];
    for (const part of parts) {
      if (part === "..") {
        segments.pop();
      } else if (part !== "" && part !== ".") {
        segments.push(part);
      }
    }
    const last = parts[parts.length - 1];
    const trailingSlash = parts.length > 1 && (last === "" || last === "." || last === "..");
    return `/${segments.join("/")}${trailingSlash && segments.length > 0 ? "/" : ""}`;
  }

  /** Where the generated map sends the request the client sent as `raw`. */
  function nginxFallback(raw: string): string {
    return evaluate(fallbackMap, nginxUri(raw));
  }

  it.each([
    "/",
    "/chat",
    "/chat/",
    "/chat/main",
    "/chat/agent/main/aa/0f2c",
    "/CHAT/main",
    "/admin",
    "/admin/models/routing",
    "/admin/does-not-exist",
    "/project",
    "/project/knowledge/workspaces",
    "/projects/old",
    "/sidekick/view",
    "/rider/main",
    "/connect-device",
    "/test-bootstrap",
    "/settings/models",
    "/manage/vault/requests",
    "/usage",
    "/voice",
    "/agents/jane.doe",
    "/settings/v1.2",
    "/chat/foo.html",
    "/this-path-does-not-exist-xyz123",
    "/user/jane.doe",
    "/v1/models",
    "/v2.0",
    "/chatter",
    "/admins",
    "/x/chat",
    "/webchat/foo.html",
    "/nope/",
    "/x.pdf",
    "/chat/report.pdf",
    "/chat.pdf",
    "/admin/export.CSV",
    "/downloads/archive.zip",
    "/audio/clip.mp3",
    "/a/b.mp4",
    "/assets/index-abc123.js",
    "/robots.txt",
    "/.env",
    "/x/.pdf",
    "/archive.tar.gz",
    "/..pdf",
    "/chat/missing.js",
    "/admin/logo.PNG",
    "/admin/export.csv",
    "/chat/agent/main/email/default/direct/jane%40clinic.md",
    "/sidekick/main/key/agent/main/email/default/direct/jane%40files.zip",
    "/files/jane%40clinic.md",
    // The bytes a client sends, escapes and all: the gateway reads them through
    // `new URL` and classifyUiMiss, nginx through its decoded $uri.
    "/chat/report%2Epdf",
    "/chat/missing%2Ejs",
    "/foo%2Epdf",
    "/admin%2Fx",
    "/x%2Fchat",
    "/%2Fchat/main",
    "/%63hat/main",
    "/x%2F.pdf",
    "/report%2Fx.pdf",
    "/chat/%2e%2e/x.pdf",
    "/chat/../admin",
  ])("sends %s where the gateway does", (raw) => {
    expect(nginxFallback(raw)).toBe(gatewayFallback(raw));
  });

  it("is a page for a chat whose peer is at a domain named like a file", () => {
    // .md, .zip and .mov are internet domains as well as file kinds, and a
    // chat route ends in the peer of its session key.
    for (const raw of [
      "/chat/agent/main/email/default/direct/jane%40clinic.md",
      "/chat/agent/main/email/default/direct/jane%40files.zip",
      "/chat/agent/main/email/default/direct/jane%40studio.mov",
      "/sidekick/main/key/agent/main/email/default/direct/jane%40clinic.md",
    ]) {
      expect(nginxFallback(raw), raw).toBe(SPA_SHELL_URI);
      expect(gatewayFallback(raw), raw).toBe(SPA_SHELL_URI);
    }
  });

  it("is a page under every known route, whatever its case", () => {
    for (const prefix of KNOWN_UI_ROUTE_PREFIXES) {
      for (const uri of [prefix, `${prefix}/`, `${prefix}/deeper/still`, prefix.toUpperCase()]) {
        expect(evaluate(fallbackMap, uri), uri).toBe(SPA_SHELL_URI);
      }
      expect(evaluate(fallbackMap, `${prefix}x`), `${prefix}x`).toBe(UNKNOWN_ROUTE_URI);
    }
  });

  it("is a missing file for an asset anywhere, and for a download outside the routes only", () => {
    for (const ext of ASSET_FILE_EXTENSIONS) {
      for (const uri of [`/report${ext}`, `/chat/report${ext}`, `/nowhere/REPORT${ext.toUpperCase()}`]) {
        expect(evaluate(fallbackMap, uri), uri).toBe(MISSING_FILE_URI);
      }
    }
    for (const ext of DOWNLOAD_FILE_EXTENSIONS) {
      for (const uri of [`/report${ext}`, `/nowhere/REPORT${ext.toUpperCase()}`]) {
        expect(evaluate(fallbackMap, uri), uri).toBe(MISSING_FILE_URI);
      }
      expect(evaluate(fallbackMap, `/chat/report${ext}`), ext).toBe(SPA_SHELL_URI);
    }
    // Not a file: an extension that is not listed, and a trailing slash.
    expect(evaluate(fallbackMap, "/chat/report.js/")).toBe(SPA_SHELL_URI);
    expect(evaluate(fallbackMap, "/chat/jane.doe")).toBe(SPA_SHELL_URI);
  });

  it("is what location / falls back to when no file answers", () => {
    const root = CONF.slice(CONF.search(/^\s*location \/ \{$/mu));
    const block = root.slice(0, root.indexOf("}"));
    expect(block).toContain(`try_files $uri $uri/ ${UI_FALLBACK_VAR};`);
    expect(directives(CONF)).not.toMatch(/try_files[^;]*\/index\.html;/u);
  });

  /** One location block of default.conf, by its exact URI, comments dropped. */
  function exactLocation(uri: string): string {
    const head = `location = ${uri} {`;
    const at = CONF.indexOf(head);
    expect(at, `default.conf has no ${head}`).toBeGreaterThan(-1);
    return directives(CONF.slice(at, CONF.indexOf("}", at)));
  }

  it("answers an unknown route with the shell and the status kept at 404", () => {
    const block = exactLocation(UNKNOWN_ROUTE_URI);
    expect(block).toContain("internal;");
    // Not `error_page 404 = /index.html`, which would turn the shell back into a 200. The shell is the variable
    // the fallback map uses too: /index.html, or the copy on the UI asset origin once that is switched on.
    expect(block).toContain(`error_page 404 ${UI_SHELL_VAR};`);
    expect(block).toMatch(/return 404;/u);
    expect(block).toContain(HEADERS_INCLUDE);
  });

  it("answers a missing file with a plain 404, never the shell", () => {
    const block = exactLocation(MISSING_FILE_URI);
    expect(block).toContain("internal;");
    expect(block).toContain('return 404 "Not Found";');
    expect(block).toContain("default_type text/plain;");
    expect(block).not.toContain("error_page");
    expect(block).not.toContain("index.html");
    expect(block).toContain(HEADERS_INCLUDE);
  });

  it("keeps Cache-Control on the 404s the shell's location serves, and off the asset 404s", () => {
    // error_page re-enters `location /` for /index.html, so its Cache-Control
    // needs `always` to reach the 404 shell. The asset locations must NOT have
    // it: a missing hashed file would otherwise be cached as a 404 for a year.
    const blocks = CONF.split(/^\s*location\s/mu).slice(1);
    for (const block of blocks) {
      const head = block.slice(0, block.indexOf("{")).trim();
      const body = directives(block.slice(0, block.indexOf("}")));
      const cache = body.split("\n").filter((l) => l.includes("add_header Cache-Control"));
      const servesShellOr404 =
        head === "/" ||
        head === `= ${UNKNOWN_ROUTE_URI}` ||
        head === `= ${MISSING_FILE_URI}` ||
        head === `= ${ASSET_ORIGIN_SHELL_URI}`;
      for (const line of cache) {
        expect(line.trim().endsWith(" always;"), `${head}: ${line.trim()}`).toBe(servesShellOr404);
      }
    }
  });

  it("names internal locations that are neither routes nor files", () => {
    // Otherwise a fallback could land on a URI the map sends somewhere else.
    for (const uri of [UNKNOWN_ROUTE_URI, MISSING_FILE_URI, ASSET_ORIGIN_SHELL_URI]) {
      expect(classifyUiMiss(uri), uri).toBe("unknown-route");
    }
  });
});

describe("the image is wired to use it", () => {
  it("generates the policy in a stage of its own and copies it in", () => {
    // A stage of its own because the generator imports runtime/src/gateway
    // modules and the UI's own build runs tsc over ui/src: an import climbing
    // out of ui/ is what broke the v0.3.169 tag build with TS2307. esbuild
    // bundles it before node sees it, so the UI's type graph is untouched.
    expect(DOCKERFILE).toContain("AS policy-generator");
    expect(DOCKERFILE).toContain("COPY runtime/scripts/generate-ui-nginx-policy.ts ./scripts/");
    expect(DOCKERFILE).toContain(
      "COPY --from=policy-generator /out/policy-maps.conf /etc/nginx/player-one/policy-maps.conf",
    );
    expect(DOCKERFILE).toContain(
      "COPY --from=policy-generator /out/policy-headers.conf /etc/nginx/player-one/policy-headers.conf",
    );
    // The generator hashes the document the image actually serves.
    expect(DOCKERFILE).toContain("COPY --from=builder /build/ui/dist ./dist");
    // The bundle is ESM, so it must be .mjs: a .js file is ESM to node only
    // through the syntax detection added in 22.7, and this stage floats on
    // node:22. The generator's own main-module guard is module-identity based
    // for the same reason -- neither should rest on a name or a default.
    expect(DOCKERFILE).toContain("--outfile=generate-ui-nginx-policy.mjs");
    expect(DOCKERFILE).toContain("RUN node generate-ui-nginx-policy.mjs dist/index.html /out");
    expect(DOCKERFILE).not.toContain("generate-ui-nginx-policy.js");
    // Every module the bundle needs must be in the build context.
    for (const mod of ["control-ui-csp", "control-ui-routing", "control-ui-http-utils", "sidekick-extension-origins"]) {
      expect(DOCKERFILE).toContain(`COPY runtime/src/gateway/${mod}.ts ./src/gateway/`);
    }
    // The chart's drop-in directory has to exist, or nginx's include glob has
    // nothing to match and a chart mount lands somewhere nginx never reads.
    expect(DOCKERFILE).toContain("RUN mkdir -p /etc/nginx/player-one/extra.d");
  });

  it("writes no policy of its own", () => {
    // The CSP pins hashes that change every build, so any copy is wrong by the
    // next commit. The served config may only include the generated files.
    expect(CONF).toContain("include /etc/nginx/player-one/policy-maps.conf;");
    expect(directives(CONF)).not.toContain("frame-ancestors");
    expect(directives(CONF)).not.toContain("chrome-extension://");
    expect(directives(CONF)).not.toContain("add_header Content-Security-Policy");
    expect(directives(DOCKERFILE)).not.toContain("frame-ancestors");
    expect(directives(DOCKERFILE)).not.toContain("chrome-extension://");
  });

  it("sends the headers from every location, not only the server block", () => {
    // nginx's add_header is not additive across contexts: a location that sets
    // one of its own replaces every add_header it would have inherited, and
    // several locations here set Cache-Control.
    const locations = CONF.split("\n").filter((l) => /^\s*location\s/u.test(l));
    expect(locations.length).toBeGreaterThan(0);
    const blocks = CONF.split(/^\s*location\s[^\n]*\{$/mu).slice(1);
    expect(blocks).toHaveLength(locations.length);
    for (const [i, block] of blocks.entries()) {
      expect(block.slice(0, block.indexOf("}")), locations[i].trim()).toContain(HEADERS_INCLUDE);
    }
    const serverAt = CONF.indexOf("server {");
    const firstLocationAt = CONF.slice(serverAt).search(/^\s*location\s/mu) + serverAt;
    expect(CONF.slice(serverAt, firstLocationAt)).toContain(HEADERS_INCLUDE);
  });

  it("registers .webmanifest as application/manifest+json at http level without replacing mime.types", () => {
    const serverAt = CONF.indexOf("server {");
    expect(serverAt).toBeGreaterThan(-1);
    const httpLevel = directives(CONF.slice(0, serverAt));
    const serverLevel = directives(CONF.slice(serverAt));
    expect(httpLevel).toMatch(/types\s*\{[^}]*application\/manifest\+json\s+webmanifest;/u);
    expect(serverLevel).not.toMatch(/\btypes\s*\{/u);
  });
});

describe("a running nginx is the gate before publishing", () => {
  it("runs on a release tag or by hand, never on a push to main (operator, 2026-10-16)", () => {
    const triggers = WORKFLOW.slice(WORKFLOW.indexOf("on:"), WORKFLOW.indexOf("concurrency:"));
    expect(triggers).not.toMatch(/branches:/u);
    expect(triggers).not.toContain("pull_request");
    expect(triggers).toContain("- 'v*'");
    expect(triggers).toContain("workflow_dispatch:");
    expect(triggers).toContain("ref:");
  });

  it("verifies before it publishes on both amd64 and arm64, and fails the workflow when verification fails", () => {
    for (const jobName of ["build-amd64", "build-arm64"] as const) {
      const start = WORKFLOW.indexOf(`\n  ${jobName}:\n`);
      expect(start, `${jobName} job`).toBeGreaterThan(-1);
      const nextJob = WORKFLOW.slice(start + 1).search(/\n  [a-zA-Z0-9_-]+:\n/u);
      const jobBlock = nextJob >= 0 ? WORKFLOW.slice(start, start + 1 + nextJob) : WORKFLOW.slice(start);

      const verifyAt = jobBlock.indexOf(SMOKE_SCRIPT);
      expect(verifyAt, `${jobName} runs ${SMOKE_SCRIPT}`).toBeGreaterThan(-1);
      const pushes = [...jobBlock.matchAll(/(?:^\s*push:\s*true$|\bpush=true\b)/gmu)];
      expect(pushes.length, `${jobName} has a push step`).toBeGreaterThan(0);
      for (const push of pushes) {
        expect(push.index ?? -1, `${jobName} pushes only after verification`).toBeGreaterThan(verifyAt);
      }
      const step = jobBlock.slice(jobBlock.lastIndexOf("- name:", verifyAt), verifyAt);
      expect(step, `${jobName} verify step is unconditional`).not.toContain("if:");
    }
    expect(SMOKE).toContain("set -euo pipefail");
    expect(SMOKE).toMatch(/if \[ "\$fails" -gt 0 \]; then[\s\S]*?exit 1/u);
  });

  it("asserts what only a running nginx can settle", () => {
    // It compares against the policy read out of the image rather than a copy
    // here, so the smoke proves nginx SERVES what was generated; this file
    // proves what was generated is what the gateway sends.
    expect(SMOKE).toContain("GENERATED_LOCKED");
    expect(SMOKE).toContain("GENERATED_SIDEKICK");
    expect(SMOKE).toContain("nginx -t");
    expect(SMOKE).toContain("/etc/nginx/player-one/extra.d");
    // curl resolves `..` before sending unless told not to.
    expect(SMOKE).toContain("--path-as-is");
    expect(SMOKE).toContain("/chat/../admin?presentation=compact");
    // The locations that set their own Cache-Control lose the policy first.
    expect(SMOKE).toContain("/manifest.json");
    expect(SMOKE).toContain("/manifest.webmanifest");
    expect(SMOKE).toContain("application/manifest+json");
    expect(SMOKE).toContain("/assets/deliberately-missing.js");
    // The UI still loads: the served document's hashes are the pinned ones,
    // across the pre-compressed copies brotli_static/gzip_static hand out.
    expect(SMOKE).toContain("inline_script_hashes");
    expect(SMOKE).toMatch(/for enc in identity gzip br/u);
    // #9: the status of each kind of path, and what each 404 carries. Which
    // answer a miss gets is try_files and error_page, which only nginx runs.
    expect(SMOKE).toContain('check "/chat/main" "$GENERATED_LOCKED" "DENY" 200');
    expect(SMOKE).toContain('check "/this-path-does-not-exist-xyz123" "$GENERATED_LOCKED" "DENY" 404');
    expect(SMOKE).toContain('check "/settings/models" "$GENERATED_LOCKED" "DENY" 200');
    expect(SMOKE).toContain('check "/sidekick?presentation=sidebar" "$GENERATED_SIDEKICK" "ABSENT" 200');
    expect(SMOKE).toContain('check "/x.pdf" "$GENERATED_LOCKED" "DENY" 404');
    expect(SMOKE).toContain('check "/chat/missing.js" "$GENERATED_LOCKED" "DENY" 404');
    expect(SMOKE).toContain('body_check "/chat/agent/main/email/default/direct/jane%40clinic.md" 200 SHELL');
    expect(SMOKE).toContain('body_check "/chat/missing%2Ejs" 404 PLAIN');
    expect(SMOKE).toContain('body_check "/this-path-does-not-exist-xyz123" 404 SHELL');
    expect(SMOKE).toContain('body_check "/x.pdf" 404 PLAIN');
    // Runnable against a server that is already up, from the policy it runs.
    expect(SMOKE).toContain("PLAYER_ONE_UI_SMOKE_POLICY_MAPS");
  });
});
