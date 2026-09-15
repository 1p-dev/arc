/**
 * Who produces a coded platform refusal, found by reading the tree.
 *
 * Five commits fixed "a refusal the platform issued on purpose must not be
 * recorded as a turn failure" -- `d1bd0f67a`, `39367d8d3` / `db1f144b6`,
 * `c1f3f4de6`, `24ca5c197` -- and each one fixed the producers it knew about
 * and derived its guard from the producers it knew about. So the next unknown
 * producer walked straight through: the mai probe of 0.3.213 found
 * `protected_path`, from `workspaces/tools/shared.ts`, in neither vocabulary,
 * with the existing guard reading only `policy/tools-load.ts` and
 * `oc-vault-tool.results.ts`.
 *
 * The way out is not a sixth list. It is to stop asking a person which files
 * are producers: this module walks `runtime/src` and finds them, by the two
 * things a coded refusal cannot avoid being -- an AGENT TOOL (it has
 * `parameters:` and an `execute`, so its result reaches the tool-execution
 * boundary) that writes a MACHINE-READABLE CODE into an error envelope (a
 * snake_case identifier in the `error` / `code` / `reason` slot of a
 * `{status:"error"}` or `{ok:false}` object, whether written by hand or passed
 * to a result builder).
 *
 * It is source analysis, deliberately, and it lives beside the vocabulary
 * rather than inside a test file because two guards read it: the one that says
 * every code a guarded producer emits is classified, and the one that says
 * every envelope SHAPE a producer writes is one the detector can read. The
 * second is the half that would have caught the Vault's `ok:false` before a
 * probe did.
 *
 * Not shipped in any runtime path -- nothing imports it but tests.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

/**
 * A machine-readable code, as opposed to a sentence. Every coded refusal in
 * this tree is a snake_case identifier; every message beside one is prose. That
 * distinction is what lets the scan be exhaustive without also sweeping up the
 * hundreds of `{ok:false, error:"<sentence>"}` Result values the runtime uses
 * internally, which never reach a tool boundary at all.
 */
// Single-word codes count too. Requiring an underscore was a silent blind
// spot: `unauthorized` (flowResponseTool), `noop` and `blocked` walked past
// the census and were therefore faults by default. Widening it across the
// whole tree surfaces exactly those three, so the cost is nil.
const CODE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;

/** Test files, harnesses and the fake provider are not producers. */
const NOT_SOURCE =
  /\.test\.ts$|\.test-helpers\.ts$|\.test-support\.ts$|\.harness\.ts$|[/\\]test-utils[/\\]|[/\\]dev-fake[/\\]/;

/**
 * An agent tool: it declares `parameters` and an `execute`, which is exactly
 * the pair `toToolDefinitions` needs. A module without both cannot put a result
 * in front of the boundary, so its coded errors are internal Result values.
 */
function isAgentToolModule(source: string): boolean {
  return /\bparameters:\s/.test(source) && /\bexecute\s*[:(]/.test(source);
}

/**
 * The two envelope shapes a tool result says "this failed" in, with the code in
 * any of the three slots a producer has ever used. `reason` is the Vault's --
 * the specific verdict beside a generic `error` -- and it is here because
 * reading only `error` is how `kind_use_only` stayed a fault through two fixes.
 */
const HAND_BUILT = /(?:status:\s*"error"|ok:\s*false)\s*,\s*(?:\.\.\.[^,]+,\s*)?(?:error|code|reason):\s*"([^"]+)"/g;

/** The shared coded-error builders, by the name they are exported under. */
const SHARED_BUILDERS = ["toolErrorResult", "toolRefusalResult", "toolsLoadErrorResult"];

