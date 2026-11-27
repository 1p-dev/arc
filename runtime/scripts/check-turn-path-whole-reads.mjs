#!/usr/bin/env node
/**
 * Nothing on the per-turn path reads a whole transcript or a whole session
 * store.
 *
 * WHY THIS EXISTS. Between 0.3.193 and 0.3.204 four separate per-turn whole
 * reads shipped, and every one of them was found by a person driving load at a
 * tenant, never by a test:
 *
 *   1. `repairSessionFileIfNeeded` read the whole transcript, split it and
 *      parsed every line, and then pi's `SessionManager.open` read and parsed
 *      the same file again in its constructor -- twice per turn, synchronously,
 *      linear in the file. 1221 ms + 459 ms warm at 96 MB; 12,848 ms on the
 *      0.3.197 tenant with `queueAhead=0`. Fixed 93d0935e9.
 *   2. The project move's tail append opened the whole file whenever the
 *      sequence seed was unavailable. Fixed ab2a95ea5.
 *   3. Every transcript listener began `update.sessionKey ??
 *      resolveSessionKeyForTranscriptFile(update.sessionFile)`, and that
 *      fallback loads the combined session store and `realpathSync`-walks every
 *      key in it -- 852 to 1252 ms at the tenant's 5788 sessions, flat in the
 *      transcript's size, which is why the worst 0.3.198 blocks were notices on
 *      brand-new EMPTY sessions. Fixed e4f684338 and 5724c1779.
 *   4. The search indexer's crawl and `setProject` in process (0.3.196).
 *
 * The battery could not have caught any of them. The concurrency e2e seeds the
 * chat catalogue rather than the session store and measures nothing on a long
 * transcript, so a whole-store walk and a whole-transcript parse both ran inside
 * it, green, for four releases. The battery half of the answer is
 * `src/gateway/turn-path-scan-budget.e2e.test.ts`, which measures the bytes and
 * the loop. This half is the cheap one: it refuses the SHAPE, statically, before
 * anybody has to reproduce a tenant to see it.
 *
 * HOW IT WORKS. The turn path is an explicit list of entry modules -- the pi
 * runner, the session-input service and its gateway half, the command-queue
 * consumers, the two system-entry writers, the transcript inject handler,
 * steering, the transcript listeners, the session-index handlers, and the three
 * modules the 0.3.197 fix created. From those it walks the STATIC import graph
 * (type-only imports erased, because they erase at run time too) and classifies
 * every call site in it.
 *
 * WHAT IS FORBIDDEN in that graph, one rule per incident:
 *
 *   whole-store         a call to a whole-store materialiser -- `loadSessionStore`,
 *                       `loadCombinedSessionStoreForGateway`,
 *                       `loadSessionStoreSummary`, `readSessionStoreReadOnly`,
 *                       `importLegacySessionStoreJsonFile`, `dbReadAllEntries`.
 *                       None of them takes a session key: they materialise the
 *                       map. The point-query helpers are
 *                       `resolveSessionEntryByKey` / `updateSessionStoreEntry`.
 *   whole-transcript    `readFile` / `readFileSync` (bare or through `fs.` /
 *                       `fs.promises.`), or `readTranscriptFile` /
 *                       `readTranscriptFileSync`, on an argument that names a
 *                       transcript or a session store.
 *   sessions-readdir    `readdir` / `readdirSync` of a sessions directory.
 *   pi-whole-open       `SessionManager.open(...)`, which reads and parses the
 *                       whole transcript in its constructor. Incident 1.
 *                       `openSessionManagerOffLoop` is the replacement.
 *   store-walk-realpath `realpathSync` inside a loop over a store or a session
 *                       map. Incident 3's per-candidate syscall.
 *
 * WHAT IS NOT JUDGED HERE. Two exemptions, both by file and both stated:
 * `GRAPH_STOPS` are modules the walk does not go THROUGH (a tool body runs when
 * the model calls it, not once per turn), and `STORE_OWNERS` are the modules
 * whose job IS the whole store or the sessions directory, where a call site
 * cannot be judged at all -- the judgement belongs at their callers, which this
 * check reaches.
 *
 * THE TWO MARKERS. A site in the graph is either fixed, or marked at the site:
 *
 *   // turn-path: whole-read allowed because <reason>
 *   // turn-path: whole-read KNOWN <name> -- <what it costs and when it runs>
 *
 * `allowed` says the read is fine and why. `KNOWN` says it is a real per-turn
 * whole read that has not been fixed yet -- a stated debt, counted against
 * `KNOWN_OPEN_BUDGET` below, so the next one is red and the standing ones are a
 * number somebody chose rather than folklore. The marker sits on the line or
 * anywhere in the comment block directly above it, and a reason is required:
 * the marker alone does not count. Both are counted and both are printed on
 * every run, green or red, because a debt nobody prints is a debt nobody pays.
 *
 * The reason to write is always the same question: does this run once per turn,
 * and is what it reads bounded by anything other than the file's size?
 */

