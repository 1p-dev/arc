#!/usr/bin/env node
/**
 * Keep the "what may this search reach" decision in ONE place.
 *
 * Issue #688 (2026-09-03): `context_search`'s automatic source set was built
 * from PROJECT MEMBERSHIP without consulting ownership. A legacy engram is a
 * `space_kind: shared` row, so a direct project connection made it look like an
 * ordinary shared member and every agent in the project searched every other
 * agent's private memory. On the tenant that was eleven of twenty Spaces. The
 * same call then trimmed the list at `MAX_SEARCH_SOURCES` in priority order, so
 * the caller's OWN Space -- priority 3, legacy -- was the one dropped.
 *
 * The fix put both rules in `src/knowledge/context-source-resolver.ts`:
 * `memoryBindingOwnedByCaller` and `memoryBindingInAutomaticScope`. This guard
 * is what stops a second, unscoped answer growing beside it. The recurrence it
 * prevents is not a bad edit to the resolver -- the unit and fleet tables catch
 * that -- it is a NEW caller somewhere else that reads the same ingredients and
 * decides for itself, which no test of the resolver can ever see.
 *
 * WHAT IT FLAGS, the three grep-classes the #688 census found:
 *   - reading an access fact off a resolved binding: `<x>.searchAccess`,
 *     `<x>.readAccess`. Filtering bindings on those IS the decision.
 *   - deriving a source-id list from project membership: a call to
 *     `getProjectDirectSourceIds` / `getProjectEffectiveSourceBindings` /
 *     `getProjectSources`, or a read of `<x>.directFoldSourceIds` /
 *     `<x>.projectSourceBindings` / `<x>.projectSources`. The direct and
 *     effective readers were split for project parents
 *     (private-repo/1p/plans/projects/sections/07-project-parents.md C5) so every reader has to choose.
 *   - SQL naming `project_fold_sources` -- reading the membership rows
 *     directly, outside the store that owns them.
 *
 * Object-literal keys and type members are none of these: `searchAccess:
 * access.search` in the snapshot builder is how a binding is POPULATED, and
 * `projectSources: readonly ...` is a declaration. Only reads are flagged.
 *
 * WHAT IT ALLOWS, and why each is genuinely not a second decision:
 *   - `src/knowledge/context-source-resolver.ts`: the decision itself.
 *   - `src/context-sources/store.ts`: the data access. Every
 *     `project_fold_sources` statement in the tree belongs here.
 *   - `src/player-one-db/schema.ts`: the table's own DDL, backfills and migrations.
 *
 * Anything else is marked at the site with a reason:
 *
 *   // search-scope-allow: <why this is not a searchable-source decision>
 *
 * A reason is required; the marker alone does not count. Adding one is a
 * decision to be argued in review, not a way past a failing build. The
 * question to answer in the reason is always the same: does this list ever
 * become a set of sources somebody searches, and if so, what applied
 * `memoryBindingInAutomaticScope` to it?
 */

import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const SOURCE_ROOTS = ["src"];

/** The one module that may decide, and the two that only store and migrate. */
const ALLOWED_FILES = new Set([
  // -- The decision. `memoryBindingOwnedByCaller` and
  //    `memoryBindingInAutomaticScope` live here and nowhere else.
  "src/knowledge/context-source-resolver.ts",

  // -- The data access. Reading and writing `project_fold_sources` is this
  //    file's job; it hands rows to the resolver and never searches anything.
  "src/context-sources/store.ts",

  // -- The table's DDL, its indexes, its backfills and its migrations.
  "src/player-one-db/schema.ts",
]);

const INLINE_ALLOW = /search-scope-allow:\s*\S/;

/** Access facts resolved onto a binding. Reading one is deciding with it. */
const ACCESS_FACTS = new Set(["searchAccess", "readAccess"]);

/** Membership-derived source lists: the ingredient, and its two accessors. */
const MEMBERSHIP_PROPERTIES = new Set(["directFoldSourceIds", "projectSourceBindings", "projectSources"]);
const MEMBERSHIP_FUNCTIONS = new Set([
  "getProjectDirectSourceIds",
  "getProjectEffectiveSourceBindings",
  "getProjectSources",
]);

const MEMBERSHIP_TABLE = "project_fold_sources";

function relativeToRepo(file) {
  return path.relative(repoRoot, file).split(path.sep).join("/");
}