/**
 * A builder the module defines for itself: `function err(code, message) {
 * return { status: "error", error: code, message }; }`. Around thirty modules
 * carry a copy of that shape, so a scan that only knew the shared builders
 * would miss most of the tree -- `save-memory.ts` and `site-admin.ts` among
 * them.
 *
 * `[^{}]*?` and not `\s*` before the `return`: the builder's body may open with
 * anything that is not another block, and in practice that means COMMENTS. The
 * scan went blind on exactly one module that way, and it is the one whose
 * refusals a JAILED agent meets -- `knowledge/sandbox-memory-search.ts`, whose
 * `err` carries an eight-line comment explaining why the envelope must be
 * readable, put there by the 2026-09-10 census pass. Eight codes it writes were
 * invisible to the census that had just been widened to find them, including
 * `not_granted`, the denial a jailed agent is answered with. Requiring the
 * `return` to be the first thing in the body was a needlessly tight reading of
 * "a builder", not a deliberate one.
 */
const LOCAL_BUILDER =
  /function\s+(\w+)\s*\([^)]*\b(?:code|error)\b[^)]*\)[^{]*\{[^{}]*?return\s*\{[^}]*(?:status:\s*"error"|ok:\s*false)/gs;

export interface RefusalProducer {
  /** Path relative to `runtime/src`, with forward slashes. */
  readonly file: string;
  /** The builder names this module passes codes to, shared and local. */
  readonly builders: readonly string[];
  /** Every machine-readable code the module writes, sorted. */
  readonly codes: readonly string[];
  /**
   * Call sites that pass a code this scan cannot read -- `err(structural.code,
   * ...)`. Each one is a producer of codes that live in another module, so the
   * guard requires every one of them to be resolved by name rather than
   * silently skipped. That is precisely how `protected_path` hid.
   */
  readonly indirect: readonly string[];
}

/**
 * The first argument of a call, read by balancing rather than by regex.
 *
 * The code slot is not always a literal sitting against the open paren. It is
 * regularly a TERNARY -- `err(disc?.authRequired ? "auth_required" :
 * "no_models", ...)` -- and a regex that stops at the first comma or the first
 * quote reads one branch, or none, and calls the rest invisible. Balancing
 * quotes, parens, brackets and braces to the argument's own comma is the only
 * reading that does not depend on how the expression happens to be spelled.
 */
function firstArgument(source: string, openParen: number): string {
  let depth = 0;
  let quote = "";
  for (let i = openParen + 1; i < source.length && i < openParen + 2000; i += 1) {
    const ch = source[i] ?? "";
    if (quote) {
      if (ch === "\\") {
        i += 1;
      } else if (ch === quote) {
        quote = "";
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") {
      depth += 1;
      continue;
    }
    if (ch === ")" || ch === "]" || ch === "}") {
      if (depth === 0) {
        return source.slice(openParen + 1, i);
      }
      depth -= 1;
      continue;
    }
    if (ch === "," && depth === 0) {
      return source.slice(openParen + 1, i);
    }
  }
  return "";
}

/**
 * The codes an argument expression can EVALUATE to, as opposed to the strings it
 * merely mentions.
 *
 * A ternary's condition is full of string literals that are not codes: the
 * verification reason in `current.reason === "permit_invalid" ? ... : ...`, the
 * stage name in `stage === "planner" ? ... : ...`. Both are internal vocabulary
 * the agent never sees, and sweeping them in would put them in front of the
 * ruling guard as codes to classify, which is a worse lie than missing them.
 *
 * A literal in RESULT position is one that opens the expression or follows a
 * `?` or a `:`. That is exactly the set a call can return, and it costs no
 * special case for the ordinary `err("not_found", ...)`, which opens it.
 */
function resultPositionCodes(expression: string): string[] {
  return [...expression.matchAll(/(?:^|[?:])\s*"([^"]+)"/g)]
    .map((match) => match[1] ?? "")
    .filter((code) => CODE.test(code));
}

/** The initialiser of a `const` declared in this module, for a forwarded code. */
function localConstInitialiser(source: string, identifier: string): string | undefined {
  const escaped = identifier.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
  const declaration = new RegExp(String.raw`\bconst\s+${escaped}\s*=`, "g");
  const match = declaration.exec(source);
  if (!match) {
    return undefined;
  }
  const from = match.index + match[0].length;
  const end = source.indexOf(";", from);
  return end === -1 ? undefined : source.slice(from, end);
}

function listSourceFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir).toSorted()) {
      const full = path.join(dir, entry);
      if (statSync(full).isDirectory()) {
        walk(full);
        continue;
      }
      if (full.endsWith(".ts") && !NOT_SOURCE.test(full.replaceAll("\\", "/"))) {
        out.push(full);
      }
    }
  };
  walk(root);
  return out;
}