import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

/**
 * The per-turn path, by entry module. Each of these either runs on every turn
 * or is a writer a turn drives, and each carries the reason it is here so a
 * later reader can argue with the list rather than guess at it.
 */
export const TURN_PATH_ENTRIES = [
  {
    file: "src/agents/pi-embedded-runner/run.ts",
    why: "the pi runner: one turn, end to end",
  },
  {
    file: "src/agents/pi-embedded-runner/run/attempt.ts",
    why: "one attempt of a turn; incident 1 was here",
  },
  {
    file: "src/agents/pi-embedded-runner/compact.ts",
    why: "compaction is a queued task on the same session lane",
  },
  {
    file: "src/agents/session-input/service.ts",
    why: "the session-input service: what a turn is delivered through",
  },
  {
    file: "src/agents/session-input/gateway.ts",
    why: "its gateway half, per delivery",
  },
  {
    file: "src/auto-reply/reply/get-reply-run.ts",
    why: "a command-queue consumer: it enqueues the turn",
  },
  {
    file: "src/agents/pi-embedded-runner/tool-result-truncation.ts",
    why: "runs inside a turn when a result overflows",
  },
  {
    file: "src/sessions/system-entry.ts",
    why: "the system-entry writer; incident 2 was here",
  },
  {
    file: "src/gateway/system-entry.ts",
    why: "the gateway-side system-entry writer",
  },
  {
    file: "src/sessions/transcript-tail-append.ts",
    why: "the tail append; incident 2's fix",
  },
  {
    file: "src/gateway/server-methods/chat-transcript-inject.ts",
    why: "chat.transcript.inject, a per-turn writer",
  },
  {
    file: "src/agents/steering-armed.ts",
    why: "steering: read on every turn that can be steered",
  },
  { file: "src/agents/steering-pending.ts", why: "steering's pending queue" },
  {
    file: "src/sessions/transcript-events.ts",
    why: "the emitter every transcript write fans out through",
  },
  {
    file: "src/gateway/session-transcript-key.ts",
    why: "incident 3: the resolver a keyless listener falls back to",
  },
  {
    file: "src/gateway/sessions-history-http.ts",
    why: "a transcript listener",
  },
  {
    file: "src/gateway/server-methods/session-index.ts",
    why: "the session-index handlers",
  },
  {
    file: "src/sessions/session-manager-open.ts",
    why: "incident 1's fix: the off-loop open",
  },
  {
    file: "src/agents/session-file-repair.ts",
    why: "incident 1's other half: the repair scan",
  },
];
/**
 * `src/gateway/server.impl.ts` registers two more transcript listeners and is
 * deliberately NOT an entry: it is the whole gateway, so its graph is the whole
 * runtime and the check would say nothing about turns. What those two listeners
 * RUN is `session-transcript-key.ts`, which is an entry above, and that is the
 * module incident 3 was in.
 */

/**
 * Modules the walk does not go through, with the reason each is not per-turn
 * work. A stop is a claim about when code runs, so it is stated and short.
 */
export const GRAPH_STOPS = [
  {
    file: "src/agents/player-one-tools.ts",
    why: "the tool catalogue: a tool body runs when the model calls it, not once per turn. Without this stop the graph is 2203 modules -- half the tree -- and every on-demand listing tool reads as turn work.",
  },
];

/**
 * Files whose job IS the whole store or the sessions directory. A call site
 * inside one of these cannot be judged: `loadSessionStore` inside the session
 * store is the store's own implementation. The judgement belongs at their
 * callers, and this check reaches every caller that is on the turn path.
 */
