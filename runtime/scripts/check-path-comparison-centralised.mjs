#!/usr/bin/env node
/**
 * Keep path comparison in ONE place.
 *
 * Deploy 93 (mai, 2026-09-02) was a runtime that would not start because one
 * of about fifty hand-rolled "is this path inside that root" helpers compared
 * `/home/.../.openclaw/hooks/transforms` with `/home/.../.easy/hooks/transforms`
 * and called them different directories. They are the same directory: since
 * the 2026-09-02 resolver ruling the Easy name wins wherever it exists, and
 * `~/.openclaw` is a symlink onto `~/.easy` on every migrated host.
 *
 * The fix was one API in `src/canon/paths.ts` -- isSamePath, isWithin,
 * relativeWithin, findContaining. This guard is what stops the class growing
 * back: a NEW containment test written by hand fails the build and the author
 * is pointed at the API instead of writing helper fifty-one.
 *
 * WHAT IT FLAGS, both shapes the census found:
 *   - `x.startsWith(y)` where the argument mentions a separator -- `path.sep`,
 *     a "/" or "\\" literal, or a template ending in one. That is a prefix
 *     containment test.
 *   - a `path.relative(...)` result tested against `".."`, `"../"` or
 *     `` `..${path.sep}` ``. That is the other way to write the same thing.
 *
 * WHAT IT ALLOWS, and why each one is genuinely not this class:
 *   - `src/canon/paths.ts`: the API itself.
 *   - `src/infra/path-guards.ts` and `src/infra/boundary-path.ts`: the lexical
 *     primitive and the realpath engine the API is BUILT FROM. They cannot go
 *     through it without a cycle.
 *   - the traversal guards named in ALLOWED_TRAVERSAL_GUARDS below, where both
 *     sides come from one string in one call: a caller-supplied relative path
 *     joined onto a root the same function just built. Those ask "did this
 *     input escape", not "are these two routes to one tree", and they must
 *     stay strict and lexical.
 *
 * Adding a file to the allowlist is a decision to be argued in review, not a
 * way past a failing build.
 */

import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const SOURCE_ROOTS = ["src", "extensions"];

/** The API, and the two primitives it is built from. */
const CANON_FILES = new Set(["src/canon/paths.ts", "src/infra/path-guards.ts", "src/infra/boundary-path.ts"]);

/**
 * Inline escape hatch, for a file that is mostly in-class but holds one
 * genuine traversal test. Put this on the line, or the line above it:
 *
 *   // path-comparison-allow: <why this is not a two-route comparison>
 *
 * A reason is required -- the marker without one does not count. Line numbers
 * are deliberately NOT used for the allowlist: they rot the moment anyone
 * edits above them, and the reason belongs at the site anyway.
 */
const INLINE_ALLOW = /path-comparison-allow:\s*\S/;

/**
 * Whole-file allowances. Each is a category, not a backlog item: URL routers,
 * container-namespace paths, archive and staging roots, and traversal guards
 * where both sides come from one string in one call.
 */
