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
 */
const LOCAL_BUILDER =
  /function\s+(\w+)\s*\([^)]*\b(?:code|error)\b[^)]*\)[^{]*\{\s*return\s*\{[^}]*(?:status:\s*"error"|ok:\s*false)/gs;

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
      for (const match of source.matchAll(new RegExp(String.raw`\b${escaped}\(\s*"([^"]+)"`, "g"))) {
        if (match[1] && CODE.test(match[1])) {
          codes.add(match[1]);
        }
      }
      for (const match of source.matchAll(
        new RegExp(String.raw`\b${escaped}\(\s*([A-Za-z_$][\w$]*(?:\.[\w$]+)+)\s*,`, "g"),
      )) {
        if (match[1]) {
          indirect.add(match[1]);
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
