import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FORCE_LOAD_SKILL_MAX_BYTES, loadOperatorExtensions } from "./load.js";

// The real rule trusts root only. A test cannot create root-owned files, so it
// trusts its own uid, and simulates a foreign owner by trusting another uid.
const uid = process.getuid?.() ?? 0;

let base: string;

/** mkdir -p with every created level at 0755, whatever the umask. */
function ensureDir(dir: string): void {
  if (fs.existsSync(dir)) {
    return;
  }
  ensureDir(path.dirname(dir));
  fs.mkdirSync(dir);
  fs.chmodSync(dir, 0o755);
}

function writeFile(file: string, content: string, mode = 0o644): void {
  ensureDir(path.dirname(file));
  fs.writeFileSync(file, content);
  fs.chmodSync(file, mode);
}

function makePackage(
  folder: string,
  name: string,
  manifest: Record<string, unknown> = { id: name, version: "1.2.3", gateway: ">=4.0.0 <5.0.0" },
): string {
  const root = path.join(folder, name);
  ensureDir(root);
  writeFile(path.join(root, "1p.plugin.json"), JSON.stringify(manifest));
  return root;
}

/** The bundle the loader checks `forceLoad` against, unless a test passes its own. */
const BUNDLED = new Set(["nano-guard", "nano-loop", "bug-report"]);

function load(
  dirs: string[],
  opts: { gatewayVersion?: string; trustedUid?: number; bundledSkills?: ReadonlySet<string> | null } = {},
) {
  return loadOperatorExtensions({
    dirs,
    gatewayVersion: opts.gatewayVersion ?? "4.0.12",
    trustedUid: opts.trustedUid ?? uid,
    bundledSkills: opts.bundledSkills === undefined ? BUNDLED : opts.bundledSkills,
  });
}

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), "operator-ext-"));
  fs.chmodSync(base, 0o755);
});

afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

describe("loading operator extensions", () => {
  it("loads a package's skill roots, sorted by id", () => {
    const zeta = makePackage(base, "zeta");
    const alpha = makePackage(base, "alpha");
    writeFile(path.join(alpha, "skills", "hosting-help", "SKILL.md"), "---\nname: hosting-help\n---\n");
    writeFile(path.join(alpha, "skill-data", "hosting-data-policy", "SKILL.md"), "body");
    writeFile(path.join(zeta, "index.cjs"), "module.exports = {}");

    const set = load([base]);

    expect(set.refused).toEqual([]);
    expect(set.packages.map((pkg) => pkg.id)).toEqual(["alpha", "zeta"]);
    const [first, second] = set.packages;
    expect(first.skillsDir).toBe(path.join(alpha, "skills"));
    expect(first.skillDataDir).toBe(path.join(alpha, "skill-data"));
    expect(first.hasCode).toBe(false);
    expect(first.forceLoadAdd).toEqual([]);
    expect(first.forceLoadReplace).toEqual([]);
    expect(second.skillsDir).toBeNull();
    expect(second.hasCode).toBe(true);
  });

  it("reads the package's own config for its code", () => {
    const root = makePackage(base, "pkg");
    writeFile(path.join(root, "index.cjs"), "module.exports = {}");
    writeFile(path.join(root, "config.json"), JSON.stringify({ adminUrl: "https://admin.example" }));

    const [pkg] = load([base]).packages;

    expect(pkg.hasCode).toBe(true);
    expect(pkg.config).toEqual({ adminUrl: "https://admin.example" });
  });

  it.each([
    ["{ not json", "config.json is not valid JSON"],
    ["[1, 2]", "config.json is not a JSON object"],
  ])("refuses a package whose config is %s", (content, reason) => {
    const root = makePackage(base, "pkg");
    writeFile(path.join(root, "config.json"), content);

    expect(load([base]).refused).toEqual([{ path: root, id: "pkg", reason }]);
  });

  it("treats a missing operator folder as no extensions, not a refusal", () => {
    expect(load([path.join(base, "absent")])).toEqual({
      dirs: [path.join(base, "absent")],
      packages: [],
      refused: [],
    });
  });

  it("keeps the first package to claim an id", () => {
    const second = fs.mkdtempSync(path.join(os.tmpdir(), "operator-ext-second-"));
    try {
      fs.chmodSync(second, 0o755);
      makePackage(base, "one", { id: "shared", version: "1.0.0", gateway: ">=0.0.1" });
      const later = makePackage(second, "two", { id: "shared", version: "2.0.0", gateway: ">=0.0.1" });

      const set = load([base, second]);

      expect(set.packages.map((pkg) => pkg.version)).toEqual(["1.0.0"]);
      expect(set.refused).toEqual([{ path: later, id: "shared", reason: "duplicate id" }]);
    } finally {
      fs.rmSync(second, { recursive: true, force: true });
    }
  });
});