const ALLOWED_TRAVERSAL_GUARDS = new Set([
  // -- URL and route prefixes. Not filesystem paths at all; a spelling-aware
  //    comparison would be meaningless, and the security ones must stay
  //    byte-exact.
  "src/canvas-host/server.ts",
  "src/gateway/control-ui-routing.ts",
  "src/gateway/control-ui-shared.ts",
  "src/gateway/control-ui.ts",
  "src/gateway/openai-http.ts",
  "src/gateway/protocol-proxy-http.ts",
  "src/gateway/security-path.ts",
  "src/gateway/server-http.ts",
  "src/gateway/server/http-auth.ts",
  "src/gateway/server/plugins-http/path-context.ts",
  "src/plugins/http-route-overlap.ts",
  "src/infra/exec-obfuscation-detect.ts",

  // -- Identifiers that merely look path-shaped: provider/model routing keys,
  //    log subsystem names, MIME types.
  "src/agents/harness-model.ts",
  "src/agents/model-key.ts",
  "src/agents/tools/image-tool.ts",
  "src/agents/tools/model-routing-status.ts",
  "src/logging/console.ts",
  "src/memory/internal.ts",

  // -- Container-namespace paths. Inside the sandbox there is one spelling and
  //    the host's config home does not exist.
  "src/agents/bash-tools.shared.ts",
  "src/agents/pi-tools.read.ts",
  "src/agents/sandbox-paths.ts",
  "src/agents/sandbox/fs-bridge.ts",
  "src/agents/sandbox/path-utils.ts",
  "src/agents/sandbox/remote-fs-bridge.ts",

  // -- Traversal guards: one string, one call. A caller-supplied path resolved
  //    against a root the same function just built or received, asking "did
  //    this input escape", not "are these two routes to one tree".
  "src/acp/client.ts",
  "src/agents/apply-patch.ts",
  "src/agents/claude-cli-provision.ts",
  "src/agents/path-policy.ts",
  "src/agents/sandbox/ssh-backend.ts",
  "src/agents/skills-install-download.ts",
  "src/agents/skills/catalog/scan.ts",
  "src/agents/tools/avatar-set-tool.ts",
  "src/agents/tools/cli-mirror.ts",
  "src/agents/tools/host-site.ts",
  "src/agents/tools/media-tool-shared.ts",
  "src/agents/tools/summarise-file-tool.ts",
  "src/browser/output-atomic.ts",
  "src/browser/paths.ts",
  "src/config/sessions/targets.ts",
  "src/cron/run-log.ts",
  "src/engram/mutation-policy.ts",
  "src/flowdown/lib/resolver.ts",
  "src/flowdown/runtime/artifact-runner.ts",
  "src/gateway/easy-http/handler.ts",
  "src/gateway/easy-http/routes.ts",
  "src/gateway/session-utils.ts",
  "src/hooks/loader.ts",
  "src/infra/git-commit.ts",
  "src/infra/install-package-dir.ts",
  "src/infra/install-safe-path.ts",
  "src/infra/path-safety.ts",
  "src/knowledge/sandbox-memory-search.ts",
  "src/media-understanding/workspace-attachment-preprocessor.ts",
  "src/memory-spaces/baseline.ts",
  "src/plugins/marketplace.ts",
  "src/plugins/path-safety.ts",
  "src/projects/setup.ts",
  "src/security/scan-paths.ts",
  "src/workspaces/files.ts",

  // -- Archive, staging and import roots. Both sides belong to one archive or
  //    one staging tree; a foreign install's spellings are not this host's.
  "src/backup/apply-flows.ts",
  "src/backup/apply-fs.ts",
  "src/backup/import-archive.ts",
  "src/backup/pack-flows.ts",
  "src/commands/backup-verify.ts",
  "src/commands/cleanup-utils.ts",
  "src/infra/backup-create.ts",

  // -- Build-time repo normalisation, never under `<home>/<state-dirname>`.
  "src/plugin-sdk/api-baseline.ts",

  // -- Cosmetic display trim at the HOME root itself, above the state-dirname
  //    where the two spellings diverge; a miss only prints a longer path.
  "src/utils.ts",

  // -- Extensions. These are tenant-disableable packages and the boundary
  //    lints forbid a relative import out of the package; the plugin SDK
  //    re-exports no path-comparison API today, so they CANNOT reach it.
  //    Each of these is a one-string-one-call guard in any case. If an
  //    extension ever needs the API, export it through `easy/plugin-sdk/*`
  //    rather than deleting these lines.
  "extensions/diffs/src/store.ts",
  "extensions/lobster/src/lobster-tool.ts",
  "extensions/openshell/src/fs-bridge.ts",
]);

function relativeToRepo(file) {
  return path.relative(repoRoot, file).split(path.sep).join("/");
}

/**
 * A separator-bearing argument: `root + path.sep`, `` `${root}/` ``,
 * `root + "/"`. That is a path prefix. A bare `"https://"` or `"/api"` is not,
 * and neither is any literal without a substitution in front of it -- those
 * are ids, URLs, flags and slash-commands, and flagging them was the first
 * draft's mistake.
 */
function isSeparatorBearingArg(arg) {
  if (/\bpath\.sep\b/.test(arg.getText())) {
    return true;
  }
  if (ts.isTemplateExpression(arg)) {
    if (arg.templateSpans.length === 0) {
      return false;
    }
    const tail = arg.templateSpans.at(-1)?.literal.text ?? "";
    return tail === "/" || tail === "\\";
  }
  if (ts.isBinaryExpression(arg) && arg.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const right = arg.right;
    if (ts.isStringLiteral(right) && (right.text === "/" || right.text === "\\")) {
      return true;
    }
    if (/\bpath\.sep\b|\bsep\b/.test(right.getText())) {
      return true;
    }
  }
  return false;
}

