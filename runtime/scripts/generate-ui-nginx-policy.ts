// Node's own types: this script sits outside runtime/tsconfig.json's program (it includes src/, not scripts/),
// so the type-aware lint types it on its own, and without this it knows no `node:` module, `process` or `Buffer`.
/// <reference types="node" />
/**
 * Generate the UI image's security-header policy for nginx.
 *
 *   node generate-ui-nginx-policy.js <built index.html> <out dir>
 *
 * On k8s tenants the web UI is served by nginx in the UI pod and no gateway is
 * in the path, so nginx has to send what `applyControlUiSecurityHeaders` sends
 * on mai and host.example.com (runtime/src/gateway/control-ui.ts). The policy is GENERATED
 * from the same functions the gateway calls rather than transcribed, because a
 * transcription cannot track the part that changes every build: the CSP pins
 * the SHA-256 of each inline script in index.html, and Vite rewrites that file
 * on every build.
 *
 * Owners this reads, so that nothing here is a copy:
 *   - buildControlUiCspHeader / computeInlineScriptHashes  -> the CSP itself
 *   - SIDEKICK_EXTENSION_ORIGINS                              -> who may frame
 *   - SIDEKICK_PRESENTATION_ROUTES                            -> where
 *   - WASM_WORKER_ASSET / buildWasmWorkerCspHeader            -> the 3D
 *     viewer's CAD worker, which runs under a policy of its own
 *   - KNOWN_UI_ROUTE_PREFIXES, ASSET_FILE_EXTENSIONS and
 *     DOWNLOAD_FILE_EXTENSIONS, in classifyUiMiss's order    -> which misses
 *     get the app shell with 200, the shell with 404, or a plain 404 (#9)
 *
 * Two files come out, because nginx takes `map` only in the http context and
 * `add_header` only in server/location:
 *   - policy-maps.conf     the route test and the header values
 *   - policy-headers.conf  the add_header lines, included by every location
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { assetIntegrity } from "../src/gateway/control-ui-asset-integrity.js";
import {
  addAssetIntegrity,
  findIndexHtmlEntryScript,
  rewriteIndexHtmlAssetUrls,
} from "../src/gateway/control-ui-asset-origin.js";
import {
  buildControlUiCspHeader,
  buildWasmWorkerCspHeader,
  computeInlineScriptHashes,
  WASM_WORKER_ASSET,
} from "../src/gateway/control-ui-csp.js";
import {
  ASSET_FILE_EXTENSIONS,
  DOWNLOAD_FILE_EXTENSIONS,
  KNOWN_UI_ROUTE_PREFIXES,
  SIDEKICK_PRESENTATION_ROUTES,
} from "../src/gateway/control-ui-routing.js";
import { SIDEKICK_EXTENSION_ORIGINS } from "../src/gateway/sidekick-extension-origins.js";

/**
 * The nginx variable a tenant's chart may widen, spliced into the Sidekick
 * branch's `frame-ancestors` through the same builder the gateway uses.
 * `sanitizeFrameAncestors` keeps it (no whitespace, no separator), so the
 * builder places it in the directive and this file never does string surgery
 * on a CSP. Empty by default, which leaves one harmless space in the
 * directive; a CSP source list ignores empty tokens.
 */
const TENANT_ANCESTORS_VAR = "$player_one_tenant_frame_ancestors";
const EXTRA_DIR = "/etc/nginx/player-one/extra.d";

/**
 * Where ui/nginx/default.conf sends a request no file answers (#9). The map
 * below picks one; the last argument of `try_files` in `location /` is this
 * variable, and default.conf defines the two internal locations by these
 * exact URIs (platform-tests/unit/ui-image-security-headers.test.ts holds the
 * two files to each other).
 *
 *   SPA_SHELL_URI       a page of the app: the shell, 200, as before
 *   UNKNOWN_ROUTE_URI   a path the app has no page under: the shell, 404
 *   MISSING_FILE_URI    a file nothing serves: a plain 404, never the shell
 */
const UI_FALLBACK_VAR = "$player_one_ui_fallback";
const SPA_SHELL_URI = "/index.html";
const UNKNOWN_ROUTE_URI = "/__player_one_ui/unknown-route";
const MISSING_FILE_URI = "/__player_one_ui/missing-file";