export const STORE_OWNERS = [
  { file: "src/config/sessions/store.ts", why: "the session store itself" },
  {
    file: "src/config/sessions/store-read.ts",
    why: "the store's read-only view",
  },
  {
    file: "src/config/sessions/store-summary.ts",
    why: "the store's summary reader",
  },
  {
    file: "src/config/sessions/store-sqlite-readonly.ts",
    why: "the read-only SQLite opener for store-read and store-summary",
  },
  {
    file: "src/config/sessions/session-store.ts",
    why: "the SessionStore class over the same rows",
  },
  {
    file: "src/config/sessions/disk-budget.ts",
    why: "the sessions-directory disk sweep, by definition a walk",
  },
  {
    file: "src/sessions/session-files.ts",
    why: "the session-file listing surface: listings, deleted-transcript indexes",
  },
];

/**
 * How many `KNOWN` markers may stand. Today's count, chosen from the reads this
 * check found on main when it was written. Raising it is a decision to be
 * argued; lowering it is what fixing one looks like.
 *
 * 7 -> 6 on 2026-09-15 (#735): `subagent-capabilities` was the one KNOWN that
 * only ever wanted a single entry, and it sat on the tool-policy path, so every
 * turn paid a whole-store read to answer a point lookup. Its by-sessionId arm
 * was the reason the read survived the first pass; #727's v5
 * `idx_sessions_session_id_json` gave it an index to follow.
 *
 * 6 -> 0 on 2026-09-15: the six standing whole-TRANSCRIPT reads, in one pass.
 * Four of them wanted the end of the file and nothing else, and now read it:
 * the two injects and the outbound delivery mirror append through
 * `transcript-tail-append.ts`, the mirror's idempotency check through the
 * bounded window `gateway/system-entry.ts` already used
 * (`sessions/transcript-idempotency.ts` now owns it for both), and the turn
 * stamp -- the one thing that kept the keyed inject on `SessionManager` --
 * through `sessions/transcript-tail-branch.ts`, which serves the same
 * 256-entry leaf walk from a grown tail window and refuses rather than answer
 * from a short chain. The remaining two, the tool-result truncation and the
 * transcript rewrite, genuinely rewrite the whole branch and cannot be
 * bounded in bytes; they are context-overflow and abort recovery rather than
 * per-turn reads, and they now take `openSessionManagerOffLoop`, so the same
 * pass arrives as 1 MB slices instead of one indivisible block.
 *
 * Zero is a real floor, not a tidy number: every whole read left on this path
 * is now either the named fallback of a bounded path or a site that says why.
 * The next KNOWN is a decision, and it starts the list again from one.
 */
export const KNOWN_OPEN_BUDGET = 0;

const ALLOWED_MARKER = /turn-path:\s*whole-read allowed because\s+\S/;
const KNOWN_MARKER = /turn-path:\s*whole-read KNOWN\s+\S/;

/** Materialisers that answer with the whole map; none of them takes a key. */
const WHOLE_STORE_CALLS = new Set([
  "loadSessionStore",
  "loadSessionStoreSummary",
  "readSessionStoreReadOnly",
  "loadCombinedSessionStoreForGateway",
  "importLegacySessionStoreJsonFile",
  "dbReadAllEntries",
]);

// `readTranscriptFile` / `readTranscriptFileSync` (sessions/transcript-file.ts) are the same whole read with the
// transcript's own name not followed (#169): they stay in sight here.
const READ_FILE_CALLS = new Set(["readFile", "readFileSync", "readTranscriptFile", "readTranscriptFileSync"]);
const READ_DIR_CALLS = new Set(["readdir", "readdirSync"]);

/**
 * What makes an argument a transcript or a store. Name-based on purpose: the
 * four incidents were all one identifier away from being obvious, and a
 * type-aware rule would need the whole programme for a check that has to run in
 * seconds. `jsonl` is in the list because a fabricated path is spelt that way.
 */
const TRANSCRIPT_ARGUMENT = /transcript|sessionfile|sessionpath|sessionsdir|sessionsfile|storepath|jsonl/i;

/** Iterables that make a `realpathSync` inside them a walk of the store. */
const STORE_ITERABLE = /\bstore\b|sessions|entries|candidates/i;

const LOOPING_METHODS = new Set(["map", "forEach", "filter", "find", "some", "every", "flatMap", "reduce"]);

/** Resolve a relative specifier the way the bundler does: `./x.js` is `./x.ts`. */
function resolveRelative(fromFile, specifier) {
  if (!specifier.startsWith(".")) {
    return null;
  }
  const base = path.resolve(path.dirname(fromFile), specifier);
  const candidates = [];
  if (base.endsWith(".js")) {
    candidates.push(`${base.slice(0, -3)}.ts`, `${base.slice(0, -3)}.tsx`);
  }
  candidates.push(`${base}.ts`, base, path.join(base, "index.ts"));
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // not this one
    }
  }
  return null;
}

