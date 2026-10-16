import { readFileSync, readdirSync, existsSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const SKILL_ROOTS = ["skills", "skill-data", "skills-agent"].map((d) =>
  path.join(repoRoot, "runtime", "assets", d),
);

/**
 * Config-write examples in skills are instructions an agent follows literally.
 * A wrong one does not fail a build -- it fails at runtime, in front of an
 * operator, and the agent then improvises its way around the documented path.
 * Two shapes were found live (2026-08-18) across four skills and one tool:
 *
 *  - `config.patch` given a `path` argument. It has none: it is a ROOT RFC 7386
 *    merge-patch whose only inputs are `raw`, `baseHash` and the acknowledgement,
 *    so the value must be nested under its real key inside `raw`.
 *  - `update_config` given an array. It takes `updates: Record<string, any>` and
 *    MERGES, so an array fails validation. A top-level array section (bindings)
 *    cannot be written with it at all; an array nested in an object section
 *    (hooks.mappings) is written by naming the key in an object.
 */
function skillFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name === "SKILL.md") out.push(full);
    }
  };
  for (const root of SKILL_ROOTS) walk(root);
  return out;
}

/**
 * Lines marked with the repo's counter-example marker are showing the WRONG
 * form on purpose -- `agent-ops` documents this exact rule that way, and it was
 * right while five other places contradicted it. Linting them would punish the
 * one skill that had it correct.
 */
function withoutCounterExamples(body: string): string {
  return body
    .split("\n")
    .filter((line) => !line.includes("\u274c"))
    .join("\n");
}

function offenders(pattern: RegExp): string[] {
  const hits: string[] = [];
  for (const file of skillFiles()) {
    const body = withoutCounterExamples(readFileSync(file, "utf8"));
    if (pattern.test(body)) hits.push(path.relative(repoRoot, file));
  }
  return hits;
}

describe("skill config-write examples", () => {
  it("never gives config.patch a `path` argument", () => {
    // `plugin/src/tools/models.ts` is the working reference: raw + baseHash only.
    // Argument position only: `path` as a sibling of `action`, before `raw`.
    // A `path:` INSIDE the raw payload is legitimate -- hooks has its own URL
    // `path` property and mappings match on `path` -- so the window must not
    // reach past `raw:`.
    expect(offenders(/action:\s*["']config\.patch["']\s*,\s*path\s*:/)).toEqual([]);
    expect(offenders(/["']config\.patch["']\s*,?\s*\n?\s*path\s*:\s*["'][^"']*["']\s*,\s*raw/)).toEqual([]);
  });

  it("never passes an array to update_config", () => {
    expect(offenders(/action:\s*["']update_config["'][\s\S]{0,200}?updates\s*:\s*\[/)).toEqual([]);
    expect(offenders(/updates\s*:\s*\[/)).toEqual([]);
  });

  it("keeps the tool's own error strings honest about the same contract", () => {
    // These fire when something is ALREADY wrong and tell the agent what to do
    // next, so a bad example here lands at the worst possible moment.
    // The tool sources moved home with the 163 core factories (1af64c38d);
    // the scan now covers the whole runtime tools dir, which is strictly more.
    const toolSrc = path.join(repoRoot, "runtime", "src", "agents", "tools");
    for (const file of readdirSync(toolSrc).filter((f) => f.endsWith(".ts"))) {
      const body = readFileSync(path.join(toolSrc, file), "utf8");
      const bad = /config\.patch['"]?\s*,\s*path\s*:/.test(body)
        || /action:\s*['"]config\.patch['"][^)]{0,120}?\bpath:\s*['"]/.test(body);
      expect(bad, `${file} tells the agent config.patch takes a path`).toBe(false);
    }
  });
});

describe("retired skill names", () => {
  // A skill name can exist in more than one scope at once. Retiring it only in
  // the scope you renamed FROM leaves a loadable shadow elsewhere -- a
  // months-stale `create-agent` survived in the universal dir on mai because it
  // was retired on the role list alone.
  const indexBuilder = readFileSync(
    path.join(repoRoot, "runtime", "scripts", "build-skills-index.mjs"), "utf8");

  function retiredIn(listName: "RETIRED_UNIVERSAL" | "RETIRED_ROLE", name: string): boolean {
    const block = new RegExp(`const ${listName} = \\[([\\s\\S]*?)\\n\\];`).exec(indexBuilder)?.[1] ?? "";
    return new RegExp(`^\\s*"${name}",`, "m").test(block);
  }

  it("retires every name from this rename in both scopes it could occupy", () => {
    expect(retiredIn("RETIRED_ROLE", "create-agent")).toBe(true);
    expect(retiredIn("RETIRED_UNIVERSAL", "create-agent")).toBe(true);
    for (const name of ["sandboxed-agent", "sandbox-tune", "sandboxed-agent-explain"]) {
      expect(retiredIn("RETIRED_UNIVERSAL", name), `${name} retired`).toBe(true);
    }
  });

  it("never ships a live skill under a retired name", () => {
    const live = new Set(
      skillFiles().map((f) => path.basename(path.dirname(f))),
    );
    for (const name of ["create-agent", "sandboxed-agent", "sandbox-tune", "sandboxed-agent-explain"]) {
      expect(live.has(name), `${name} is retired but still shipped`).toBe(false);
    }
  });

  // The claw CLI was removed on 2026-10-16. Its skill must be pruned from the
  // universal dir of every instance that installed it, and never ship again.
  it("retires the removed claw-code skill and ships nothing under its name", () => {
    expect(retiredIn("RETIRED_UNIVERSAL", "claw-code")).toBe(true);
    const live = new Set(skillFiles().map((f) => path.basename(path.dirname(f))));
    expect(live.has("claw-code")).toBe(false);
  });
});