/** The name a call expression invokes, whether bare or through an object. */
function calleeName(node) {
  const callee = node.expression;
  if (ts.isIdentifier(callee)) {
    return callee.text;
  }
  if (ts.isPropertyAccessExpression(callee)) {
    return callee.name.text;
  }
  return null;
}

function classify(node) {
  if (ts.isPropertyAccessExpression(node)) {
    if (ACCESS_FACTS.has(node.name.text)) {
      return "binding access fact read";
    }
    if (MEMBERSHIP_PROPERTIES.has(node.name.text)) {
      return "project-membership source list";
    }
    return null;
  }
  if (ts.isCallExpression(node)) {
    const name = calleeName(node);
    return name && MEMBERSHIP_FUNCTIONS.has(name) ? "project-membership source list" : null;
  }
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node)) {
    return node.text.includes(MEMBERSHIP_TABLE) ? "project_fold_sources row read" : null;
  }
  if (ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
    return node.text.includes(MEMBERSHIP_TABLE) ? "project_fold_sources row read" : null;
  }
  return null;
}

export function findViolations(content, fileName) {
  const sourceFile = ts.createSourceFile(fileName, content, ts.ScriptTarget.Latest, true);
  const lines = content.split("\n");
  /**
   * The marker on the line itself, or anywhere in the comment block directly
   * above it -- so a reason can be written at a readable length instead of
   * squeezed onto one line. Line numbers are deliberately not used for the
   * allowance: they rot the moment anyone edits above them.
   */
  const suppressed = (line) => {
    if (INLINE_ALLOW.test(lines[line - 1] ?? "")) {
      return true;
    }
    for (let cursor = line - 2; cursor >= 0; cursor -= 1) {
      const text = (lines[cursor] ?? "").trim();
      if (text === "") {
        continue;
      }
      if (!text.startsWith("//") && !text.startsWith("*") && !text.startsWith("/*")) {
        return false;
      }
      if (INLINE_ALLOW.test(text)) {
        return true;
      }
    }
    return false;
  };
  const found = [];
  const seenLines = new Set();
  const visit = (node) => {
    const kind = classify(node);
    if (kind) {
      const line = sourceFile.getLineAndCharacterOfPosition(node.getStart()).line + 1;
      // One report per line: a chained `scope.projectSources.map(...)` is one
      // site to fix, not three, and three copies of it read as three defects.
      if (!seenLines.has(line) && !suppressed(line)) {
        seenLines.add(line);
        found.push({ line, kind });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found.toSorted((left, right) => left.line - right.line);
}

function* walk(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist" || entry.name === ".generated") {
        continue;
      }
      yield* walk(full);
    } else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
      yield full;
    }
  }
}

function main() {
  const offenders = [];
  for (const root of SOURCE_ROOTS) {
    for (const file of walk(path.join(repoRoot, root))) {
      const rel = relativeToRepo(file);
      if (ALLOWED_FILES.has(rel)) {
        continue;
      }
      for (const violation of findViolations(fs.readFileSync(file, "utf-8"), rel)) {
        offenders.push(`${rel}:${violation.line}  (${violation.kind})`);
      }
    }
  }
  if (offenders.length === 0) {
    console.log("check-search-scope-centralised: OK");
    return;
  }
  console.error("A searchable-source set is being derived outside the resolver. Ownership");
  console.error("beats membership, and only one module knows that:");
  console.error("");
  console.error('  import { resolveEffectiveContextSources } from "<...>/knowledge/context-source-resolver.js";');
  console.error("  // or, for a call that already has a project scope:");
  console.error('  import { resolveContextSearchSources } from "<...>/search/context-search-scope.js";');
  console.error("");
  console.error("Take the searched set from `allowedSourceIds`. Project membership is the");
  console.error("project's inventory, not a search grant -- issue #688, 2026-09-03.");
  console.error("");
  for (const offender of offenders) {
    console.error(`  ${offender}`);
  }
  console.error("");
  console.error(`${offenders.length} site(s). A read that never becomes a searched set -- a management`);
  console.error("listing, an inventory view, the write path's own read-back -- is marked at the site:");
  console.error("");
  console.error("  // search-scope-allow: <why this is not a searchable-source decision>");
  console.error("");
  console.error("A whole file of them goes in ALLOWED_FILES in");
  console.error("scripts/check-search-scope-centralised.mjs, with its category.");
  process.exitCode = 1;
}

main();
