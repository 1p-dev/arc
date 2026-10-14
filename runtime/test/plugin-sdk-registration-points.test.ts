import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { pluginSdkEntrypoints } from "../scripts/lib/plugin-sdk-entries.mjs";
import { resolvePluginSdkScopedAliasMap } from "../src/plugins/sdk-alias.js";

/**
 * What each plugin-sdk registration point is load-bearing FOR, asserted rather
 * than asserted-in-a-comment.
 *
 * Three pairs of lanes conflicted on 2026-08-29 at the same insertion point in
 * the same registration files, and the fix for each depended on what the file is
 * actually for. Two of them (the entrypoint list, the seam budgets) became one
 * file per seam. The other two are here, because both were decided by a
 * measurement rather than a preference:
 *
 *   - platform-tests/vitest.config.ts: for a seam that resolves to its runtime SOURCE,
 *     the explicit alias is exactly what the last-resort catch-all already
 *     produces. Fifty such entries had accumulated. They are gone, and the
 *     redundancy test below is what stops them coming back.
 *
 *   - package.json exports: a wildcard `./plugin-sdk/*` DOES resolve the
 *     specifier, which is the tempting conclusion. It is still wrong, because
 *     the plugin loader ENUMERATES the export keys to build its alias map, and
 *     a wildcard enumerates as the single subpath "*". The per-seam entries are
 *     load-bearing at runtime and stay.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..");
const TESTS_VITEST_CONFIG = path.join(REPO_ROOT, "platform-tests/vitest.config.ts");

const created: string[] = [];
afterEach(() => {
  for (const dir of created.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  created.push(dir);
  return dir;
}

// ------------------------------------------------------ the tests alias ----

type AliasEntry = { find: RegExp; source: string; replacement: string };

/**
 * The alias list as vite applies it: in order, first match wins, and the
 * replacement is `id.replace(find, replacement)` so `$1` back-references work.
 *
 * Parsed from the source rather than imported, because the config is written
 * against `__dirname` and evaluating it inside a test run would resolve
 * relative to the wrong tree. Only the entries whose `find` accepts a
 * plugin-sdk specifier are considered; `ws` and the flowdown-runtime aliases
 * live in the same array and answer different specifiers entirely.
 */
function parseAliasEntries(): AliasEntry[] {
  const text = fs.readFileSync(TESTS_VITEST_CONFIG, "utf8");
  const pattern =
    /find:\s*(\/(?:\\.|\[[^\]]*\]|[^/\\])+\/[a-z]*)\s*,\s*\n\s*replacement:\s*resolve\(__dirname,\s*"([^"]+)"\)/g;
  const entries: AliasEntry[] = [];
  for (const match of text.matchAll(pattern)) {
    const literal = match[1];
    entries.push({
      find: new RegExp(literal.slice(1, literal.lastIndexOf("/"))),
      source: literal,
      replacement: match[2],
    });
  }
  return entries;
}

/**
 * Every `find:` in the alias array, whatever shape the entry is written in --
 * the multi-line blocks and the single-line ones (`ws`) alike. Deliberately
 * looser than `parseAliasEntries`, which only wants the entries it can also
 * resolve: a duplicate is worth catching even in an entry this file does not
 * otherwise reason about.
 */
function parseAllAliasFinds(): string[] {
  const text = fs.readFileSync(TESTS_VITEST_CONFIG, "utf8");
  return [...text.matchAll(/find:\s*(\/(?:\\.|\[[^\]]*\]|[^/\\])+\/[a-z]*)\s*,/g)].map((match) => match[1]);
}

function resolveWith(entries: AliasEntry[], id: string): string | null {
  for (const entry of entries) {
    if (entry.find.test(id)) {
      return id.replace(entry.find, entry.replacement);
    }
  }
  return null;
}

/** Every specifier the alias list has to answer, under both package spellings. */
function pluginSdkSpecifiers(): string[] {
  return pluginSdkEntrypoints.flatMap((entry) =>
    entry === "index"
      ? ["player-one/plugin-sdk", "player-one/plugin-sdk"]
      : [`player-one/plugin-sdk/${entry}`, `player-one/plugin-sdk/${entry}`],
  );
}

