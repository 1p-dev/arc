import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * Every relative import that climbs out of its package must still resolve
 * INSIDE the image, at the path the Dockerfile puts things.
 *
 * #584 made `flowdown/runtime/js/entry-point-schema.mjs` the one Entry Point
 * validator, and two packages reach it by climbing out of themselves. Both
 * builds broke on it, one release apart:
 *
 *   - `Dockerfile.ui` copied `ui/` and `flowdown/lib` and not the runtime, so
 *     the v0.3.169 UI build failed with TS2307.
 *   - `Dockerfile` copied `flowdown/runtime` to `/app/team-orchestration/...`
 *     only, while the plugin bundle resolves `../../../flowdown/runtime/...`
 *     from `/app/team-orchestration/src/runtime` — i.e. `/app/flowdown/...`,
 *     which nothing copied. The Runtime build failed at esbuild.
 *
 * **The second is why this models destinations rather than sources.** A check
 * asking only "is this path COPYd somewhere" PASSES on the broken runtime
 * Dockerfile: `flowdown/runtime` was copied, just not to the place the import
 * lands. Mapping each file to where it sits in the image, and resolving the
 * import from there, is the only version that fails.
 */

const REPO = path.resolve(__dirname, "..", "..");

type Copy = { src: string; dest: string };

/** COPY pairs from one Dockerfile, repo-relative source to absolute image
 *  destination. `--from=` is a stage copy and carries nothing from the build
 *  context, so it cannot satisfy an import from the repo. */
function copies(dockerfile: string): Copy[] {
  const out: Copy[] = [];
  const lines = readFileSync(path.join(REPO, dockerfile), "utf8").split("\n");
  let workdir = "/";
  for (const raw of lines) {
    const line = raw.trim();
    if (/^WORKDIR\s/i.test(line)) {
      const w = line.split(/\s+/)[1];
      workdir = w.startsWith("/") ? w : path.posix.join(workdir, w);
      continue;
    }
    if (!/^COPY\s/i.test(line) || /--from=/i.test(line)) continue;
    const parts = line.slice(5).trim().split(/\s+/).filter((p) => !p.startsWith("--"));
    if (parts.length < 2) continue;
    const destRaw = parts[parts.length - 1];
    const dest = destRaw.startsWith("/") ? destRaw : path.posix.join(workdir, destRaw);
    for (const src of parts.slice(0, -1)) {
      out.push({ src: path.normalize(src.replace(/\/+$/, "")), dest: dest.replace(/\/+$/, "") || "/" });
    }
  }
  return out;
}

/** Where a repo file ends up in the image, for every COPY that places it. */
function imagePaths(repoRel: string, cs: Copy[]): string[] {
  const out: string[] = [];
  for (const c of cs) {
    if (repoRel === c.src) {
      // COPY <file> <dir>/ places it inside; COPY <file> <file> renames it.
      out.push(c.dest.endsWith("/") ? path.posix.join(c.dest, path.basename(repoRel)) : c.dest);
    } else if (repoRel.startsWith(c.src + path.sep)) {
      out.push(path.posix.join(c.dest, repoRel.slice(c.src.length + 1)));
    }
  }
  return out;
}

/**
 * Does this COPY actually put something at `landsAt`?
 *
 * Being under the destination is NOT enough, and assuming it was is how the
 * first version of this test passed against the broken runtime Dockerfile:
 * `COPY runtime/ ./` with WORKDIR /app makes every `/app/...` path look
 * served, including `/app/flowdown/runtime/...` which nothing creates. So map
 * the image path back through the COPY to a repo path and require THAT to
 * exist.
 */
function servesPath(c: Copy, landsAt: string): boolean {
  const destDir = c.dest.endsWith("/") ? c.dest.slice(0, -1) : c.dest;
  // A FILE source produces exactly one path, and the remainder-append below
  // would look for `<file>/<basename>`. Docker accepts both `COPY f d/` (into
  // the directory) and `COPY f d` (as that name), so accept either. The import
  // may name the emitted file (`legacy-names.js` for `legacy-names.ts`), so
  // compare every source spelling of it, as the directory case does below.
  if (!isDirectory(path.join(REPO, c.src))) {
    const placed = [destDir, path.posix.join(destDir, path.basename(c.src))];
    return sourceCandidates(landsAt).some((candidate) => placed.includes(candidate));
  }
  let remainder: string;
  if (landsAt === destDir) remainder = "";
  else if (landsAt.startsWith(`${destDir}/`)) remainder = landsAt.slice(destDir.length + 1);
  else return false;
  return existsAsSource(path.join(REPO, c.src, remainder));
}

function isDirectory(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * TypeScript's ESM imports name the EMITTED file: `../../flowdown/lib/types.js`
 * is `types.ts` on disk. Checking the literal path alone reported every one of
 * those as missing -- eight false positives against a Dockerfile that is
 * correct. So try the literal, then the sources that produce it.
 */
function existsAsSource(candidate: string): boolean {
  for (const t of sourceCandidates(candidate)) {
    try {
      statSync(t);
      return true;
    } catch {
      /* next */
    }
  }
  return false;
}

/** The import path itself, then every source file that emits it. */
function sourceCandidates(candidate: string): string[] {
  const swaps: [RegExp, string[]][] = [
    [/\.js$/, [".ts", ".tsx"]],
    [/\.mjs$/, [".mts"]],
    [/\.cjs$/, [".cts"]],
  ];
  const tries = [candidate];
  for (const [re, exts] of swaps) {
    if (re.test(candidate)) for (const ext of exts) tries.push(candidate.replace(re, ext));
  }
  if (!path.extname(candidate)) {
    for (const ext of [".ts", ".tsx", ".js", ".mjs"]) tries.push(candidate + ext);
    tries.push(path.join(candidate, "index.ts"), path.join(candidate, "index.js"));
  }
  return tries;
}

function sourceFiles(dir: string, includeTests: boolean): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules") continue;
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...sourceFiles(full, includeTests));
    else if (/\.tsx?$/.test(entry) && (includeTests || !/\.(test|spec)\.tsx?$/.test(entry))) out.push(full);
  }
  return out;
}