const parsed = new Map();
function parseFile(file) {
  let sourceFile = parsed.get(file);
  if (!sourceFile) {
    sourceFile = ts.createSourceFile(file, fs.readFileSync(file, "utf-8"), ts.ScriptTarget.Latest, true);
    parsed.set(file, sourceFile);
  }
  return sourceFile;
}

/**
 * The static import graph from the entries, with the module each was first
 * reached from, so a violation can print the chain that put it on the turn
 * path. Type-only imports are skipped because they erase at run time.
 */
export function buildTurnPathGraph(options = {}) {
  const root = options.repoRoot ?? repoRoot;
  const entries = options.entries ?? TURN_PATH_ENTRIES;
  const stops = new Set((options.stops ?? GRAPH_STOPS).map((stop) => stop.file));
  const reachedFrom = new Map();
  const missingEntries = [];
  const queue = [];
  for (const entry of entries) {
    const file = path.join(root, entry.file);
    if (!fs.existsSync(file)) {
      missingEntries.push(entry.file);
      continue;
    }
    if (!reachedFrom.has(file)) {
      reachedFrom.set(file, null);
      queue.push(file);
    }
  }
  const seen = new Set();
  while (queue.length > 0) {
    const file = queue.shift();
    if (seen.has(file)) {
      continue;
    }
    seen.add(file);
    if (stops.has(path.relative(root, file).split(path.sep).join("/"))) {
      continue;
    }
    const sourceFile = parseFile(file);
    const visit = (node) => {
      if (
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier)
      ) {
        const typeOnly =
          (ts.isImportDeclaration(node) && node.importClause?.isTypeOnly === true) ||
          (ts.isExportDeclaration(node) && node.isTypeOnly === true);
        if (!typeOnly) {
          const resolved = resolveRelative(file, node.moduleSpecifier.text);
          if (resolved && !reachedFrom.has(resolved)) {
            reachedFrom.set(resolved, file);
            queue.push(resolved);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }
  return { reachedFrom, missingEntries };
}

/** The chain from the entry that first reached `file`, innermost last. */
export function importChainFor(reachedFrom, file, root = repoRoot) {
  const chain = [];
  let cursor = file;
  const guard = new Set();
  while (cursor && !guard.has(cursor)) {
    guard.add(cursor);
    chain.push(path.relative(root, cursor).split(path.sep).join("/"));
    cursor = reachedFrom.get(cursor) ?? null;
  }
  return chain.toReversed();
}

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

function isLoop(node) {
  if (
    ts.isForStatement(node) ||
    ts.isForOfStatement(node) ||
    ts.isForInStatement(node) ||
    ts.isWhileStatement(node) ||
    ts.isDoStatement(node)
  ) {
    return true;
  }
  return ts.isCallExpression(node) && LOOPING_METHODS.has(calleeName(node) ?? "");
}

/**
 * Every forbidden read in one file, with the rule it broke and the marker (if
 * any) that stands over it. Exported so the self-test can plant a read in a
 * fixture string and watch this find it, without writing a file anywhere.
 */
export function findViolations(content, fileName) {
  const sourceFile = ts.createSourceFile(fileName, content, ts.ScriptTarget.Latest, true);
  const lines = content.split("\n");
  const markerAt = (line) => {
    const own = lines[line - 1] ?? "";
    if (KNOWN_MARKER.test(own)) {
      return "known";
    }
    if (ALLOWED_MARKER.test(own)) {
      return "allowed";
    }
    // Anywhere in the comment block directly above, so a reason can be written
    // at a readable length. Line numbers are never used for an allowance: they
    // rot the moment anyone edits above them.
    for (let cursor = line - 2; cursor >= 0; cursor -= 1) {
      const text = (lines[cursor] ?? "").trim();
      if (text === "") {
        continue;
      }
      if (!text.startsWith("//") && !text.startsWith("*") && !text.startsWith("/*")) {
        return null;
      }
      if (KNOWN_MARKER.test(text)) {
        return "known";
      }
      if (ALLOWED_MARKER.test(text)) {
        return "allowed";
      }
    }
    return null;
  };

  const found = [];
  const seenLines = new Set();
  const record = (node, rule, detail) => {
    const line = sourceFile.getLineAndCharacterOfPosition(node.getStart()).line + 1;
    // One report per line: a chained expression is one site to fix, not three.
    if (seenLines.has(line)) {
      return;
    }
    seenLines.add(line);
    found.push({ line, rule, detail, marker: markerAt(line) });
  };

  const visit = (node, loopIterables) => {
    if (ts.isCallExpression(node)) {
      const name = calleeName(node);
      const calleeText = node.expression.getText(sourceFile);
      const firstArgument = node.arguments[0]?.getText(sourceFile) ?? "";
      if (calleeText === "SessionManager.open") {
        record(node, "pi-whole-open", "SessionManager.open parses the whole transcript in its constructor");
      } else if (name && WHOLE_STORE_CALLS.has(name)) {
        record(node, "whole-store", `${name}() materialises the whole session store`);
      } else if (name && READ_FILE_CALLS.has(name) && TRANSCRIPT_ARGUMENT.test(firstArgument)) {
        record(node, "whole-transcript", `${calleeText}(${firstArgument}) reads the whole file`);
      } else if (name && READ_DIR_CALLS.has(name) && TRANSCRIPT_ARGUMENT.test(firstArgument)) {
        record(node, "sessions-readdir", `${calleeText}(${firstArgument}) lists the sessions directory`);
      } else if (name === "realpathSync" && loopIterables.some((text) => STORE_ITERABLE.test(text))) {
        record(node, "store-walk-realpath", "realpathSync inside a loop over the session store");
      }
    }
    let nextIterables = loopIterables;
    if (isLoop(node)) {
      const subject = ts.isCallExpression(node)
        ? ts.isPropertyAccessExpression(node.expression)
          ? node.expression.expression.getText(sourceFile)
          : ""
        : (node.expression?.getText(sourceFile) ?? "");
      nextIterables = [...loopIterables, subject];
    }
    ts.forEachChild(node, (child) => visit(child, nextIterables));
  };
  visit(sourceFile, []);
  return found.toSorted((left, right) => left.line - right.line);
}

/**
 * Request-path modules that must contain NO whole-store call at all, annotated
 * or otherwise -- the three gateway session RPCs of GitHub #727 and the readers
 * they were converted onto.
 *
 * These are not on the turn path, so the graph walk above never reaches them,
 * and that is exactly how they stayed on `loadCombinedSessionStoreForGateway`
 * for the whole of the Phase 0 and Phase 1 conversion: `sessions.list`,
 * `sessions.resolve` and `sessions.usage` each read and JSON-parsed every row of
 * `sessions.db` to answer a request that returns a page or one row (about 600 ms
 * at 7,000 sessions on tenant-1a2b3c4e, synchronously on the shared event loop, in
 * front of every other client call in flight).
 *
 * This list is deliberately stricter than the turn-path rule: no annotation
 * escape hatch. The whole point is that a request-path reader has a point query
 * or a page available for every question it asks, so "allowed because" is not a
 * sentence that can be finished here. If one of these genuinely needs the whole
 * map again, that is a design decision, and taking the file off this list is
 * where it gets made.
 */
export const NO_WHOLE_STORE_FILES = [
  {
    file: "src/gateway/sessions-resolve.ts",
    why: "sessions.resolve: key, sessionId and label are all point queries",
  },
  {
    file: "src/gateway/server-methods/usage.ts",
    why: "sessions.usage: bounded, indexed reads only",
  },
  {
    file: "src/gateway/server-session-key.ts",
    why: "run-id lookup: indexed on $.sessionId",
  },
  {
    file: "src/agents/tools/session-status-tool.ts",
    why: "session_status inside a turn: indexed on $.sessionId",
  },
];

/**
 * `src/gateway/server-methods/sessions.ts` is NOT on that list and must not be:
 * it is the whole sessions RPC surface, including handlers that legitimately
 * sweep (maintenance, pruning). What #727 changed there is `sessions.list`,
 * whose listing now lives in `listSessionsPageCooperatively`, and that function
 * is covered because `session-utils.ts` is reached by the turn-path walk.
 */

/** Files that must hold no whole-store call, checked by name rather than by graph. */
export function scanNoWholeStoreFiles(options = {}) {
  const root = options.repoRoot ?? repoRoot;
  const entries = options.files ?? NO_WHOLE_STORE_FILES;
  const violations = [];
  const missing = [];
  for (const entry of entries) {
    const absolute = path.resolve(root, entry.file);
    if (!fs.existsSync(absolute)) {
      missing.push(entry.file);
      continue;
    }
    for (const violation of findViolations(fs.readFileSync(absolute, "utf-8"), entry.file)) {
      if (violation.rule === "whole-store") {
        violations.push({ ...violation, file: entry.file, why: entry.why });
      }
    }
  }
  return { violations, missing };
}

/** Walk the turn path and classify every site in it. */
/**
 * The three whole-store functions, and the ONLY modules allowed to import them.
 *
 * #735 closed the door the other way round from `NO_WHOLE_STORE_FILES`. That
 * list names files that must not scan; this one names the only files that may,
 * so a new caller fails the check by existing rather than by being noticed. The
 * issue was opened because nine whole-store holds a boot could not be attributed
 * to any caller -- the way that stays fixed is that there are no callers to
 * attribute.
 *
 * Each entry carries its reason. Removing one is how a file gets converted;
 * ADDING one is a decision to re-introduce a whole-store read, and wants the
 * same argument as raising KNOWN_OPEN_BUDGET.
 */
export const WHOLE_STORE_FUNCTIONS = ["loadSessionStore", "loadCombinedSessionStoreForGateway", "updateSessionStore"];

/** Modules the three may be imported FROM. An import from anywhere else is not one of these. */
const WHOLE_STORE_SOURCES = [
  "config/sessions.js",
  "config/sessions/store.js",
  "config/sessions/store.runtime.js",
  "config/sessions/session-store.js",
  "player-one/plugin-sdk/config-runtime",
];

export const WHOLE_STORE_IMPORT_ALLOWLIST = [
  // 1. The store itself. These define and compose the functions.
  { file: "src/config/sessions/store.ts", why: "defines them" },
  { file: "src/config/sessions/store.runtime.ts", why: "the runtime re-export seam" },
  { file: "src/config/sessions/session-store.ts", why: "the SessionStore facade, including loadAll" },
  { file: "src/config/sessions.ts", why: "the barrel" },
  // 2. The export path: these re-export, they do not call.
  { file: "src/library.ts", why: "library export surface" },
  { file: "src/index.ts", why: "entry export surface" },
  { file: "src/extensionAPI.ts", why: "extension API export surface" },
  { file: "src/plugins/runtime/runtime-agent.ts", why: "plugin runtime export surface" },
  { file: "src/plugins/runtime/types-core.ts", why: "plugin runtime type surface" },
  { file: "src/plugin-sdk/config-runtime.ts", why: "plugin-SDK export surface" },
  // 3. The combined materialiser, and the one degraded branch that uses it.
  {
    file: "src/gateway/session-utils.ts",
    why: "IS the combined materialiser, plus the sessions.list fallback taken only when SQLite cannot answer",
  },
  // 4. CLI commands whose whole job is the whole store.
  {
    file: "src/commands/sessions-cleanup.ts",
    why: "store maintenance (prune stale, cap count): it rewrites the map, so it must hold the map",
  },
];

/** Files that may import a whole-store function but are not production code. */
function isNonProductionFile(rel) {
  return rel.endsWith(".test.ts") || rel.includes("test-helpers") || rel.includes("e2e-harness");
}

/**
 * Every production module importing a whole-store function that is not allowed to.
 *
 * Import-based rather than name-based on purpose: `src/sessions/session-files.ts`
 * defines its OWN zero-argument `loadSessionStore`, and a name scan would flag
 * every caller of that unrelated function.
 */
export function scanWholeStoreImporters(options = {}) {
  const root = options.repoRoot ?? repoRoot;
  const allowed = new Set((options.allowlist ?? WHOLE_STORE_IMPORT_ALLOWLIST).map((entry) => entry.file));
  const violations = [];
  const roots = ["src", "extensions"].map((dir) => path.resolve(root, dir)).filter((dir) => fs.existsSync(dir));
  const stack = [...roots];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const dirent of fs.readdirSync(current, { withFileTypes: true })) {
      const absolute = path.join(current, dirent.name);
      if (dirent.isDirectory()) {
        if (dirent.name !== "node_modules" && dirent.name !== "dist") {
          stack.push(absolute);
        }
        continue;
      }
      if (!dirent.name.endsWith(".ts") || dirent.name.endsWith(".d.ts")) {
        continue;
      }
      const rel = path.relative(root, absolute).split(path.sep).join("/");
      if (allowed.has(rel) || isNonProductionFile(rel)) {
        continue;
      }
      const content = fs.readFileSync(absolute, "utf-8");
      const source = ts.createSourceFile(rel, content, ts.ScriptTarget.Latest, true);
      for (const statement of source.statements) {
        if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) {
          continue;
        }
        const specifier = statement.moduleSpecifier.text;
        if (!WHOLE_STORE_SOURCES.some((candidate) => specifier.endsWith(candidate))) {
          continue;
        }
        const bindings = statement.importClause?.namedBindings;
        if (!bindings || !ts.isNamedImports(bindings)) {
          continue;
        }
        for (const element of bindings.elements) {
          const imported = (element.propertyName ?? element.name).text;
          if (WHOLE_STORE_FUNCTIONS.includes(imported)) {
            violations.push({
              file: rel,
              line: source.getLineAndCharacterOfPosition(element.getStart(source)).line + 1,
              imported,
              specifier,
            });
          }
        }
      }
    }
  }
  violations.sort((left, right) => left.file.localeCompare(right.file) || left.line - right.line);
  return { violations };
}