describe("the gateway range", () => {
  it("refuses a package outside its range, naming the id", () => {
    const root = makePackage(base, "old", { id: "old", version: "1.0.0", gateway: ">=3.0.0 <4.0.0" });

    const set = load([base]);

    expect(set.packages).toEqual([]);
    expect(set.refused).toEqual([{ path: root, id: "old", reason: "needs gateway >=3.0.0 <4.0.0, this is 4.0.12" }]);
  });

  it.each(["0.0.0", "0.0.0-a2a.b44fbd35e"])(
    "loads on the unreleased build %s and says the range went unchecked",
    (version) => {
      makePackage(base, "pkg", { id: "pkg", version: "1.0.0", gateway: ">=9.0.0" });

      const [pkg] = load([base], { gatewayVersion: version }).packages;

      expect(pkg.rangeChecked).toBe(false);
    },
  );

  it("checks a release's pre-release stamp like any other version", () => {
    makePackage(base, "pkg", { id: "pkg", version: "1.0.0", gateway: ">=4.0.0 <5.0.0" });

    expect(load([base], { gatewayVersion: "4.1.0-rc.1" }).packages[0]?.rangeChecked).toBe(true);
    expect(load([base], { gatewayVersion: "5.0.1" }).refused[0]?.reason).toBe(
      "needs gateway >=4.0.0 <5.0.0, this is 5.0.1",
    );
  });
});