function relativeImports(text: string, fileName = "file.tsx"): string[] {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, false);
  const out: string[] = [];
  const add = (spec: string) => {
    if (spec.startsWith(".")) out.push(spec);
  };
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
        add(node.moduleSpecifier.text);
      }
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const first = node.arguments[0];
      if (first && ts.isStringLiteralLike(first)) {
        add(first.text);
      }
    } else if (ts.isImportTypeNode(node)) {
      if (ts.isLiteralTypeNode(node.argument) && ts.isStringLiteralLike(node.argument.literal)) {
        add(node.argument.literal.text);
      }
    } else if (ts.isExternalModuleReference(node) && ts.isStringLiteralLike(node.expression)) {
      add(node.expression.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

const TARGETS = [
  {
    pkg: "ui",
    dockerfile: "Dockerfile.ui",
    // `tsc -b` runs in the image over tsconfig's `src`, which includes the
    // tests, so a test that climbs out of ui/ breaks the image build too.
    includeTests: true,
  },
  // The plugin target retired with THE FLIP (chunk 23): plugin/ ships
  // CONTENT only -- there are no sources left to climb out of anything.
  {
    pkg: "runtime",
    dockerfile: "Dockerfile",
    includeTests: false,
  },
] as const;

describe("out-of-package imports resolve inside the image", () => {
  let checked = 0;

  for (const target of TARGETS) {
    it(`${target.pkg} against ${target.dockerfile}`, () => {
      const cs = copies(target.dockerfile);
      // Control: an empty or mis-parsed COPY set makes every case below pass
      // vacuously, and that failure looks exactly like success.
      expect(cs.length, `parsed no COPY pairs from ${target.dockerfile}`).toBeGreaterThan(0);

      const pkgDir = path.join(REPO, target.pkg);
      const problems: string[] = [];
      let escaping = 0;

      for (const file of sourceFiles(path.join(pkgDir, "src"), target.includeTests)) {
        const text = readFileSync(file, "utf8");
        // An import can only climb out of `pkgDir` if a parent-directory segment appears in the file.
        if (!text.includes("..")) continue;
        for (const spec of relativeImports(text, file)) {
          const abs = path.resolve(path.dirname(file), spec);
          if (abs.startsWith(pkgDir + path.sep)) continue;
          escaping += 1;
          const repoRel = path.relative(REPO, file);
          const here = imagePaths(repoRel, cs);
          if (here.length === 0) {
            problems.push(`${repoRel} is not COPYd by ${target.dockerfile} at all`);
            continue;
          }
          // The import must land somewhere the Dockerfile actually creates,
          // from EVERY place this file is copied to.
          for (const from of here) {
            const landsAt = path.posix.resolve(path.posix.dirname(from), spec);
            const served = cs.some((c) => servesPath(c, landsAt));
            if (!served) {
              problems.push(`${repoRel} imports ${spec}; from ${from} that is ${landsAt}, which ${target.dockerfile} never creates`);
            }
          }
        }
      }

      checked += escaping;
      expect(problems).toEqual([]);
    });
  }

  it("checked a non-zero number of out-of-package imports", () => {
    // Without this the three cases above could all pass by finding nothing.
    console.log(`  out-of-package imports checked: ${checked}`);
    expect(checked).toBeGreaterThan(0);
  });
});

describe("relativeImports extracts every import and export form", () => {
  it("catches single-line, multi-line, import type, side-effect, dynamic import(), and export ... from", () => {
    const source = `
import { a } from "./single";
import type { SingleType } from "./single-type";
import {
  b,
  c,
} from "../multiline-value";
import type {
  A,
  B,
} from "../../runtime/src/inbox-contract";
import "./side-effect";
const d1 = import("./dynamic-single");
const d2 = import(
  "../dynamic-multiline"
);
export { e } from "./reexport-single";
export type {
  F,
  G,
} from "../reexport-multiline-type";
export * from "../reexport-star";
export * as ns from "../reexport-ns";
type T = import("../type-query").Foo;
import ts from "typescript";
import { alias } from "@/gateway/inboxApi";
// import { fake } from "../in-line-comment";
/* import type { Fake } from "../in-block-comment"; */
const str = 'import { fake } from "../in-string"';
export function View() { return <div>ok</div>; }
`;
    expect(relativeImports(source, "sample.tsx")).toEqual([
      "./single",
      "./single-type",
      "../multiline-value",
      "../../runtime/src/inbox-contract",
      "./side-effect",
      "./dynamic-single",
      "../dynamic-multiline",
      "./reexport-single",
      "../reexport-multiline-type",
      "../reexport-star",
      "../reexport-ns",
      "../type-query",
    ]);
  });
});