/** `<expr>.startsWith(<separator-bearing arg>)` -- a prefix containment test. */
function isPrefixContainment(node) {
  if (!ts.isCallExpression(node)) {
    return false;
  }
  const callee = node.expression;
  if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== "startsWith") {
    return false;
  }
  const [arg] = node.arguments;
  return Boolean(arg) && isSeparatorBearingArg(arg);
}

/** Does this expression read like the result of `path.relative(...)`? */
function looksLikeRelativeResult(node) {
  const text = node.getText();
  return /\brelative\b/i.test(text) || /\brel\b/.test(text);
}

/**
 * The other spelling of the same test: a `path.relative` result compared with
 * `".."` or prefixed with `"../"`.
 */
function isDotDotComparison(node) {
  if (ts.isCallExpression(node)) {
    const callee = node.expression;
    if (
      ts.isPropertyAccessExpression(callee) &&
      callee.name.text === "startsWith" &&
      looksLikeRelativeResult(callee.expression)
    ) {
      const [arg] = node.arguments;
      if (!arg) {
        return false;
      }
      const text = arg.getText();
      return /^["'`]\.\./.test(text) || text.startsWith("`..${");
    }
    return false;
  }
  if (ts.isBinaryExpression(node)) {
    const op = node.operatorToken.kind;
    if (op !== ts.SyntaxKind.EqualsEqualsEqualsToken && op !== ts.SyntaxKind.ExclamationEqualsEqualsToken) {
      return false;
    }
    const [left, right] = [node.left, node.right];
    const literalIsDotDot = (side) => ts.isStringLiteral(side) && side.text === "..";
    if (literalIsDotDot(right) && looksLikeRelativeResult(left)) {
      return true;
    }
    if (literalIsDotDot(left) && looksLikeRelativeResult(right)) {
      return true;
    }
    return false;
  }
  return false;
}

export function findViolations(content, fileName) {
  const sourceFile = ts.createSourceFile(fileName, content, ts.ScriptTarget.Latest, true);
  const lines = content.split("\n");
  /**
   * The marker on the line itself, or anywhere in the comment block directly
   * above it. Walking the block rather than looking back a fixed number of
   * lines is what lets the reason be written at a readable length instead of
   * squeezed onto one line.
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
  const visit = (node) => {
    // The traversal shape is checked FIRST: `rel.startsWith(`..${path.sep}`)`
    // satisfies both tests, and the traversal label is the one that tells the
    // reader what the code is actually doing.
    const line = sourceFile.getLineAndCharacterOfPosition(node.getStart()).line + 1;
    if (isDotDotComparison(node)) {
      if (!suppressed(line)) {
        found.push({ line, kind: "path.relative traversal test" });
      }
    } else if (isPrefixContainment(node)) {
      if (!suppressed(line)) {
        found.push({ line, kind: "startsWith containment" });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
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
      if (CANON_FILES.has(rel) || ALLOWED_TRAVERSAL_GUARDS.has(rel)) {
        continue;
      }
      const violations = findViolations(fs.readFileSync(file, "utf-8"), rel);
      for (const violation of violations) {
        offenders.push(`${rel}:${violation.line}  (${violation.kind})`);
      }
    }
  }
  if (offenders.length === 0) {
    console.log("check-path-comparison-centralised: OK");
    return;
  }
  console.error("Hand-rolled path containment found. Use the canon API instead:");
  console.error("");
  console.error('  import { isSamePath, isWithin, relativeWithin, findContaining } from "<...>/canon/paths.js";');
  console.error("");
  console.error("Take the remainder from `relativeWithin`, never from `isWithin` plus a separate");
  console.error("`path.relative` -- the remainder is only meaningful against the spelling that matched.");
  console.error("");
  for (const offender of offenders) {
    console.error(`  ${offender}`);
  }
  console.error("");
  console.error(`${offenders.length} site(s). A genuine traversal guard -- one string, one call, no`);
  console.error("second route to the same tree -- is marked at the site:");
  console.error("");
  console.error("  // path-comparison-allow: <why this is not a two-route comparison>");
  console.error("");
  console.error("A whole file of them (a URL router, container paths) goes in the file allowlist");
  console.error("in scripts/check-path-comparison-centralised.mjs, with its category.");
  process.exitCode = 1;
}

main();
