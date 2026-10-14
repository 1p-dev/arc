#!/usr/bin/env node
/**
 * Keep the Player One wire header names in ONE place.
 *
 * A header name is a string that has already left this process: a shared
 * voice-bot, a hook caller, a browser bridge and a push relay all put these on
 * a socket. So the OpenClaw-to-Easy rename is a PAIRING -- both spellings
 * accepted, the Player One one emitted -- and a pairing is only true where somebody
 * remembered to write it.
 *
 * Two defects of exactly that shape were live when this guard was written, and
 * both were invisible to the type checker:
 *   - `/v1/responses` scoped its `previous_response_id` reuse on the legacy
 *     session-key header alone, so two clients that had migrated to the Player One
 *     spelling shared one scope and either could reuse the other's response id;
 *   - the voice tunnel copied headers matching `x-player-one-` and nothing else,
 *     so every Player One twin a caller sent was silently dropped on the floor.
 *
 * The fix was one table -- `src/canon/wire-headers.ts` -- and this guard is
 * what stops the class growing back: a NEW raw header literal fails the build
 * and the author is pointed at the table instead of pairing by hand.
 *
 * WHAT IT FLAGS: a string, template or single-quoted literal whose text STARTS
 * with `x-easy-` or `x-openclaw-`, anywhere under `src/` or `extensions/`.
 * Starting at the quote is the whole test: it catches the header names and
 * leaves alone the prose that mentions one mid-sentence (the security audit's
 * report text) and the unrelated names that merely contain the substring (the
 * UI's `application/x-player-one-sidebar-folder` drag types, were this ever pointed
 * at `ui/`).
 *
 * WHAT IT ALLOWS:
 *   - `src/canon/wire-headers.ts`: the table itself.
 *   - `*.test.ts`: never scanned. A test asserting the wire must write the
 *     literal -- one that imports the constant cannot catch a rename, which is
 *     the only thing worth catching here.
 *   - an inline `wire-header-allow: <reason>` on the line or in the comment
 *     block above it, for a site that genuinely cannot import the table. There
 *     is one today: extensions are tenant-disableable packages forbidden from
 *     importing `src/`, and no plugin-SDK seam re-exports the table, so
 *     `extensions/synology-chat/src/webhook-handler.ts` spells its pair out and
 *     is pinned against the canon by a parity test.
 *
 * Adding an allowance is a decision to be argued in review, not a way past a
 * failing build.
 */

import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const SOURCE_ROOTS = ["src", "extensions"];

/** The table itself. */
const CANON_FILES = new Set(["src/canon/wire-headers.ts"]);

/** A literal that IS a header name starts at the quote. */
const HEADER_NAME = /^x-(easy|openclaw)-/i;

/**
 * Inline escape hatch. Put this on the line, or in the comment block directly
 * above it:
 *
 *   // wire-header-allow: <why this site cannot import canon/wire-headers>
 *
 * A reason is required -- the marker without one does not count.
 */
const INLINE_ALLOW = /wire-header-allow:\s*\S/;

export function findViolations(content, fileName) {
  const sourceFile = ts.createSourceFile(fileName, content, ts.ScriptTarget.Latest, true);
  const lines = content.split("\n");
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
    let text;
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      text = node.text;
    } else if (ts.isTemplateExpression(node)) {
      text = node.head.text;
    }
    if (text && HEADER_NAME.test(text)) {
      const line = sourceFile.getLineAndCharacterOfPosition(node.getStart()).line + 1;
      if (!suppressed(line)) {
        found.push({ line, name: text });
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
    } else if (
      entry.isFile() &&
      /\.tsx?$/.test(entry.name) &&
      !/\.test\.tsx?$/.test(entry.name) &&
      !entry.name.endsWith(".d.ts")
    ) {
      yield full;
    }
  }
}

function main() {
  const offenders = [];
  for (const root of SOURCE_ROOTS) {
    for (const file of walk(path.join(repoRoot, root))) {
      const rel = path.relative(repoRoot, file).split(path.sep).join("/");
      if (CANON_FILES.has(rel)) {
        continue;
      }
      for (const violation of findViolations(fs.readFileSync(file, "utf-8"), rel)) {
        offenders.push(`${rel}:${violation.line}  ${violation.name}`);
      }
    }
  }
  if (offenders.length === 0) {
    console.log("check-wire-header-names: OK");
    return;
  }
  console.error("Raw Player One wire header literal found. Take the name from the canon table:");
  console.error("");
  console.error('  import { SESSION_KEY_HEADER, readWireHeader } from "<...>/canon/wire-headers.js";');
  console.error("");
  console.error("A reader takes BOTH spellings through `readWireHeader` (Easy wins); an emitter");
  console.error("sends `pair.easy`; a filter over the whole family uses `isWireHeaderName`. A new");
  console.error("header joins the table -- a pair, or `PLAYER_ONE_ONLY_WIRE_HEADERS` if it is born Player One.");
  console.error("");
  for (const offender of offenders) {
    console.error(`  ${offender}`);
  }
  console.error("");
  console.error(`${offenders.length} site(s). A site that genuinely cannot import the table --`);
  console.error("an extension, which the plugin-SDK boundary lints cut off from `src/` -- says so");
  console.error("at the site and is pinned by a parity test beside the canon module:");
  console.error("");
  console.error("  // wire-header-allow: <why this site cannot import canon/wire-headers>");
  console.error("");
  process.exitCode = 1;
}

main();
