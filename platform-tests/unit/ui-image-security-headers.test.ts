import { readFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { buildControlUiCspHeader, computeInlineScriptHashes } from "../../runtime/src/gateway/control-ui-csp.js";
import { isCompactPresentationRequest } from "../../runtime/src/gateway/control-ui-routing.js";
import { SIDEKICK_EXTENSION_ORIGINS } from "../../runtime/src/gateway/sidekick-extension-origins.js";
import { generate, TENANT_ANCESTORS_VAR } from "../../runtime/scripts/generate-ui-nginx-policy.js";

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
<script type="module" src="/assets/index-abc123.js"></script>
<script>window.__PLAYER_ONE_BOOT__ = Date.now();</script>
</head><body><div id="root"></div></body></html>`;

function generated(html = INDEX_HTML): { maps: string; headers: string } {
  const dir = mkdtempSync(path.join(tmpdir(), "player-one-ui-policy-"));
  const file = path.join(dir, "index.html");
  writeFileSync(file, html, "utf8");
  return generate(file);
}

const OUT = generated();
const HASHES = computeInlineScriptHashes(INDEX_HTML);

// ── A small nginx map evaluator ────────────────────────────────────────────
//
// Only what these maps use: a source of one variable, `~` regular-expression
// keys, exact string keys, and `default`. nginx resolves an exact key first,
// then regular expressions in the order written, then the default. The
// patterns the generator emits are plain enough that PCRE and JavaScript agree
// on them character for character, which was confirmed against nginx 1.24.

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
    entries.push({ key, value, regex: key.startsWith("~") ? new RegExp(key.slice(1), "u") : null });
  }
  if (fallback === null) {
    throw new Error(`map $${variable} has no default`);
  }
  return { source: at[1].replace(/^"|"$/gu, ""), entries, fallback };
}

function evaluate(map: NginxMap, input: string): string {
  for (const e of map.entries) {
    if (e.regex === null && e.key === input) {
      return e.value;
    }
  }
  for (const e of map.entries) {
    if (e.regex?.test(input)) {
      return e.value;
    }
  }
  return map.fallback;
}

const routeMap = parseMap(OUT.maps, "sidekick_presentation");
const cspMap = parseMap(OUT.maps, "player_one_content_security_policy");
const xfoMap = parseMap(OUT.maps, "player_one_x_frame_options");

/** The headers nginx would send for one request line, with no chart drop-in.
 *  A header whose value evaluates to empty is not added at all. */
function headersFor(requestUri: string): { csp: string; xfo: string | undefined } {
  const presentation = evaluate(routeMap, requestUri);
  const csp = evaluate(cspMap, presentation).replace(TENANT_ANCESTORS_VAR, "").replace(/ +;/gu, ";");
  const xfo = evaluate(xfoMap, presentation);
  return { csp, xfo: xfo || undefined };
}

const LOCKED_CSP = buildControlUiCspHeader({ inlineScriptHashes: HASHES });
const SIDEKICK_CSP = buildControlUiCspHeader({
  inlineScriptHashes: HASHES,
  frameAncestors: [...SIDEKICK_EXTENSION_ORIGINS],
});

describe("the generated policy is the one the gateway sends", () => {
  it("reads the route map off $request_uri and nothing else", () => {
    // Not $uri, which try_files rewrites to /index.html, and NOT
    // $arg_presentation, which try_files empties: it splits the args off its
    // own fallback URI and replaces the request's with them, so every SPA
    // route reaches add_header with no arguments. This is the bug the first
    // real nginx run caught, and the reason the source is asserted here.
    expect(routeMap.source).toBe("$request_uri");
    expect(directives(OUT.maps)).not.toContain("$arg_");
    expect(directives(OUT.maps)).not.toContain("$uri");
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
    for (const uri of ["/sidekick?presentation=sidebar", "/chat?presentation=compact", "/sidekick/view?presentation=viewer"]) {
      expect(headersFor(uri), uri).toEqual({ csp: SIDEKICK_CSP, xfo: undefined });
    }
  });

  it("lets a tenant's chart widen the Sidekick routes and nothing else", () => {
    // The chart drops a file into /etc/nginx/player-one/extra.d/; the generated map
    // includes it, and the variable is spliced into frame-ancestors by
    // buildControlUiCspHeader itself, so this file never edits a CSP string.
    expect(OUT.maps).toContain("include  /etc/nginx/player-one/extra.d/*.conf;");
    expect(evaluate(cspMap, "1")).toContain(`${SIDEKICK_EXTENSION_ORIGINS.join(" ")} ${TENANT_ANCESTORS_VAR}`);
    // The locked branch has no tenant variable at all: no chart can widen it.
    expect(cspMap.fallback).not.toContain(TENANT_ANCESTORS_VAR);
    expect(cspMap.fallback).toContain("frame-ancestors 'none'");
  });

  it("carries the extension origins their owner declares", () => {
    for (const origin of SIDEKICK_EXTENSION_ORIGINS) {
      expect(evaluate(cspMap, "1")).toContain(origin);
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
    // The old base an Easy Rider build still loads (ruling 45).
    "/rider?presentation=sidebar&surface=rider-browser",
    "/rider/main/1f2e?presentation=sidebar&surface=rider-desktop&os=macOS",
    "/rider/view?presentation=viewer&kind=image",
    "/rider/main?presentation=compact",
    "/rider/viewer?presentation=viewer",
    "/rider/%2e%2e/admin?presentation=sidebar",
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

describe("the image is wired to use it", () => {
  it("generates the policy in a stage of its own and copies it in", () => {
    // A stage of its own because the generator imports runtime/src/gateway
    // modules and the UI's own build runs tsc over ui/src: an import climbing
    // out of ui/ is what broke the v0.3.169 tag build with TS2307. esbuild
    // bundles it before node sees it, so the UI's type graph is untouched.
    expect(DOCKERFILE).toContain("AS policy-generator");
    expect(DOCKERFILE).toContain("COPY runtime/scripts/generate-ui-nginx-policy.ts ./scripts/");
    expect(DOCKERFILE).toContain("COPY --from=policy-generator /out/policy-maps.conf /etc/nginx/player-one/policy-maps.conf");
    expect(DOCKERFILE).toContain(
      "COPY --from=policy-generator /out/policy-headers.conf /etc/nginx/player-one/policy-headers.conf",
    );
    // The generator hashes the document the image actually serves.
    expect(DOCKERFILE).toContain("COPY --from=builder /build/ui/dist/index.html ./index.html");
    // The bundle is ESM, so it must be .mjs: a .js file is ESM to node only
    // through the syntax detection added in 22.7, and this stage floats on
    // node:22. The generator's own main-module guard is module-identity based
    // for the same reason -- neither should rest on a name or a default.
    expect(DOCKERFILE).toContain("--outfile=generate-ui-nginx-policy.mjs");
    expect(DOCKERFILE).toContain("RUN node generate-ui-nginx-policy.mjs index.html /out");
    expect(DOCKERFILE).not.toContain("generate-ui-nginx-policy.js");
    // Every module the bundle needs must be in the build context.
    for (const mod of ["control-ui-csp", "control-ui-routing", "control-ui-http-utils", "sidekick-extension-origins"]) {
      expect(DOCKERFILE).toContain(`COPY runtime/src/gateway/${mod}.ts ./src/gateway/`);
    }
    // control-ui-routing frames the panel's old base too, named in the canon.
    expect(DOCKERFILE).toContain("COPY runtime/src/canon/legacy-names.ts ./src/canon/");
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

  it("verifies before it publishes, and fails the workflow when verification fails", () => {
    const verifyAt = WORKFLOW.indexOf(SMOKE_SCRIPT);
    expect(verifyAt).toBeGreaterThan(-1);
    for (const pushAt of [...WORKFLOW.matchAll(/^\s*push: true$/gmu)].map((m) => m.index ?? -1)) {
      expect(pushAt).toBeGreaterThan(verifyAt);
    }
    const step = WORKFLOW.slice(WORKFLOW.lastIndexOf("- name:", verifyAt), verifyAt);
    expect(step).not.toContain("if:");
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
    expect(SMOKE).toContain("/assets/deliberately-missing.js");
    // The UI still loads: the served document's hashes are the pinned ones,
    // across the pre-compressed copies brotli_static/gzip_static hand out.
    expect(SMOKE).toContain("inline_script_hashes");
    expect(SMOKE).toMatch(/for enc in identity gzip br/u);
  });
});