/**
 * The UI asset origin (runtime/src/gateway/control-ui-asset-origin.ts) on this image. The origin is not known at
 * build time: one image serves every installation, and each shared-UI Deployment names its own origin in
 * PLAYER_ONE_UI_ASSET_ORIGIN. So the generator writes the on-state with a placeholder, and the start script
 * (ui/nginx/40-player-one-ui-asset-origin.sh) fills it in, once the origin has answered for this build's entry.
 *
 *   ASSET_ORIGIN_PLACEHOLDER    an origin `parseUiAssetOrigin` accepts, so the gateway's own builders place it
 *   ASSET_SOURCES_VAR           where it sits in the CSP: "" until the start script switches it on, then
 *                               " <origin>/assets/" (path-scoped, as the gateway's), so the off policy is byte
 *                               for byte today's
 *   ASSET_ORIGIN_SHELL_URI      the internal location that serves the rewritten index.html from RUNTIME_DIR
 *   RUNTIME_DIR                 the one place the start script writes, outside the image's own folders, so a
 *                               read-only root still works; empty there means off
 */
const ASSET_ORIGIN_PLACEHOLDER = "https://player-one-ui-asset-origin.invalid";
const ASSET_SOURCES_VAR = "$player_one_ui_asset_sources";
const UI_SHELL_VAR = "$player_one_ui_shell";
const ASSET_ORIGIN_SHELL_URI = "/__player_one_ui/asset-origin-shell";
const RUNTIME_DIR = "/tmp/player-one-ui";
/** In the image: the build-time half the start script reads (Dockerfile.ui copies the generator's asset-origin/). */
const ASSET_ORIGIN_BUILD_DIR = "/etc/nginx/player-one/asset-origin";

/** The CSP with the asset sources as an nginx variable: the gateway's own policy with the placeholder in place. */
function cspWithAssetSources(opts: Parameters<typeof buildControlUiCspHeader>[0]): string {
  const withPlaceholder = buildControlUiCspHeader({ ...opts, assetOrigin: ASSET_ORIGIN_PLACEHOLDER });
  const spliced = withPlaceholder.split(` ${ASSET_ORIGIN_PLACEHOLDER}/assets/`).join(ASSET_SOURCES_VAR);
  // Off, the variable is empty and the header must be exactly the policy without an asset origin. Checked here,
  // at build time, so a change to the builder can never ship a policy nginx would send differently.
  if (
    spliced.split(ASSET_SOURCES_VAR).join("") !== buildControlUiCspHeader(opts) ||
    spliced.includes(ASSET_ORIGIN_PLACEHOLDER)
  ) {
    throw new Error("the asset-origin CSP does not reduce to the gateway's policy when off");
  }
  return spliced;
}

