/**
 * Arc sends no telemetry (Frank, 25 Nov 2026: "make sure we're not doing any
 * telemetry and packages we use are marked as not allowing it", A-1125-41).
 * This reads the whole tree and fails when:
 *
 * - a lockfile, package.json or Python or Go manifest brings in a known
 *   telemetry, analytics or crash-reporting SDK;
 * - a build tool with telemetry of its own is used without its opt-out;
 * - a package manager's update notifier or Traefik's version check is turned
 *   back on;
 * - `ui/index.html` names an outside host it does not already have.
 *
 * Its limits (review of #303, 25 Nov 2026): it is a denylist of names, so it
 * misses a telemetry SDK under a name it does not know, a package that phones
 * home without being an analytics SDK, and an outside host a script or a
 * component reaches at run time rather than one named in `ui/index.html`. A
 * stronger guard (an allowlist of outside hosts, or a scan of what the
 * lockfiles' packages reach) is the follow-up after the beta (A-1125-56).
 *
 * The audit behind it, one line per thing that can send: Websites workspace
 * `arc/work/telemetry-audit/packages.md` (third-party telemetry opt-out policy:
 * no third-party analytics or crash-reporting SDKs are shipped).
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "..", "..");

function tracked(pattern: RegExp): string[] {
  return execFileSync("git", ["ls-files"], { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
    .split("\n")
    .filter((file) => file && pattern.test(file) && !file.includes("node_modules/"));
}

function read(file: string): string {
  return fs.readFileSync(path.join(ROOT, file), "utf8");
}

/** Known telemetry, analytics and crash-reporting SDKs, by package name. */
const TELEMETRY_SDKS: readonly RegExp[] = [
  /^@sentry\//,
  /^@sentry-internal\//,
  /^sentry-/,
  /^posthog(-|$)/,
  /^@posthog\//,
  /^mixpanel/,
  /^@segment\//,
  /^analytics-node$/,
  /^@datadog\//,
  /^dd-trace$/,
  /^datadog-/,
  /^@amplitude\//,
  /^amplitude-js$/,
  /^applicationinsights$/,
  /^@microsoft\/applicationinsights/,
  /^@azure\/monitor-/,
  /^newrelic$/,
  /^@newrelic\//,
  /^@bugsnag\//,
  /^bugsnag/,
  /^rollbar$/,
  /^logrocket/,
  /^@hotjar\//,
  /^@fullstory\//,
  /^heap-api$/,
  /^@heap\//,
  /^react-ga4?$/,
  /^@google-analytics\//,
  /^@vercel\/analytics$/,
  /^@vercel\/speed-insights$/,
  /^@firebase\/analytics$/,
  /^@statsig\//,
  /^statsig-/,
  /^@vscode\/extension-telemetry$/,
  /^elastic-apm-node$/,
  /^@honeycombio\//,
  /^@opentelemetry\//,
];

/** Python and Go names of the same kind. */
const TELEMETRY_SDKS_PY_GO: readonly RegExp[] = [
  /^sentry-sdk$/,
  /^posthog$/,
  /^mixpanel$/,
  /^segment-analytics-python$/,
  /^analytics-python$/,
  /^ddtrace$/,
  /^datadog$/,
  /^amplitude-analytics$/,
  /^newrelic$/,
  /^rollbar$/,
  /^bugsnag$/,
  /^opentelemetry-exporter/,
  /^opentelemetry-sdk$/,
  /^github\.com\/getsentry\//,
  /^gopkg\.in\/DataDog\//,
  /^github\.com\/DataDog\//,
  /^github\.com\/posthog\//,
];

/**
 * Packages a pattern above matches that are allowed, each with why. Adding one
 * here is a decision: say who made it.
 */
const ALLOWED: Record<string, string> = {
  // The `@opentelemetry/*` SDK is Arc's own diagnostics export
  // (runtime/extensions/diagnostics-otel): a bundled plugin that is off unless
  // enabled, behind diagnostics.enabled and diagnostics.otel.enabled, and it
  // exports only to an endpoint the operator gives it (no vendor). The
  // `@opentelemetry/api` package alone (msteams, through
  // @microsoft/agents-telemetry) records spans with no exporter.
  "@opentelemetry/*": "diagnostics-otel: off by default, the operator's own endpoint only",
};

function allowed(name: string): boolean {
  return Object.keys(ALLOWED).some((key) => (key.endsWith("/*") ? name.startsWith(key.slice(0, -1)) : name === key));
}