/** Every alias this module knows a coded-error builder by. */
function builderNames(source: string): string[] {
  const names = new Set<string>();
  for (const shared of SHARED_BUILDERS) {
    if (!new RegExp(String.raw`\b${shared}\b`).test(source)) {
      continue;
    }
    names.add(shared);
    for (const match of source.matchAll(/(\w+)\s+as\s+(\w+)/g)) {
      if (match[1] === shared && match[2]) {
        names.add(match[2]);
      }
    }
  }
  // `const err = toolsLoadErrorResult;`
  for (const match of source.matchAll(/const\s+(\w+)\s*=\s*(\w+);/g)) {
    if (match[2] && names.has(match[2]) && match[1]) {
      names.add(match[1]);
    }
  }
  for (const match of source.matchAll(LOCAL_BUILDER)) {
    if (match[1]) {
      names.add(match[1]);
    }
  }
  return [...names].toSorted();
}

/** Walk `runtime/src` and return every agent-tool module that writes a code. */
export function findRefusalProducers(srcRoot: string): RefusalProducer[] {
  const producers: RefusalProducer[] = [];
  for (const file of listSourceFiles(srcRoot)) {
    const source = readFileSync(file, "utf8");
    if (!isAgentToolModule(source)) {
      continue;
    }
    const codes = new Set<string>();
    for (const match of source.matchAll(HAND_BUILT)) {
      if (match[1] && CODE.test(match[1])) {
        codes.add(match[1]);
      }
    }
    const builders = builderNames(source);
    const indirect = new Set<string>();
    for (const builder of builders) {
      const escaped = builder.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
      for (const call of source.matchAll(new RegExp(String.raw`\b${escaped}\(`, "g"))) {
        const argument = firstArgument(source, call.index + call[0].length - 1).trim();
        const direct = resultPositionCodes(argument);
        if (direct.length > 0) {
          for (const code of direct) {
            codes.add(code);
          }
          continue;
        }
        // A code the call FORWARDS. `const code = a ? "x" : "y"; return
        // err(code, msg)` is how three of the tools spell a two-way verdict,
        // and reading only the call site made every one of those codes
        // invisible -- `knowledge/memory-system-manage.ts` hid four that way,
        // three of them never ruled at all.
        if (/^[A-Za-z_$][\w$]*$/.test(argument)) {
          const forwarded = resultPositionCodes(localConstInitialiser(source, argument) ?? "");
          for (const code of forwarded) {
            codes.add(code);
          }
          if (forwarded.length > 0) {
            continue;
          }
        }
        if (/^[A-Za-z_$][\w$]*(?:\.[\w$]+)+$/.test(argument)) {
          indirect.add(argument);
        }
      }
    }
    if (codes.size > 0 || indirect.size > 0) {
      producers.push({
        file: path.relative(srcRoot, file).replaceAll("\\", "/"),
        builders,
        codes: [...codes].toSorted(),
        indirect: [...indirect].toSorted(),
      });
    }
  }
  return producers;
}

/** Every code any discovered producer writes. */
export function codesFrom(producers: readonly RefusalProducer[]): string[] {
  return [...new Set(producers.flatMap((producer) => producer.codes))].toSorted();
}