describe("hostile operator folders and packages", () => {
  const refusalReasons = (dirs: string[], opts?: { trustedUid?: number }) =>
    load(dirs, opts).refused.map((refusal) => refusal.reason);

  it("refuses a world-writable operator folder and everything in it", () => {
    makePackage(base, "pkg");
    fs.chmodSync(base, 0o777);

    const set = load([base]);

    expect(set.packages).toEqual([]);
    expect(set.refused.map((r) => r.reason)).toEqual(["operator folder writable by group or others"]);
  });

  it("refuses files the trusted uid does not own", () => {
    makePackage(base, "pkg");

    expect(refusalReasons([base], { trustedUid: uid + 1 })).toEqual([
      `operator folder owned by uid ${uid}, not ${uid + 1}`,
    ]);
  });

  it("refuses a group-writable file inside a package", () => {
    const root = makePackage(base, "pkg");
    writeFile(path.join(root, "prompt.md"), "text", 0o664);

    expect(refusalReasons([base])).toEqual(["prompt.md is writable by group or others"]);
  });

  it("refuses a symlink inside a package, even one pointing inside it", () => {
    const root = makePackage(base, "pkg");
    writeFile(path.join(root, "real.md"), "text");
    fs.symlinkSync(path.join(root, "real.md"), path.join(root, "prompt.md"));

    expect(refusalReasons([base])).toEqual(["prompt.md is a symlink"]);
  });

  it("refuses a symlink out of the package", () => {
    const root = makePackage(base, "pkg");
    const outside = path.join(os.tmpdir(), `operator-ext-secret-${process.pid}`);
    writeFile(outside, "secret");
    try {
      ensureDir(path.join(root, "skills"));
      fs.symlinkSync(outside, path.join(root, "skills", "SKILL.md"));

      expect(refusalReasons([base])).toEqual([`${path.join("skills", "SKILL.md")} is a symlink`]);
    } finally {
      fs.rmSync(outside, { force: true });
    }
  });

  it("refuses a package folder that is itself a symlink", () => {
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "operator-ext-elsewhere-"));
    try {
      fs.chmodSync(elsewhere, 0o755);
      makePackage(elsewhere, "pkg");
      fs.symlinkSync(path.join(elsewhere, "pkg"), path.join(base, "pkg"));

      expect(refusalReasons([base])).toEqual([". is not a plain directory"]);
    } finally {
      fs.rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it("refuses a hard-linked file", () => {
    const root = makePackage(base, "pkg");
    writeFile(path.join(root, "prompt.md"), "text");
    fs.linkSync(path.join(root, "prompt.md"), path.join(base, "outside-link"));

    expect(refusalReasons([base])).toContain("prompt.md is hard-linked");
  });

  it("refuses a package that still ships prompt.md, which is no longer read", () => {
    const root = makePackage(base, "pkg");
    writeFile(path.join(root, "prompt.md"), "No torrents.");

    expect(load([base]).refused).toEqual([
      {
        path: root,
        id: "pkg",
        reason: "prompt.md is no longer read; ship a nano-* skill and list it in forceLoad.add",
      },
    ]);
  });

  it.each([
    ["uppercase", "Acme"],
    ["a Unicode look-alike", "acmé"],
    ["a decomposed accent", "acmé"],
    ["a traversal", "../acme"],
    ["a separator", "acme/cloud"],
    ["a percent-encoding", "acme%2fcloud"],
    ["a leading hyphen", "-acme"],
    ["an empty id", ""],
  ])("refuses an id with %s", (_label, id) => {
    makePackage(base, "pkg", { id, version: "1.0.0", gateway: ">=1.0.0" });

    expect(refusalReasons([base])).toEqual(["manifest id must be lowercase letters, digits and hyphens (1-64)"]);
  });

  it("refuses a malformed manifest, version or range", () => {
    const json = path.join(base, "json");
    ensureDir(json);
    writeFile(path.join(json, "1p.plugin.json"), "{ not json");
    makePackage(base, "version", { id: "version", version: "1.0", gateway: ">=1.0.0" });
    makePackage(base, "range", { id: "range", version: "1.0.0", gateway: "latest" });
    ensureDir(path.join(base, "empty"));

    expect(refusalReasons([base])).toEqual([
      "no 1p.plugin.json",
      "1p.plugin.json is not valid JSON",
      "manifest gateway must be a semver range of gateway versions",
      "manifest version must be a semver version",
    ]);
  });

  it("refuses a stray file in the operator folder rather than reading it", () => {
    writeFile(path.join(base, "README"), "not a package");

    expect(refusalReasons([base])).toEqual([". is not a plain directory"]);
  });
});

describe("the manifest's toolRoles", () => {
  const manifest = (id: string, toolRoles: unknown) => ({ id, version: "1.0.0", gateway: ">=4.0.0", toolRoles });

  it("leaves the grant to every role when the field is absent", () => {
    makePackage(base, "all");

    const [pkg] = load([base]).packages;

    expect(pkg.toolRoles).toBeUndefined();
  });

  it("carries the named roles, deduplicated, in role order", () => {
    makePackage(base, "narrow", manifest("narrow", ["worker", "main", "worker"]));

    const set = load([base]);

    expect(set.refused).toEqual([]);
    expect(set.packages[0].toolRoles).toEqual(["main", "worker"]);
  });

  it("refuses the whole package for a name that is not an operator tool role", () => {
    const cases: Array<[string, unknown]> = [
      ["unknown", ["main", "admin"]],
      ["support", ["support"]],
      ["sandbox", ["sandbox"]],
      ["engram", ["engram"]],
      ["passthrough", ["passthrough"]],
      ["coder", ["coder"]],
      ["case", ["Main"]],
      ["padded", [" main"]],
      ["empty", []],
      ["string", "main"],
      ["number", [1]],
      ["null", null],
    ];
    for (const [id, toolRoles] of cases) {
      makePackage(base, id, manifest(id, toolRoles));
    }

    const set = load([base]);

    expect(set.packages).toEqual([]);
    const reasons = Object.fromEntries(set.refused.map((refusal) => [path.basename(refusal.path), refusal.reason]));
    expect(reasons).toEqual({
      unknown: 'manifest toolRoles may name only main, coordinator or worker (got "admin")',
      support: 'manifest toolRoles may name only main, coordinator or worker (got "support")',
      sandbox: 'manifest toolRoles may name only main, coordinator or worker (got "sandbox")',
      engram: 'manifest toolRoles may name only main, coordinator or worker (got "engram")',
      passthrough: 'manifest toolRoles may name only main, coordinator or worker (got "passthrough")',
      coder: 'manifest toolRoles may name only main, coordinator or worker (got "coder")',
      case: 'manifest toolRoles may name only main, coordinator or worker (got "Main")',
      padded: 'manifest toolRoles may name only main, coordinator or worker (got " main")',
      empty: "manifest toolRoles must be a non-empty list of main, coordinator or worker",
      string: "manifest toolRoles must be a non-empty list of main, coordinator or worker",
      number: "manifest toolRoles may name only main, coordinator or worker (got 1)",
      null: "manifest toolRoles must be a non-empty list of main, coordinator or worker",
    });
  });
});

describe("the manifest's forceLoad", () => {
  const manifest = (id: string, forceLoad: unknown) => ({ id, version: "1.0.0", gateway: ">=4.0.0", forceLoad });
  const skill = (body: string) => `---\nname: x\ndescription: y\n---\n\n${body}\n`;

  it("carries the names of a package that ships every skill it declares", () => {
    const root = makePackage(
      base,
      "cloud",
      manifest("cloud", { add: ["nano-cloud-hosting"], replace: ["nano-guard", "bug-report"] }),
    );
    writeFile(path.join(root, "skill-data", "nano-cloud-hosting", "SKILL.md"), skill("# Hosting"));
    writeFile(path.join(root, "skill-data", "nano-guard", "SKILL.md"), skill("# Strict guard"));
    writeFile(path.join(root, "skills", "bug-report", "SKILL.md"), skill("# Bug report"));

    const set = load([base]);

    expect(set.refused).toEqual([]);
    expect(set.packages[0]).toMatchObject({
      forceLoadAdd: ["nano-cloud-hosting"],
      forceLoadReplace: ["nano-guard", "bug-report"],
    });
  });

  it("refuses a declared skill the package does not ship, or ships empty", () => {
    makePackage(base, "missing", manifest("missing", { replace: ["nano-guard"] }));
    const empty = makePackage(base, "empty", manifest("empty", { add: ["nano-empty"] }));
    writeFile(path.join(empty, "skill-data", "nano-empty", "SKILL.md"), "---\nname: nano-empty\n---\n\n");
    const elsewhere = makePackage(base, "elsewhere", manifest("elsewhere", { add: ["nano-elsewhere"] }));
    writeFile(path.join(elsewhere, "nano-elsewhere", "SKILL.md"), skill("# Not in a skills root"));

    const reasons = Object.fromEntries(load([base]).refused.map((r) => [r.id, r.reason]));

    const shipsNo = (name: string) =>
      `forceLoad names "${name}", but the package ships no skills/${name}/SKILL.md or skill-data/${name}/SKILL.md with a body`;
    expect(reasons).toEqual({
      missing: shipsNo("nano-guard"),
      empty: `forceLoad names "nano-empty", but ${path.join("skill-data", "nano-empty", "SKILL.md")}, the copy that is read, has no body`,
      elsewhere: shipsNo("nano-elsewhere"),
    });
  });

  it("checks the body of the copy that is read, skills/ before skill-data/", () => {
    // The resolver and the host rules take the first non-empty SKILL.md and
    // never fall back past one that holds only frontmatter.
    const shadowed = makePackage(base, "shadowed", manifest("shadowed", { add: ["nano-acme"] }));
    writeFile(path.join(shadowed, "skills", "nano-acme", "SKILL.md"), "---\nname: nano-acme\n---\n");
    writeFile(path.join(shadowed, "skill-data", "nano-acme", "SKILL.md"), skill("ACME RULES"));
    // An empty file is skipped by both readers, so the next copy is the one read.
    const skipped = makePackage(base, "skipped", manifest("skipped", { add: ["nano-acme"] }));
    writeFile(path.join(skipped, "skills", "nano-acme", "SKILL.md"), "");
    writeFile(path.join(skipped, "skill-data", "nano-acme", "SKILL.md"), skill("ACME RULES"));

    const set = load([base]);

    expect(set.packages.map((pkg) => pkg.id)).toEqual(["skipped"]);
    expect(set.refused).toEqual([
      {
        path: shadowed,
        id: "shadowed",
        reason: `forceLoad names "nano-acme", but ${path.join("skills", "nano-acme", "SKILL.md")}, the copy that is read, has no body`,
      },
    ]);
  });

  it("checks a declared name's copy in an earlier package, which is the one read", () => {
    // Undeclared copies in packages that sort first: one with only
    // frontmatter, one over the cap, one with a body.
    const early = makePackage(base, "a-early", manifest("a-early", {}));
    writeFile(path.join(early, "skills", "nano-blank", "SKILL.md"), "---\nname: nano-blank\n---\n");
    writeFile(path.join(early, "skill-data", "nano-big", "SKILL.md"), "x".repeat(FORCE_LOAD_SKILL_MAX_BYTES + 1));
    writeFile(path.join(early, "skill-data", "nano-shared", "SKILL.md"), skill("EARLY RULES"));
    const blank = makePackage(base, "b-blank", manifest("b-blank", { add: ["nano-blank"] }));
    writeFile(path.join(blank, "skill-data", "nano-blank", "SKILL.md"), skill("BLANK RULES"));
    const big = makePackage(base, "c-big", manifest("c-big", { add: ["nano-big"] }));
    writeFile(path.join(big, "skill-data", "nano-big", "SKILL.md"), skill("BIG RULES"));
    const shared = makePackage(base, "d-shared", manifest("d-shared", { add: ["nano-shared"] }));
    writeFile(path.join(shared, "skill-data", "nano-shared", "SKILL.md"), skill("SHARED RULES"));

    const set = load([base]);

    expect(set.packages.map((pkg) => pkg.id)).toEqual(["a-early", "d-shared"]);
    const reasons = Object.fromEntries(set.refused.map((r) => [r.id, r.reason]));
    expect(reasons).toEqual({
      "b-blank": `forceLoad names "nano-blank", but the copy read first is ${path.join("skills", "nano-blank", "SKILL.md")} in package "a-early", which has no body`,
      "c-big": `forceLoad names "nano-big", but the copy read first is ${path.join("skill-data", "nano-big", "SKILL.md")} in package "a-early", which is ${FORCE_LOAD_SKILL_MAX_BYTES + 1} bytes, over ${FORCE_LOAD_SKILL_MAX_BYTES}`,
    });
  });

  it("never counts a refused package's copy against a later one", () => {
    const early = makePackage(base, "a-early", manifest("a-early", {}));
    writeFile(path.join(early, "skills", "nano-blank", "SKILL.md"), "---\nname: nano-blank\n---\n");
    // Refused for nano-blank, so its own frontmatter-only nano-late is never read.
    const middle = makePackage(base, "b-middle", manifest("b-middle", { add: ["nano-blank"] }));
    writeFile(path.join(middle, "skill-data", "nano-blank", "SKILL.md"), skill("BLANK RULES"));
    writeFile(path.join(middle, "skill-data", "nano-late", "SKILL.md"), "---\nname: nano-late\n---\n");
    const late = makePackage(base, "c-late", manifest("c-late", { add: ["nano-late"] }));
    writeFile(path.join(late, "skill-data", "nano-late", "SKILL.md"), skill("LATE RULES"));

    const set = load([base]);

    expect(set.packages.map((pkg) => pkg.id)).toEqual(["a-early", "c-late"]);
    expect(set.refused.map((r) => r.id)).toEqual(["b-middle"]);
  });

  it("refuses an add that names a bundled skill, and a replace that names none", () => {
    const add = makePackage(base, "add", manifest("add", { add: ["nano-guard"] }));
    writeFile(path.join(add, "skill-data", "nano-guard", "SKILL.md"), skill("# Strict guard"));
    const typo = makePackage(base, "typo", manifest("typo", { replace: ["nano-gaurd"] }));
    writeFile(path.join(typo, "skill-data", "nano-gaurd", "SKILL.md"), skill("# Strict guard"));

    const reasons = Object.fromEntries(load([base]).refused.map((r) => [r.id, r.reason]));

    expect(reasons).toEqual({
      add: 'forceLoad.add names the bundled skill "nano-guard"; list it in forceLoad.replace',
      typo: 'forceLoad.replace names "nano-gaurd", which is not a bundled skill',
    });
  });

  it("skips the bundle checks, and only those, when the bundle cannot be read", () => {
    const root = makePackage(base, "typo", manifest("typo", { replace: ["nano-gaurd"] }));
    writeFile(path.join(root, "skill-data", "nano-gaurd", "SKILL.md"), skill("# Strict guard"));
    const missing = makePackage(base, "missing", manifest("missing", { replace: ["nano-guard"] }));

    const set = load([base], { bundledSkills: null });

    expect(set.packages.map((pkg) => pkg.id)).toEqual(["typo"]);
    expect(set.refused.map((r) => r.path)).toEqual([missing]);
  });

  it("caps a declared nano-* file, and only a nano-* one", () => {
    const big = makePackage(base, "big", manifest("big", { add: ["nano-big"] }));
    writeFile(path.join(big, "skill-data", "nano-big", "SKILL.md"), "x".repeat(FORCE_LOAD_SKILL_MAX_BYTES + 1));
    const report = makePackage(base, "report", manifest("report", { replace: ["bug-report"] }));
    writeFile(path.join(report, "skills", "bug-report", "SKILL.md"), "x".repeat(FORCE_LOAD_SKILL_MAX_BYTES + 1));

    const set = load([base]);

    expect(set.packages.map((pkg) => pkg.id)).toEqual(["report"]);
    expect(set.refused.map((r) => r.reason)).toEqual([
      `${path.join("skill-data", "nano-big", "SKILL.md")} is ${FORCE_LOAD_SKILL_MAX_BYTES + 1} bytes, over ${FORCE_LOAD_SKILL_MAX_BYTES}`,
    ]);
  });

  it("refuses the whole package for a malformed forceLoad", () => {
    const cases: Array<[string, unknown, string]> = [
      ["list", ["nano-x"], "manifest forceLoad must be an object with only add and replace"],
      ["null", null, "manifest forceLoad must be an object with only add and replace"],
      ["remove", { remove: ["nano-guard"] }, "manifest forceLoad must be an object with only add and replace"],
      ["string", { add: "nano-x" }, "manifest forceLoad.add must be a list of skill names"],
      ["nonnano", { add: ["hosting-help"] }, 'manifest forceLoad.add may name only nano-* skills (got "hosting-help")'],
      ["twice", { add: ["nano-x", "nano-x"] }, 'manifest forceLoad.add names "nano-x" twice'],
      ["both", { add: ["nano-x"], replace: ["nano-x"] }, 'manifest forceLoad names "nano-x" in both add and replace'],
      [
        "traversal",
        { replace: ["../nano-guard"] },
        'manifest forceLoad.replace may name only lowercase skill folders (got "../nano-guard")',
      ],
      ["case", { add: ["Nano-x"] }, 'manifest forceLoad.add may name only lowercase skill folders (got "Nano-x")'],
      ["number", { replace: [1] }, "manifest forceLoad.replace may name only lowercase skill folders (got 1)"],
    ];
    for (const [id, forceLoad] of cases) {
      makePackage(base, id, manifest(id, forceLoad));
    }

    const set = load([base]);

    expect(set.packages).toEqual([]);
    const reasons = Object.fromEntries(set.refused.map((refusal) => [path.basename(refusal.path), refusal.reason]));
    expect(reasons).toEqual(Object.fromEntries(cases.map(([id, , reason]) => [id, reason])));
  });
});