export function scanTurnPath(options = {}) {
  const root = options.repoRoot ?? repoRoot;
  const owners = new Set((options.owners ?? STORE_OWNERS).map((owner) => owner.file));
  const { reachedFrom, missingEntries } = buildTurnPathGraph(options);
  const unmarked = [];
  const allowed = [];
  const known = [];
  for (const file of [...reachedFrom.keys()].toSorted((left, right) => left.localeCompare(right))) {
    const rel = path.relative(root, file).split(path.sep).join("/");
    if (owners.has(rel)) {
      continue;
    }
    for (const violation of findViolations(fs.readFileSync(file, "utf-8"), rel)) {
      const site = { ...violation, file: rel };
      if (violation.marker === "known") {
        known.push(site);
      } else if (violation.marker === "allowed") {
        allowed.push(site);
      } else {
        site.chain = importChainFor(reachedFrom, file, root);
        unmarked.push(site);
      }
    }
  }
  return {
    modules: reachedFrom.size,
    missingEntries,
    unmarked,
    allowed,
    known,
  };
}

function main() {
  const started = Date.now();
  const result = scanTurnPath();
  const requestPath = scanNoWholeStoreFiles();
  const importers = scanWholeStoreImporters();

  if (importers.violations.length > 0) {
    console.error("A module outside the session store imports a whole-store function (GitHub #735).");
    console.error("These read and JSON.parse every row of a namespace. On tenant-1a2b3c4e that was");
    console.error("140 to 370 ms a call at 7,962 sessions, nine times a boot, and nothing in the");
    console.error("log could say which caller it was -- which is why there are no callers now.");
    console.error("");
    for (const site of importers.violations) {
      console.error(`  ${site.file}:${site.line}  imports ${site.imported} from ${site.specifier}`);
    }
    console.error("");
    console.error("The replacements, all in `config/sessions/store.ts`:");
    console.error("  one row        -> getSessionEntry / resolveSessionEntryByKey");
    console.error("  a few rows     -> getManySessionEntries / getSessionEntriesIgnoringCase");
    console.error("  a lookup       -> findSessionEntriesBySessionId / ByLabel / BySessionFile / ByParents");
    console.error("  a page         -> listSessionEntriesPage / listCombinedSessionEntriesPage");
    console.error("  a key pattern  -> listSessionKeysMatching");
    console.error("  writing one    -> updateSessionStoreEntry / mutateSessionStoreEntry / upsertSessionStoreEntry");
    console.error("  writing a few  -> updateSessionStoreKeys (bounded, diffed, never a whole-map save)");
    console.error("");
    console.error("If the read is genuinely whole-store, add the file to WHOLE_STORE_IMPORT_ALLOWLIST");
    console.error("in scripts/check-turn-path-whole-reads.mjs WITH ITS REASON, in the same commit.");
    process.exitCode = 1;
    return;
  }

  if (requestPath.missing.length > 0) {
    console.error("check-turn-path-whole-reads: request-path modules that no longer exist:");
    for (const file of requestPath.missing) {
      console.error(`  ${file}`);
    }
    console.error("Fix NO_WHOLE_STORE_FILES in scripts/check-turn-path-whole-reads.mjs.");
    process.exitCode = 1;
    return;
  }

  if (requestPath.violations.length > 0) {
    console.error("A gateway session RPC reads the whole session store again (GitHub #727).");
    console.error("These three answered a page or one row by JSON-parsing every row of");
    console.error("sessions.db -- about 600 ms at 7,000 sessions, on the shared event loop.");
    console.error("");
    for (const site of requestPath.violations) {
      console.error(`  ${site.file}:${site.line}  (${site.rule})`);
      console.error(`    ${site.detail}`);
      console.error(`    this file must stay point-query only: ${site.why}`);
    }
    console.error("");
    console.error("The replacements: `findSessionEntriesBySessionId` / `findSessionEntriesByLabel` /");
    console.error("`findSessionEntriesByCanonicalKey` for a lookup, `listCombinedSessionEntriesPage`");
    console.error("for a page, and `findSessionEntriesByParents` for a page's relationships.");
    console.error("Unlike the turn-path rule there is no annotation that makes this pass: if one");
    console.error("of these genuinely needs the whole map, take it off NO_WHOLE_STORE_FILES and");
    console.error("say why in the commit body.");
    process.exitCode = 1;
    return;
  }

  if (result.missingEntries.length > 0) {
    console.error("check-turn-path-whole-reads: entry modules that no longer exist:");
    for (const missing of result.missingEntries) {
      console.error(`  ${missing}`);
    }
    console.error("");
    console.error("A renamed entry silently shrinks the turn path, so this refuses rather than");
    console.error("passing over less than it was written to cover. Fix TURN_PATH_ENTRIES in");
    console.error("scripts/check-turn-path-whole-reads.mjs.");
    process.exitCode = 1;
    return;
  }

  const summary =
    `${result.modules} modules on the turn path; ` +
    `${result.allowed.length} allowed, ${result.known.length} known-open ` +
    `(budget ${KNOWN_OPEN_BUDGET}), ${result.unmarked.length} unmarked ` +
    `[${Date.now() - started}ms]`;

  if (result.known.length > 0) {
    console.log("Known per-turn whole reads, standing and unfixed:");
    for (const site of result.known) {
      console.log(`  ${site.file}:${site.line}  (${site.rule})`);
    }
    console.log("");
  }

  if (result.unmarked.length > 0) {
    console.error("A module on the per-turn path reads a whole transcript or a whole session");
    console.error("store. That shape shipped four times between 0.3.193 and 0.3.204 and was");
    console.error("found by load at a tenant every time, never by a test: 12,848 ms of blocked");
    console.error("event loop on one turn at 0.3.197.");
    console.error("");
    for (const site of result.unmarked) {
      console.error(`  ${site.file}:${site.line}  (${site.rule})`);
      console.error(`    ${site.detail}`);
      console.error(`    on the turn path via: ${site.chain.join(" -> ")}`);
    }
    console.error("");
    console.error("The replacements: `resolveSessionEntryByKey` / `updateSessionStoreEntry` for a");
    console.error("store lookup, `openSessionManagerOffLoop` for a transcript open,");
    console.error("`readTranscriptLinesOffLoop` for a transcript scan, and a bounded tail window");
    console.error("for anything that only needs the end of the file.");
    console.error("");
    console.error("If the read is genuinely fine, say so at the site:");
    console.error("");
    console.error("  // turn-path: whole-read allowed because <reason>");
    console.error("");
    console.error("If it is real and not being fixed in this change, say that instead, and raise");
    console.error("KNOWN_OPEN_BUDGET in scripts/check-turn-path-whole-reads.mjs in the same commit:");
    console.error("");
    console.error("  // turn-path: whole-read KNOWN <name> -- <what it costs and when it runs>");
    console.error("");
    console.error(`check-turn-path-whole-reads: ${summary}`);
    process.exitCode = 1;
    return;
  }

  if (result.known.length > KNOWN_OPEN_BUDGET) {
    console.error(
      `check-turn-path-whole-reads: ${result.known.length} known-open whole reads against a budget of ${KNOWN_OPEN_BUDGET}.`,
    );
    console.error("Adding one is a decision; make it explicitly by raising the budget in the");
    console.error("same commit, with the reason in the commit body.");
    process.exitCode = 1;
    return;
  }

  if (result.known.length < KNOWN_OPEN_BUDGET) {
    console.log(
      `check-turn-path-whole-reads: ${result.known.length} known-open whole reads, under the budget of ${KNOWN_OPEN_BUDGET}. Lower the budget.`,
    );
  }

  console.log(
    `check-turn-path-whole-reads: OK -- ${summary}; ` +
      `${NO_WHOLE_STORE_FILES.length} request-path modules point-query only`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  main();
}
