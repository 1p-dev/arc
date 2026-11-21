/**
 * Every `runtime/assets/<dir>` a build step reads must survive the
 * dockerignores (verify-61 item 1, plugin-migration chunk 23).
 *
 * `.dockerignore:` `runtime/assets/*` (root) and `assets/` (runtime/) starve
 * the build context unless each consumed tree carries an explicit re-include;
 * the failure mode is `--target runtime-build` dying at `pnpm build:docker`
 * with ENOENT on a file the copy step wants (`assets/jobs/coordinator-system.md`
 * was the live case) -- or, for the avatars, the media excludes
 * (`runtime/**\/*.png`) silently dropping the images even with the directory
 * re-included, because in a dockerignore the LAST matching rule wins.
 *
 * The consumer set is derived, not hand-listed: the copy scripts named by
 * runtime's `build:docker` pipeline are read for `assets/<dir>` references,
 * and the Dockerfile's COPY lines for `runtime/assets/<dir>`. For each
 * consumed dir the guard walks the REAL asset tree and asserts every file
 * survives both ignore files -- real files, so extension-specific excludes hit
 * exactly what they would hit in a build.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(__dirname, "..", "..");
const runtimePackageRoot = path.join(repoRoot, "runtime");

// ── A dockerignore matcher: ordered rules, last match wins ────────────

type IgnoreRule = { negated: boolean; regex: RegExp; raw: string };

function patternToRegex(pattern: string): RegExp {
  // Trailing slash: the directory and everything beneath it.
  const dirOnly = pattern.endsWith("/");
  const body = dirOnly ? pattern.slice(0, -1) : pattern;
  let out = "";
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch === "*") {
      if (body[i + 1] === "*") {
        // `**` spans path separators; swallow a following `/` so `a/**/b`
        // also matches `a/b`.
        out += "(?:.*)";
        i += 1;
        if (body[i + 1] === "/") {
          out += "/?";
          i += 1;
        }
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else if ("\\^$.|+()[]{}".includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return new RegExp(`^${out}${dirOnly ? "(?:/.*)?" : "(?:/.*)?"}$`);
}

function parseDockerignore(file: string): IgnoreRule[] {
  return fs
    .readFileSync(file, "utf-8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"))
    .map((line) => {
      const negated = line.startsWith("!");
      return { negated, regex: patternToRegex(negated ? line.slice(1) : line), raw: line };
    });
}

/** The last matching rule decides; no match means included. */
function isIgnored(rules: IgnoreRule[], relPath: string): { ignored: boolean; rule?: string } {
  let state = { ignored: false, rule: undefined as string | undefined };
  for (const rule of rules) {
    if (rule.regex.test(relPath)) {
      state = { ignored: !rule.negated, rule: rule.raw };
    }
  }
  return state;
}

// ── The consumer census ───────────────────────────────────────────────

function buildDockerScriptFiles(): string[] {
  const pkg = JSON.parse(fs.readFileSync(path.join(runtimePackageRoot, "package.json"), "utf-8")) as {
    scripts?: Record<string, string>;
  };
  const line = pkg.scripts?.["build:docker"] ?? "";
  expect(line, "runtime build:docker script vanished").not.toBe("");
  return [...line.matchAll(/scripts\/([\w-]+\.(?:ts|mjs))/g)].map((m) =>
    path.join(runtimePackageRoot, "scripts", m[1]),
  );
}

/** `assets/<dir>` references in a script, however they are spelled. */
function consumedAssetDirs(): Map<string, string> {
  const consumers = new Map<string, string>();
  for (const script of buildDockerScriptFiles()) {
    if (!fs.existsSync(script)) continue;
    const text = fs.readFileSync(script, "utf-8");
    for (const m of text.matchAll(/assets[/\\"',\s]+([a-z][\w-]*)/g)) {
      consumers.set(m[1], path.relative(repoRoot, script));
    }
    for (const m of text.matchAll(/path\.join\(\s*"assets"\s*,\s*"([\w-]+)"/g)) {
      consumers.set(m[1], path.relative(repoRoot, script));
    }
  }
  const dockerfile = fs.readFileSync(path.join(repoRoot, "Dockerfile"), "utf-8");
  for (const m of dockerfile.matchAll(/COPY[^\n]*runtime\/assets\/([\w-]+)/g)) {
    consumers.set(m[1], "Dockerfile");
  }
  // Only dirs that actually exist count; a stale string in a script is not a
  // consumer of anything.
  for (const dir of [...consumers.keys()]) {
    if (!fs.existsSync(path.join(runtimePackageRoot, "assets", dir))) consumers.delete(dir);
  }
  return consumers;
}

function walkFiles(dir: string, limit = 500): string[] {
  const out: string[] = [];
  const stack = [dir];
  while (stack.length > 0 && out.length < limit) {
    const current = stack.pop()!;
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else out.push(full);
    }
  }
  return out;
}

/**
 * What sits under `runtime/assets/` but is deliberately left out of the image, and why. Everything else there is
 * bundled content the runtime reads from `/app/assets` (`resolvePlayerOneBundledContentDir`), so it must survive both
 * dockerignores. Arc's own apps (`apps/`) and the cards' recipes (`ui-cards/`) were left out of every image until
 * 21 Nov 2026 because nothing made a new folder choose: the census below does.
 */
const NOT_SHIPPED: Readonly<Record<string, string>> = {
  "chrome-extension": "the Sidekick browser extension's build inputs, packaged on their own",
  "dmg-background.png": "the macOS installer's background (scripts/create-dmg.sh)",
  "dmg-background-small.png": "the macOS installer's background (scripts/create-dmg.sh)",
  "avatar-placeholder.svg": "the contributors map's placeholder (scripts/clawtributors-map.json)",
};

/** Made by the build, not kept in the tree: the image gets the build's own copy (`build-skills-index.mjs`). */
const GENERATED: ReadonlySet<string> = new Set(["skills-index.json"]);

describe("the dockerignores keep every build-consumed assets tree", () => {
  const rootRules = parseDockerignore(path.join(repoRoot, ".dockerignore"));
  const runtimeRules = parseDockerignore(path.join(runtimePackageRoot, ".dockerignore"));

  it("finds the consumers it exists to protect (vacuity guard)", () => {
    const consumers = consumedAssetDirs();
    for (const dir of ["jobs", "workspace-templates", "avatars", "engram", "compaction"]) {
      expect([...consumers.keys()], `no build consumer found for assets/${dir}`).toContain(dir);
    }
  });

  it("matches dockerignore semantics on known cases (matcher control)", () => {
    // Excluded by `runtime/apps/`.
    expect(isIgnored(rootRules, "runtime/apps/macos/thing.swift").ignored).toBe(true);
    // A media file OUTSIDE the re-included trees stays excluded.
    expect(isIgnored(rootRules, "runtime/assets/dmg-background.png").ignored).toBe(true);
    // Sources are included.
    expect(isIgnored(rootRules, "runtime/src/gateway/server-methods.ts").ignored).toBe(false);
    // node_modules always loses.
    expect(isIgnored(rootRules, "runtime/assets/jobs/node_modules/x.js").ignored).toBe(true);
  });

  it("ships every runtime/assets entry in both build contexts unless it is named as not shipped, with its reason", () => {
    const entries = fs
      .readdirSync(path.join(runtimePackageRoot, "assets"))
      .filter((name) => name !== "node_modules" && !GENERATED.has(name));
    const gone = Object.keys(NOT_SHIPPED).filter((name) => !entries.includes(name));
    expect(gone, "a NOT_SHIPPED entry no longer exists").toEqual([]);
    for (const name of entries.filter((entry) => !(entry in NOT_SHIPPED))) {
      const full = path.join(runtimePackageRoot, "assets", name);
      const files = fs.statSync(full).isDirectory() ? walkFiles(full) : [full];
      for (const file of files) {
        const fromRepo = path.relative(repoRoot, file).split(path.sep).join("/");
        const fromRuntime = path.relative(runtimePackageRoot, file).split(path.sep).join("/");
        const root = isIgnored(rootRules, fromRepo);
        expect(
          root.ignored,
          `${fromRepo} is left out of the image by .dockerignore rule '${root.rule}'; re-include it, or name it in NOT_SHIPPED`,
        ).toBe(false);
        const sub = isIgnored(runtimeRules, fromRuntime);
        expect(
          sub.ignored,
          `${fromRuntime} is left out by runtime/.dockerignore rule '${sub.rule}'; re-include it, or name it in NOT_SHIPPED`,
        ).toBe(false);
      }
    }
  });

  it("keeps every real file of every consumed assets dir in both build contexts", () => {
    for (const [dir, consumer] of consumedAssetDirs()) {
      const files = walkFiles(path.join(runtimePackageRoot, "assets", dir));
      expect(files.length, `assets/${dir} is empty; the consumer ${consumer} would fail`)
        .toBeGreaterThan(0);
      for (const file of files) {
        const fromRepo = path.relative(repoRoot, file).split(path.sep).join("/");
        const fromRuntime = path.relative(runtimePackageRoot, file).split(path.sep).join("/");
        const root = isIgnored(rootRules, fromRepo);
        expect(
          root.ignored,
          `${fromRepo} (consumed by ${consumer}) is excluded by .dockerignore rule '${root.rule}'`,
        ).toBe(false);
        const sub = isIgnored(runtimeRules, fromRuntime);
        expect(
          sub.ignored,
          `${fromRuntime} (consumed by ${consumer}) is excluded by runtime/.dockerignore rule '${sub.rule}'`,
        ).toBe(false);
      }
    }
  });
});