describe("platform-tests/vitest.config.ts plugin-sdk aliases", () => {
  it("resolves every subpath, under either package name, to one file", () => {
    const entries = parseAliasEntries();
    const unresolved: string[] = [];
    const disagreeing: string[] = [];
    for (const entry of pluginSdkEntrypoints) {
      const easy = entry === "index" ? "player-one/plugin-sdk" : `player-one/plugin-sdk/${entry}`;
      const openclaw = entry === "index" ? "player-one/plugin-sdk" : `player-one/plugin-sdk/${entry}`;
      const left = resolveWith(entries, easy);
      const right = resolveWith(entries, openclaw);
      if (left === null) {
        unresolved.push(easy);
      }
      // R1 step 4: `openclaw` answers for one release, and it must be the SAME
      // module, not a second copy with its own state.
      if (left !== right) {
        disagreeing.push(`${entry}: ${left} vs ${right}`);
      }
    }
    expect({ unresolved, disagreeing }).toEqual({ unresolved: [], disagreeing: [] });
  });

  it("carries no alias entry the catch-all already produces", () => {
    // The regression this exists to stop. `add-seam` used to write an explicit
    // entry for every migration seam, immediately before the catch-all, and the
    // entry it wrote was byte-for-byte what the catch-all already yields:
    // `player-one/plugin-sdk/<name>` -> `../runtime/src/plugin-sdk/<name>.ts`. Fifty
    // had accumulated, every one of them a line in the file two lanes had to
    // insert into on the same afternoon.
    //
    // Deleting them all at once is only safe if they are redundant TOGETHER, not
    // merely one at a time: two entries that shadow each other are each
    // individually removable and jointly load-bearing. So the set is removed as
    // a set and every resolution compared.
    const entries = parseAliasEntries();
    const specifiers = pluginSdkSpecifiers();
    const sdkEntries = entries.filter((entry) => specifiers.some((specifier) => entry.find.test(specifier)));
    const redundant = sdkEntries.filter((candidate) => {
      const without = entries.filter((entry) => entry !== candidate);
      return specifiers.every((specifier) => resolveWith(entries, specifier) === resolveWith(without, specifier));
    });
    expect(redundant.map((entry) => entry.source)).toEqual([]);
  });

  it("carries no duplicate find pattern", () => {
    // origin/migration carried the `projects` alias twice. First match wins, so
    // the second was dead but harmless -- and invisible, which is how it
    // survived. Both copies went with the fifty redundant entries; this keeps a
    // third from arriving. Reported by the coordinator, 2026-08-29.
    const finds = parseAllAliasFinds();
    const seen = new Set<string>();
    const duplicated = finds.filter((find) => !seen.add(find));
    expect(duplicated).toEqual([]);
  });

  it("resolves every migration seam to the gateway source the suites drive", () => {
    const entries = parseAliasEntries();
    const wrong = pluginSdkEntrypoints
      .filter((entry) => entry.startsWith("player-one-"))
      .map((entry) => ({
        entry,
        resolved: resolveWith(entries, `player-one/plugin-sdk/${entry}`),
      }))
      .filter(({ entry, resolved }) => resolved !== `../runtime/src/plugin-sdk/${entry}.ts`);
    expect(wrong).toEqual([]);
  });

  it("keeps the catch-all last, so every explicit entry still wins", () => {
    const entries = parseAliasEntries();
    const catchAll = entries.findIndex((entry) => entry.replacement.includes("$1"));
    const lastSdk = entries.reduce(
      (last, entry, index) => (pluginSdkSpecifiers().some((specifier) => entry.find.test(specifier)) ? index : last),
      -1,
    );
    expect(catchAll).toBeGreaterThanOrEqual(0);
    expect(catchAll).toBe(lastSdk);
  });
});

// -------------------------------------------------- the package.json export --

/**
 * A package root shaped enough for `sdk-alias` to trust it: the `./plugin-sdk`
 * root export plus a `./cli-entry` export, which is one of the three indicators
 * it accepts. `exports` is whatever the case under test wants to prove.
 */
