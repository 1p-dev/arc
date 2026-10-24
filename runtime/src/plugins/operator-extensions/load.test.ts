import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadOperatorExtensions, OPERATOR_PROMPT_MAX_BYTES } from "./load.js";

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

function load(dirs: string[], opts: { gatewayVersion?: string; trustedUid?: number } = {}) {
  return loadOperatorExtensions({
    dirs,
    gatewayVersion: opts.gatewayVersion ?? "4.0.12",
    trustedUid: opts.trustedUid ?? uid,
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
  it("loads a package's prompt and skill roots, sorted by id", () => {
    const zeta = makePackage(base, "zeta");
    const alpha = makePackage(base, "alpha");
    writeFile(path.join(alpha, "prompt.md"), "\r\nNo torrents.\r\n\r\nNo PHI.\r\n");
    writeFile(path.join(alpha, "skills", "hosting-help", "SKILL.md"), "---\nname: hosting-help\n---\n");
    writeFile(path.join(alpha, "skill-data", "hosting-data-policy", "SKILL.md"), "body");
    writeFile(path.join(zeta, "index.cjs"), "module.exports = {}");

    const set = load([base]);

    expect(set.refused).toEqual([]);
    expect(set.packages.map((pkg) => pkg.id)).toEqual(["alpha", "zeta"]);
    const [first, second] = set.packages;
    expect(first.prompt).toBe("No torrents.\n\nNo PHI.");
    expect(first.skillsDir).toBe(path.join(alpha, "skills"));
    expect(first.skillDataDir).toBe(path.join(alpha, "skill-data"));
    expect(first.hasCode).toBe(false);
    expect(second.prompt).toBeNull();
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

  it("refuses an oversized prompt", () => {
    const root = makePackage(base, "pkg");
    writeFile(path.join(root, "prompt.md"), "x".repeat(OPERATOR_PROMPT_MAX_BYTES + 1));

    expect(refusalReasons([base])).toEqual([
      `prompt.md is ${OPERATOR_PROMPT_MAX_BYTES + 1} bytes, over ${OPERATOR_PROMPT_MAX_BYTES}`,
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
