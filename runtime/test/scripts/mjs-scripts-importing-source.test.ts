import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * A plain `.mjs` script that imports the TypeScript tree needs the tsx loader,
 * and the only place that can give it one is the package script that runs it.
 *
 * How this was found: on 2026-09-03 the `[object Object]` sweep added
 * `import { textFromUnknown } from "../src/shared/unknown-text.js"` to
 * `scripts/check-pi-patch-pins.mjs`. There is no `unknown-text.js` on disk --
 * the module is `.ts` -- so node could not resolve it and `check:pi-patch-pins`
 * died with ERR_MODULE_NOT_FOUND before executing a single line. It stayed dead
 * for three days because nothing ran it: `pnpm check` is in no battery lane, and
 * the suite that DOES import the script (src/agents/check-pi-patch-pins.test.ts)
 * runs under vitest, whose resolver maps `.js` onto `.ts` and so never sees the
 * fault. A green suite over a script that cannot start.
 *
 * The rule, stated as the thing that was missing: if a `.mjs` in scripts/ names
 * a source module that exists only as TypeScript, every package script that runs
 * that file loads tsx. `scripts/build-skills-index.mjs` is the shape that was
 * already right.
 */

const RUNTIME_ROOT = path.resolve(import.meta.dirname, "../..");
const SCRIPTS_DIR = path.join(RUNTIME_ROOT, "scripts");

/** Relative import specifiers a file names, static and dynamic alike. */
function relativeSpecifiers(source: string): string[] {
  const found = new Set<string>();
  for (const match of source.matchAll(/(?:from\s*|import\s*\(\s*|require\s*\(\s*)["'](\.[^"']*)["']/gu)) {
    found.add(match[1]);
  }
  return [...found];
}

/**
 * The specifiers a script names that resolve to TypeScript and to nothing else.
 * `.js` on disk means node can load it and the script needs no loader.
 */
function typescriptOnlySpecifiers(scriptPath: string): string[] {
  const source = fs.readFileSync(scriptPath, "utf8");
  const dir = path.dirname(scriptPath);
  return relativeSpecifiers(source).filter((specifier) => {
    const resolved = path.resolve(dir, specifier);
    if (fs.existsSync(resolved)) {
      return false;
    }
    const asTypescript = specifier.endsWith(".js") ? resolved.replace(/\.js$/u, ".ts") : `${resolved}.ts`;
    return fs.existsSync(asTypescript);
  });
}

function mjsScripts(): string[] {
  return fs
    .readdirSync(SCRIPTS_DIR)
    .filter((name) => name.endsWith(".mjs"))
    .map((name) => path.join(SCRIPTS_DIR, name));
}

/** Every package script whose command runs the given scripts/ file. */
function packageScriptsRunning(fileName: string): Array<{ name: string; command: string }> {
  const pkg = JSON.parse(fs.readFileSync(path.join(RUNTIME_ROOT, "package.json"), "utf8")) as {
    scripts: Record<string, string>;
  };
  const hits: Array<{ name: string; command: string }> = [];
  for (const [name, command] of Object.entries(pkg.scripts)) {
    for (const step of command.split("&&").map((part) => part.trim())) {
      if (step.includes(`scripts/${fileName}`) && step.startsWith("node ")) {
        hits.push({ name, command: step });
      }
    }
  }
  return hits;
}

describe("a .mjs script that imports the TypeScript tree is run with tsx", () => {
  it("finds the scripts that import source, which is the control for the rule below", () => {
    // A rule over an empty set passes for the wrong reason. These two are the
    // whole set today; if a rename empties it, this case says so rather than
    // letting the next one go quiet.
    const importers = mjsScripts()
      .filter((file) => typescriptOnlySpecifiers(file).length > 0)
      .map((file) => path.basename(file))
      .toSorted();
    expect(importers).toContain("check-pi-patch-pins.mjs");
    expect(importers).toContain("build-skills-index.mjs");
  });

  it("resolves the specifier that broke check:pi-patch-pins, and the ones that never did", () => {
    // The finder itself, both directions. `unknown-text.js` is TypeScript-only;
    // node: builtins and package specifiers are not relative at all and must
    // never be collected.
    const script = path.join(SCRIPTS_DIR, "check-pi-patch-pins.mjs");
    expect(typescriptOnlySpecifiers(script)).toEqual(["../src/shared/unknown-text.js"]);
    const named = relativeSpecifiers(fs.readFileSync(script, "utf8"));
    expect(named).toContain("./apply-pi-coding-agent-patch.mjs");
    expect(named).not.toContain("node:fs");
    expect(named).not.toContain("yaml");
    // ...and a sibling `.mjs` that exists on disk is NOT reported as missing.
    expect(typescriptOnlySpecifiers(script)).not.toContain("./apply-pi-coding-agent-patch.mjs");
  });

  it("gives every one of them the loader, in every package script that runs it", () => {
    const offenders: string[] = [];
    for (const file of mjsScripts()) {
      const specifiers = typescriptOnlySpecifiers(file);
      if (specifiers.length === 0) {
        continue;
      }
      const fileName = path.basename(file);
      const runners = packageScriptsRunning(fileName);
      // A script nobody runs from package.json is out of scope: the fault is a
      // command that cannot start, and there is no command.
      for (const runner of runners) {
        if (!runner.command.includes("--import tsx")) {
          offenders.push(
            `${runner.name}: \`${runner.command}\` runs ${fileName}, which imports ${specifiers.join(", ")} -- add --import tsx`,
          );
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