function fixturePackage(params: { exports: Record<string, unknown>; subpaths: string[] }): string {
  const root = tempDir("sdk-exports-");
  fs.mkdirSync(path.join(root, "src/plugin-sdk"), { recursive: true });
  fs.mkdirSync(path.join(root, "dist/plugin-sdk"), { recursive: true });
  for (const subpath of params.subpaths) {
    fs.writeFileSync(path.join(root, "src/plugin-sdk", `${subpath}.ts`), "export const x = 1;\n");
    fs.writeFileSync(path.join(root, "dist/plugin-sdk", `${subpath}.js`), "export const x = 1;\n");
  }
  fs.writeFileSync(
    path.join(root, "package.json"),
    `${JSON.stringify({ name: "easy", version: "0.0.0", exports: params.exports }, null, 2)}\n`,
  );
  return root;
}

const TRUSTED_ROOT_EXPORTS = {
  ".": { default: "./dist/index.js" },
  "./cli-entry": { default: "./dist/cli-entry.js" },
  "./plugin-sdk": { types: "./dist/plugin-sdk/index.d.ts", default: "./dist/plugin-sdk/index.js" },
};

describe("package.json plugin-sdk exports", () => {
  it("resolves the specifier through a wildcard -- which is the tempting half", () => {
    // Node's subpath patterns do work: one `*` in the key, substituted into the
    // target. Read alone, this says the 182 per-seam entries could collapse to
    // one line and stop being a shared file at all. The next test is why they
    // cannot.
    const home = tempDir("sdk-wildcard-");
    const pkg = path.join(home, "node_modules", "easy");
    fs.mkdirSync(path.join(pkg, "dist/plugin-sdk"), { recursive: true });
    fs.writeFileSync(
      path.join(pkg, "package.json"),
      `${JSON.stringify(
        {
          name: "easy",
          version: "0.0.0",
          exports: { "./plugin-sdk/*": { default: "./dist/plugin-sdk/*.js" } },
        },
        null,
        2,
      )}\n`,
    );
    fs.writeFileSync(path.join(pkg, "dist/plugin-sdk/player-one-todos.js"), "module.exports = {};\n");
    fs.writeFileSync(path.join(home, "consumer.js"), "\n");

    const require = createRequire(path.join(home, "consumer.js"));
    expect(require.resolve("player-one/plugin-sdk/player-one-todos")).toBe(path.join(pkg, "dist/plugin-sdk/player-one-todos.js"));
  });

  it("is ENUMERATED by the plugin loader, so a wildcard yields no usable alias", () => {
    // src/plugins/sdk-alias.ts lists the `./plugin-sdk/` export keys to build the
    // loader's alias map, and drops any key containing a slash. A wildcard
    // enumerates as the single subpath "*", nothing on disk answers to
    // `src/plugin-sdk/*.ts`, and every real subpath silently loses its alias.
    // That is what makes the per-seam entries load-bearing at RUNTIME rather
    // than merely conventional -- and why add-seam derives them instead of
    // dropping them.
    const wildcardRoot = fixturePackage({
      exports: { ...TRUSTED_ROOT_EXPORTS, "./plugin-sdk/*": { default: "./dist/plugin-sdk/*.js" } },
      subpaths: ["player-one-todos"],
    });
    const explicitRoot = fixturePackage({
      exports: {
        ...TRUSTED_ROOT_EXPORTS,
        "./plugin-sdk/player-one-todos": { default: "./dist/plugin-sdk/player-one-todos.js" },
      },
      subpaths: ["player-one-todos"],
    });

    // Distinct roots on purpose: sdk-alias caches its answer per package root.
    const fromWildcard = resolvePluginSdkScopedAliasMap({
      modulePath: path.join(wildcardRoot, "src/plugins/loader.ts"),
    });
    const fromExplicit = resolvePluginSdkScopedAliasMap({
      modulePath: path.join(explicitRoot, "src/plugins/loader.ts"),
    });

    // The control: with an explicit entry the loader DOES alias the subpath, so
    // an empty answer from the wildcard is the wildcard's fault and not a
    // fixture that never worked.
    expect(Object.keys(fromExplicit)).toContain("player-one/plugin-sdk/player-one-todos");
    expect(Object.keys(fromWildcard)).not.toContain("player-one/plugin-sdk/player-one-todos");
  });
});