/** A literal path as an anchored regex fragment. */
function escapeRegex(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/**
 * The nginx `map` key matching one presentation route.
 *
 * It tests `$request_uri` and nothing else. Not `$uri`, which the SPA fallback
 * rewrites to /index.html before add_header runs, and NOT `$arg_presentation`,
 * which is empty on exactly the routes that matter: `try_files ... /index.html`
 * splits the args off its own fallback URI and replaces the request's with
 * them, so every SPA route arrives at the header filter with no arguments at
 * all. `$request_uri` is the request line as it arrived and no rewrite touches
 * it. Proven against nginx 1.24 on 2026-09-14; the first CI run against a real
 * nginx caught the `$arg_presentation` version answering 'none' everywhere.
 *
 * The subpath excludes `.` and `%` so a dot segment or an encoded slash cannot
 * dress another page up as a Sidekick route: the gateway resolves `/chat/../admin`
 * and `/chat/%2e%2e/admin` to /admin through `new URL`, while $request_uri
 * keeps the raw line, and ruling both out lands the two in the same place.
 *
 * The query test accepts the flag anywhere in the query string and only as a
 * whole parameter, which is what URLSearchParams gives the gateway.
 */
function routeRegex(base: string, presentation: string): string {
  return `~^${escapeRegex(base)}(/[^?%.]*)?\\?(.*&)?presentation=${escapeRegex(presentation)}(&|$)`;
}

/**
 * The nginx `map` key matching a request for the 3D viewer's CAD worker
 * script, off `$request_uri` like the route map: the gateway's own
 * WASM_WORKER_ASSET (a bundle-relative path) anchored at the root. Every
 * segment is fixed but the version, which takes no slash, percent or other
 * path character, so no other file can be dressed up as the worker; any query
 * is allowed.
 */
function wasmWorkerRegex(): string {
  const { source } = WASM_WORKER_ASSET;
  if (source !== String.raw`^assets\/3d\/occt-import-js@[0-9A-Za-z.+-]+\/dist\/occt-import-js-worker\.js$`) {
    // A changed gateway pattern has to be carried here by hand: nginx sees the raw request line.
    throw new Error(`WASM_WORKER_ASSET changed (${source}): update wasmWorkerRegex`);
  }
  return String.raw`~^/assets/3d/occt-import-js@[0-9A-Za-z.+-]+/dist/occt-import-js-worker\.js(\?|$)`;
}

/**
 * The nginx `map` key matching every path under a known UI route: the first
 * segment, case-insensitively (React Router matches that way, and so does
 * isKnownUiRoutePath), followed by a slash or the end of the path.
 */
function knownRouteRegex(prefixes: readonly string[] = KNOWN_UI_ROUTE_PREFIXES): string {
  return `~*^/(${prefixes.map((p) => escapeRegex(p.slice(1))).join("|")})(/|$)`;
}

/**
 * The nginx `map` key matching a path whose last segment ends in one of these
 * extensions, case-insensitively. At least one character before the dot, as
 * classifyUiMiss reads it: `/x/.pdf` is a hidden name, not a PDF.
 */
function fileLikeRegex(extensions: readonly string[]): string {
  return `~*/[^/]+\\.(${extensions.map((e) => escapeRegex(e.slice(1))).join("|")})$`;
}

function generate(indexHtmlPath: string): {
  maps: string;
  headers: string;
  assetOriginIndexHtml: string;
  entryScript: string;
  /** The entry script's SHA-256 in hex, as busybox's sha256sum prints it, for the start script's compare. */
  entrySha256Hex: string;
} {
  const html = readFileSync(indexHtmlPath, "utf8");
  const inlineScriptHashes = computeInlineScriptHashes(html);
  if (inlineScriptHashes.length === 0) {
    // index.html has carried an inline boot script since the splash landed. If
    // it ever stops, the CSP silently loosens to `script-src 'self'` and the
    // hash pinning this file exists for is gone, so stop instead.
    throw new Error(`${indexHtmlPath} has no inline <script>: refusing to generate a CSP with nothing pinned`);
  }

  const entryScript = findIndexHtmlEntryScript(html);
  if (!entryScript) {
    // The start script asks the asset origin for this file; without one it could never switch on.
    throw new Error(`${indexHtmlPath} has no module entry script under /assets/`);
  }
  // The on-state shell pins every file a tag loads to this build's bytes, as the gateway's does: the built files sit
  // beside index.html (Dockerfile.ui copies the whole dist into this stage).
  const bundleDir = path.dirname(indexHtmlPath);
  const withIntegrity = addAssetIntegrity(html, (assetPath) => assetIntegrity(bundleDir, assetPath));
  if (!withIntegrity) {
    throw new Error(`${indexHtmlPath} loads an /assets/ file that is not beside it: cannot pin its integrity`);
  }
  const entryIntegrity = assetIntegrity(bundleDir, entryScript);
  if (!entryIntegrity) {
    throw new Error(`${entryScript} is not beside ${indexHtmlPath}`);
  }
  const assetOriginIndexHtml = rewriteIndexHtmlAssetUrls(withIntegrity, ASSET_ORIGIN_PLACEHOLDER);
  if (computeInlineScriptHashes(assetOriginIndexHtml).join(" ") !== inlineScriptHashes.join(" ")) {
    throw new Error("rewriting index.html for an asset origin moved its inline-script hashes");
  }

  const lockedCsp = cspWithAssetSources({ inlineScriptHashes });
  const workerCsp = buildWasmWorkerCspHeader();
  const sidekickCsp = cspWithAssetSources({
    inlineScriptHashes,
    frameAncestors: [...SIDEKICK_EXTENSION_ORIGINS, TENANT_ANCESTORS_VAR],
  });

  const banner = [
    "# GENERATED by runtime/scripts/generate-ui-nginx-policy.ts at image build",
    "# time. Do not edit, and do not copy the values anywhere: the CSP pins the",
    "# SHA-256 of index.html's inline scripts, so it is different every build.",
    "#",
    "# This is what runtime/src/gateway/control-ui.ts sends when the gateway",
    "# serves the UI itself. On k8s tenants nginx in the UI pod is the only",
    "# thing that answers, so it has to send the same (easy-32).",
    "",
    "",
  ].join("\n");

  const routes = SIDEKICK_PRESENTATION_ROUTES.map((r) => `    "${routeRegex(r.base, r.presentation)}"  1;`).join("\n");

  const maps = `${banner}# Which Sidekick presentation route this is, if any: ?presentation=<flag> on its
# own base (runtime/src/gateway/control-ui-routing.ts, SIDEKICK_PRESENTATION_ROUTES).
# nginx cannot match a query string in \`location\`, so it is a map.
#
# $request_uri, never $uri or $arg_*: the SPA fallback rewrites $uri and clears
# the arguments before add_header runs. See routeRegex() in the generator.
map $request_uri $sidekick_presentation {
    default  0;
${routes}
}

# Extra frame ancestors this tenant allows, the chart's equivalent of the
# gateway's \`ui.frameAncestors\`. Keyed by host, empty unless the chart writes a
# file here, and it only ever widens the Sidekick routes -- the rest of the UI
# stays 'none' whatever a chart says, exactly as resolveControlUiFrameAncestors
# does. A file holds one \`<host>  "<space-separated origins>";\` line per host.
#
# The chart must render origins only: a value carrying a \`;\` or whitespace-
# separated junk ends up in the header verbatim, because nginx cannot run
# sanitizeFrameAncestors. Same trust level as the tenant config file, and the same duty
# on whoever writes it.
map $host ${TENANT_ANCESTORS_VAR} {
    default  "";
    include  ${EXTRA_DIR}/*.conf;
}

# The 3D viewer's CAD worker script: a dedicated worker takes its CSP from its
# own response, and this one runs under a policy of its own that allows the
# eval its parser needs and nothing else (runtime/src/gateway/control-ui-csp.ts,
# buildWasmWorkerCspHeader). Off $request_uri, as the route map is.
map $request_uri $player_one_wasm_worker {
    default  0;
    "${wasmWorkerRegex()}"  1;
}

# The UI asset origin, when the start script has switched it on
# (ui/nginx/40-player-one-ui-asset-origin.sh): " <origin>" in the CSP's asset
# directives below, and the rewritten index.html as the app shell. Both files
# live in ${RUNTIME_DIR}, which only that script writes, and only once the
# origin has answered for this build's entry script. With no file there the
# variables keep their defaults, and every header and body is today's. A glob
# that matches nothing is not an error.
map "on" ${ASSET_SOURCES_VAR} {
    default  "";
    include  ${RUNTIME_DIR}/asset-sources.conf*;
}
map "on" ${UI_SHELL_VAR} {
    default  ${SPA_SHELL_URI};
    include  ${RUNTIME_DIR}/shell.conf*;
}

# Keyed by both answers: the presentation route, then the worker. A worker
# script is never a presentation route, so "01" is the only worker key.
map "$sidekick_presentation$player_one_wasm_worker" $player_one_content_security_policy {
    default  "${lockedCsp}";
    10       "${sidekickCsp}";
    01       "${workerCsp}";
}

# X-Frame-Options has no origin-list form -- DENY or nothing -- so it is sent
# only where frame-ancestors is 'none' and omitted where the Sidekick extensions
# are allowed, rather than sent contradicting the CSP. nginx does not add a
# header whose value evaluates to the empty string, which is how "omit" is
# spelled here.
map $sidekick_presentation $player_one_x_frame_options {
    default  "DENY";
    1        "";
}

# Where a request goes when no file on disk answers it (#9): the last argument
# of try_files in ui/nginx/default.conf's \`location /\`. A page of the app gets
# the shell with 200 and the app's router takes it from there; a path the app
# has no page under gets the same shell with 404, so a person still sees the
# app's NotFound page while a caller learns nothing was delivered; and a file
# nothing serves gets a plain 404, so a broken download link never looks
# delivered. The route list and the extensions are the gateway's own, and so
# is the order they are checked in (runtime/src/gateway/control-ui-routing.ts,
# classifyUiMiss), which control-ui.ts answers from.
#
# nginx checks a regex in the order written, and the order is the rule: a
# file of the bundle's own kind (a script, a stylesheet, an image, a font) is
# a missing file anywhere; then a path under a known route is a page, whatever
# its last segment, because a chat route can end in a peer's address at a .md
# or .zip domain; then a download (a .pdf, a .zip, an .mp3) is a missing file.
#
# $uri here, unlike the maps above, and on purpose: try_files reads this
# before anything rewrites the request, and $uri is the path nginx decoded and
# normalised, every percent-escape decoded and dot segments resolved. The
# gateway's \`new URL\` resolves the dot segments but decodes nothing, so
# classifyUiMiss decodes the path itself before reading it.
map $uri ${UI_FALLBACK_VAR} {
    default  ${UNKNOWN_ROUTE_URI};
    /        ${UI_SHELL_VAR};
    "${fileLikeRegex(ASSET_FILE_EXTENSIONS)}"  ${MISSING_FILE_URI};
    "${knownRouteRegex()}"  ${UI_SHELL_VAR};
    "${fileLikeRegex(DOWNLOAD_FILE_EXTENSIONS)}"  ${MISSING_FILE_URI};
}
`;

  const headers = `${banner}# Included by the server block AND by every location in ui/nginx/default.conf.
# nginx's add_header is not additive across contexts: a location that sets any
# add_header of its own replaces every one it would have inherited, and several
# locations here set Cache-Control. A single server-level copy would be dropped
# on exactly the routes a browser asks for, silently, with a 200 and no policy.
#
# \`always\` so the policy also rides on responses outside add_header's default
# 2xx/3xx set: the 404 an unmatched /assets/ path returns, the app shell sent
# with 404 for a path the app has no page under, and the plain 404 for a
# missing file (#9).
add_header Content-Security-Policy $player_one_content_security_policy always;
add_header X-Frame-Options $player_one_x_frame_options always;
add_header X-Content-Type-Options "nosniff" always;
add_header Referrer-Policy "no-referrer" always;
# The control UI is an application behind a login, never a page to be found in
# search. Sent on every host this image answers for: the tenant address, a
# bare-metal host, anything. The response header rather than robots.txt,
# because robots.txt only asks a crawler not to fetch and cannot take out what
# is already indexed.
add_header X-Robots-Tag "noindex, nofollow" always;
`;

  const entrySha256Hex = Buffer.from(entryIntegrity.slice("sha256-".length), "base64").toString("hex");
  return { maps, headers, assetOriginIndexHtml, entryScript, entrySha256Hex };
}

function main(): void {
  const [indexHtmlPath, outDir] = process.argv.slice(2);
  if (!indexHtmlPath || !outDir) {
    console.error("usage: generate-ui-nginx-policy.js <built index.html> <out dir>");
    process.exit(2);
  }
  const { maps, headers, assetOriginIndexHtml, entryScript, entrySha256Hex } = generate(indexHtmlPath);
  mkdirSync(path.join(outDir, "asset-origin"), { recursive: true });
  writeFileSync(path.join(outDir, "policy-maps.conf"), maps, "utf8");
  writeFileSync(path.join(outDir, "policy-headers.conf"), headers, "utf8");
  // What the start script fills in and asks for (ASSET_ORIGIN_BUILD_DIR in the image).
  writeFileSync(path.join(outDir, "asset-origin", "index.html"), assetOriginIndexHtml, "utf8");
  writeFileSync(path.join(outDir, "asset-origin", "entry"), `${entryScript}\n`, "utf8");
  writeFileSync(path.join(outDir, "asset-origin", "placeholder"), `${ASSET_ORIGIN_PLACEHOLDER}\n`, "utf8");
  writeFileSync(path.join(outDir, "asset-origin", "entry.sha256"), `${entrySha256Hex}\n`, "utf8");
  console.log(`wrote policy-maps.conf, policy-headers.conf and asset-origin/ to ${outDir}`);
}

export {
  generate,
  routeRegex,
  wasmWorkerRegex,
  knownRouteRegex,
  fileLikeRegex,
  TENANT_ANCESTORS_VAR,
  EXTRA_DIR,
  UI_FALLBACK_VAR,
  SPA_SHELL_URI,
  UNKNOWN_ROUTE_URI,
  MISSING_FILE_URI,
  ASSET_ORIGIN_PLACEHOLDER,
  ASSET_SOURCES_VAR,
  UI_SHELL_VAR,
  ASSET_ORIGIN_SHELL_URI,
  RUNTIME_DIR,
  ASSET_ORIGIN_BUILD_DIR,
};

// Only when run as a program, so the tests can import generate() directly.
// The module-identity check, not a filename match: the Dockerfile runs an
// esbuild bundle of this file, and a bundle under any other name has to keep
// working. A filename guard silently generated nothing when the bundle was
// called something else, which looks exactly like success until the COPY of
// the missing output fails much later.
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main();
}