/** Every package name a JavaScript lockfile or manifest names. */
function jsPackageNames(file: string): Set<string> {
  const names = new Set<string>();
  const text = read(file);
  if (file.endsWith("pnpm-lock.yaml")) {
    // `  name@1.2.3:` and `  '@scope/name@1.2.3(peer@x)':` under packages and snapshots.
    for (const match of text.matchAll(/^ {2}'?(@?[^@'\s:][^@'\s:]*)@[^\s:]/gm)) names.add(match[1]);
    // `      name: ^1.2.3` under importers' dependencies.
    for (const match of text.matchAll(/^ {6}'?(@?[a-z0-9][\w./-]*)'?:\s*$/gim)) names.add(match[1]);
    return names;
  }
  const json = JSON.parse(text) as {
    packages?: Record<string, unknown>;
    dependencies?: Record<string, unknown>;
    devDependencies?: Record<string, unknown>;
    optionalDependencies?: Record<string, unknown>;
    peerDependencies?: Record<string, unknown>;
  };
  for (const key of Object.keys(json.packages ?? {})) {
    const at = key.lastIndexOf("node_modules/");
    if (at >= 0) names.add(key.slice(at + "node_modules/".length));
  }
  for (const group of [json.dependencies, json.devDependencies, json.optionalDependencies, json.peerDependencies]) {
    for (const name of Object.keys(group ?? {})) names.add(name);
  }
  return names;
}

/** Package names from requirements.txt, pyproject.toml and go.mod. */
function pyGoPackageNames(file: string): Set<string> {
  const names = new Set<string>();
  for (const raw of read(file).split("\n")) {
    const line = raw.replace(/#.*/, "").trim();
    if (!line) continue;
    if (file.endsWith("go.mod")) {
      const match = /^(?:require\s+)?([\w.-]+\.[\w.-]+\/[\w./-]+)\s+v/.exec(line);
      if (match) names.add(match[1]);
      continue;
    }
    const match = /^["']?([A-Za-z0-9][A-Za-z0-9._-]*)/.exec(line);
    if (match && !line.startsWith("[") && !/^[\w-]+\s*=/.test(line)) names.add(match[1].toLowerCase());
  }
  return names;
}

/** The telemetry SDKs in a set of names, minus the allowed ones. */
function telemetrySdks(names: Iterable<string>, patterns: readonly RegExp[] = TELEMETRY_SDKS): string[] {
  return [...names].filter((name) => patterns.some((pattern) => pattern.test(name)) && !allowed(name)).sort();
}

const JS_MANIFESTS = tracked(/(^|\/)(package-lock\.json|pnpm-lock\.yaml|package\.json)$/);
const PY_GO_MANIFESTS = tracked(/(^|\/)(requirements[^/]*\.txt|pyproject\.toml|go\.mod)$/);

describe("no telemetry SDK in Arc's dependencies (A-1125-41)", () => {
  it("reads real manifests, so an empty answer is not a parser that found nothing", () => {
    expect(JS_MANIFESTS).toEqual(expect.arrayContaining(["runtime/pnpm-lock.yaml", "ui/package-lock.json"]));
    expect(jsPackageNames("runtime/pnpm-lock.yaml").has("vitest")).toBe(true);
    expect(jsPackageNames("ui/package-lock.json").has("react")).toBe(true);
    expect(telemetrySdks(["@sentry/node", "posthog-js", "react", "@opentelemetry/sdk-node"])).toEqual([
      "@sentry/node",
      "posthog-js",
    ]);
  });

  for (const file of JS_MANIFESTS) {
    it(`${file} brings in no telemetry SDK`, () => {
      expect(telemetrySdks(jsPackageNames(file))).toEqual([]);
    });
  }

  for (const file of PY_GO_MANIFESTS) {
    it(`${file} brings in no telemetry SDK`, () => {
      expect(telemetrySdks(pyGoPackageNames(file), TELEMETRY_SDKS_PY_GO)).toEqual([]);
    });
  }
});

/**
 * Build tools that phone home unless told not to, with the opt-out that must
 * then be set where the images are built (the Dockerfiles) and the vendor's
 * page for it. None is used today; adding one without its opt-out fails here.
 */
const BUILD_TOOL_OPT_OUTS: ReadonlyArray<{ tool: RegExp; optOut: RegExp; doc: string }> = [
  { tool: /^next$/, optOut: /NEXT_TELEMETRY_DISABLED=1/, doc: "https://nextjs.org/telemetry" },
  { tool: /^turbo$/, optOut: /TURBO_TELEMETRY_DISABLED=1/, doc: "https://turborepo.com/docs/telemetry" },
  { tool: /^(nx|@nx\/.+)$/, optOut: /NX_NO_CLOUD=true/, doc: "https://nx.dev/reference/environment-variables" },
  {
    tool: /^(storybook|@storybook\/.+)$/,
    optOut: /STORYBOOK_DISABLE_TELEMETRY=1/,
    doc: "https://storybook.js.org/docs/configure/telemetry",
  },
  { tool: /^@angular\/cli$/, optOut: /NG_CLI_ANALYTICS=false/, doc: "https://angular.dev/cli/analytics" },
  { tool: /^astro$/, optOut: /ASTRO_TELEMETRY_DISABLED=1/, doc: "https://astro.build/telemetry/" },
  { tool: /^nuxt$/, optOut: /NUXT_TELEMETRY_DISABLED=1/, doc: "https://github.com/nuxt/telemetry" },
  { tool: /^gatsby$/, optOut: /GATSBY_TELEMETRY_DISABLED=1/, doc: "https://www.gatsbyjs.com/docs/telemetry/" },
  { tool: /^(expo|@expo\/cli)$/, optOut: /EXPO_NO_TELEMETRY=1/, doc: "https://docs.expo.dev/more/expo-cli/#telemetry" },
  {
    tool: /^(prisma|@prisma\/.+)$/,
    optOut: /CHECKPOINT_DISABLE=1/,
    doc: "https://www.prisma.io/docs/orm/tools/prisma-cli#telemetry",
  },
];

describe("a build tool with telemetry of its own is only used with its opt-out (A-1125-41)", () => {
  const names = new Set(JS_MANIFESTS.flatMap((file) => [...jsPackageNames(file)]));
  const dockerfiles = tracked(/(^|\/)Dockerfile[^/]*$/)
    .map(read)
    .join("\n");
  for (const { tool, optOut, doc } of BUILD_TOOL_OPT_OUTS) {
    it(`${tool.source}: present only with ${optOut.source} in the Dockerfiles (${doc})`, () => {
      const present = [...names].some((name) => tool.test(name));
      if (present) expect(dockerfiles).toMatch(optOut);
    });
  }

  it("keeps the package managers' update notifiers off in every package Arc installs", () => {
    for (const file of ["ui/.npmrc", "runtime/.npmrc", "packages/web-sdk/.npmrc"]) {
      expect(read(file), file).toMatch(/^update-notifier=false$/m);
    }
  });

  // T-e9b72d3864bd (Frank, 25 Nov 2026): the containers our CI and our runner runs start carry the cross-tool opt-outs, so a
  // tool a job installs at run time starts quiet. Two starters, one list: the box's slot starter and the runner starter.
  for (const file of ["ops/ci-runner/ci-box-slot.sh", "scripts/runners/run-on.sh"]) {
    it(`${file} starts its job containers with the cross-tool telemetry opt-outs`, () => {
      const text = read(file);
      for (const pair of [
        "DO_NOT_TRACK=1",
        "DISABLE_TELEMETRY=1",
        "DISABLE_ERROR_REPORTING=1",
        "HOMEBREW_NO_ANALYTICS=1",
        "NEXT_TELEMETRY_DISABLED=1",
        "TURBO_TELEMETRY_DISABLED=1",
        "GH_TELEMETRY=false",
        "npm_config_update_notifier=false",
      ]) {
        expect(text, pair).toContain(`-e ${pair}`);
      }
    });
  }

  it("keeps Traefik's version check and anonymous usage stats off in the self-host compose file", () => {
    const compose = read("ops/deploy/docker-compose.yml");
    expect(compose).toContain('"--global.checkNewVersion=false"');
    expect(compose).toContain('"--global.sendAnonymousUsage=false"');
  });
});

/**
 * Outside hosts the app's page may name. Every page load from every browser
 * reaches these, so each is a decision with its reason.
 */
const PAGE_HOSTS_ALLOWED: Record<string, string> = {
  // Google Fonts: known and accepted, to be covered in the terms.
  "fonts.googleapis.com": "Google Fonts stylesheet, accepted",
  "fonts.gstatic.com": "Google Fonts files, accepted",
};

describe("the app's page names no outside host it has not already (A-1125-41)", () => {
  it("ui/index.html loads from Arc itself, and from Google Fonts only", () => {
    const html = read("ui/index.html").replace(/<!--[\s\S]*?-->/g, "");
    const hosts = new Set<string>();
    for (const match of html.matchAll(/\b(?:src|href|content|action|data)\s*=\s*["']([^"']+)["']/gi)) {
      const value = match[1];
      if (/^(https?:)?\/\//i.test(value)) hosts.add(new URL(value, "https://arc.invalid").host);
    }
    expect([...hosts].filter((host) => !(host in PAGE_HOSTS_ALLOWED)).sort()).toEqual([]);
    // And it does name them today, so the check is reading the real page.
    expect(hosts.has("fonts.googleapis.com")).toBe(true);
  });
});
