// Build-acceptance gate teeth for the human/contact boundary + entry point.
//
// The acceptance smoke stubs the recipient boundary: the compiled artifact
// short-circuits recipient validation and swaps to a fake session target
// under FLOWDOWN_ACCEPTANCE_SMOKE, so a flow that addresses a contact-list the
// WRONG way still passes the smoke and only fails on the first real run.
// Three of four catalogue list-addressing flows shipped unrunnable recipient
// shapes this way (2026-05-24). These validators give the gate teeth at build
// time, without touching the generated artifact (which is "test output"):
//
//   - validateRecipientShapes      — the artifact must use the canonical
//     enumerate-then-target primitive and must NOT use the known-broken
//     recipient shapes ({kind:"contact-list"}, {kind:"operator", listId},
//     primary({kind:<a listId>})).
//   - validateRecipientResolution  — the contact lists the flow names must
//     actually exist in the directory (resolved for real, read-only).
//   - validateEntryPointSchema     — a declared `## Entry Point` must yield an
//     entryPoint.inputSchema, else the build is accepted-but-not_direct_callable.
//
// Kept in its own module (depends only on fs/path + the contacts directory) so
// it is unit-testable without pulling in the runtime's Player One plugin-sdk
// imports. See private-repo/1p/plans/flowdown-v6/details/catalogue-testing.md "Headline finding" +
// engram/inbox/2026-05-24-contact-list-recipient-nondeterminism-paging.md.

import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { countContacts, getContactList, listContacts } from "./contacts.js";

function resolveArtifactPath(params: { flowPath: string; artifactCwd?: string }): string | null {
  if (!params.flowPath) {
    return null;
  }
  const flowDir = dirname(params.flowPath);
  const candidate = join(flowDir, "artifact.mjs");
  if (existsSync(candidate)) {
    return candidate;
  }
  if (params.artifactCwd && isAbsolute(params.artifactCwd)) {
    const alt = join(params.artifactCwd, "artifact.mjs");
    if (existsSync(alt)) {
      return alt;
    }
  }
  return candidate;
}

export function validateRecipientShapes(params: { flowPath: string; artifactCwd?: string }): void {
  const artifactPath = resolveArtifactPath(params);
  if (!artifactPath || !existsSync(artifactPath)) {
    return;
  } // other gates handle a missing artifact
  const source = readFileSync(artifactPath, "utf8");
  const flowSrc = existsSync(params.flowPath) ? readFileSync(params.flowPath, "utf8") : "";

  // Negative checks — the resolver only understands operator|contact|channel|
  // session targets, so these shapes are unrunnable regardless of the flow.
  if (/kind:\s*["']contact-list["']/.test(source)) {
    throw new Error(
      'Flowdown build acceptance failed: artifact.mjs uses target:{kind:"contact-list"}, ' +
        "but the runtime resolver has no contact-list target (it returns invalid_target). " +
        "Enumerate the list with rt.contacts.find({listId, all:true}) and send each member as " +
        'target:{kind:"contact", id} (Fanout per member for ask-and-collect). See the ' +
        "flowdown-compiler-contacts contract.",
    );
  }
  // listId on an operator target — the resolver ignores target.listId (it reads
  // the ask's listId option), so the listId is a dead field; the operator still
  // resolves (to the run's operator / the main operator). That is HARMLESS for a
  // genuine operator target — so this is a WARNING, not a build failure. It is
  // only a real bug if the author MEANT to broadcast to a list via an operator
  // target (wrong recipient) — but we can't tell intent from the shape, and
  // hard-failing here false-blocks every legitimate operator target that carries
  // an incidental listId (observed: it blocked a slot-count revise of
  // group-meeting-scheduler, whose operator target is correct). Warn and proceed;
  // the compiler contract steers new flows to find()+fanout for real list sends.
  if (
    /\{[^{}]*kind:\s*["']operator["'][^{}]*listId\s*:/.test(source) ||
    /\{[^{}]*listId\s*:[^{}]*kind:\s*["']operator["']/.test(source)
  ) {
    console.warn(
      `[flow.build] recipient-shape: ${artifactPath} uses target:{kind:"operator", listId:...}. ` +
        "The resolver ignores listId on an operator target (the operator still resolves). If you meant to " +
        "address a whole LIST, enumerate it with rt.contacts.find({listId, all:true}) and target each member " +
        'as {kind:"contact", id}. Not failing the build — operator targets resolve fine.',
    );
  }
  // list id passed as a contact kind: rt.contacts.primary({ kind: <…ListId> }).
  if (/contacts\.primary\s*\(\s*\{[^{}]*kind:\s*[^,}]*([Ll]ist[Ii]d|contactList)/.test(source)) {
    throw new Error(
      "Flowdown build acceptance failed: artifact.mjs calls rt.contacts.primary({kind: <a listId>}). " +
        "A contact list id is not a contact kind. Pass the list via listId " +
        '(rt.contacts.primary({listId, kind:"operator"}) for a representative, or ' +
        "rt.contacts.find({listId, all:true}) to enumerate the whole list).",
    );
  }

  // Positive check — if the FLOW.md addresses a contact-list, the artifact
  // must enumerate it via rt.contacts.find({listId}). A flow that references
  // a list but never enumerates it is addressing the list wrongly.
  const referencesList = /contact-list:/.test(flowSrc);
  if (referencesList) {
    const enumeratesList = /contacts\.find\s*\(\s*\{[^{}]*listId/.test(source);
    if (!enumeratesList) {
      throw new Error(
        "Flowdown build acceptance failed: the FLOW.md addresses a contact-list, but artifact.mjs never " +
          "enumerates one with rt.contacts.find({listId, ...}). Address a whole list by enumerating its " +
          'members (find({listId, all:true})) then targeting each as {kind:"contact", id}. See the ' +
          "flowdown-compiler-contacts contract.",
      );
    }
  }
}

/** Collect the literal contact-list ids the compiled flow names, from the
 *  artifact + business-logic config (e.g. `teamListId: "list_main"`,
 *  `find({ listId: "finance" })`, `contactListId: "list_x"`). Runtime-provided
 *  list ids (entry-point args) carry no literal and are skipped. */
type RecipientGatePaths = {
  flowPath: string;
  artifactCwd?: string;
  /** Alternate bindings file used while a config patch is still staged. */
  bindingsPath?: string;
};

export function collectDeclaredListIds(params: RecipientGatePaths): string[] {
  const ids = new Set<string>();
  const flowDir = dirname(params.flowPath);
  // bindings.json carries the tunable config (e.g. "financeListId":"finance")
  // a cheap config-patch edits, so scan it too — otherwise a list remap done in
  // config would skip recipient-resolution.
  const files = ["artifact.mjs", "business-logic.mjs", "bindings.json"];
  for (const name of files) {
    let p = name === "bindings.json" && params.bindingsPath ? params.bindingsPath : join(flowDir, name);
    if (!existsSync(p) && params.artifactCwd && isAbsolute(params.artifactCwd)) {
      const alt = join(params.artifactCwd, name);
      if (existsSync(alt)) {
        p = alt;
      }
    }
    if (!existsSync(p)) {
      continue;
    }
    const src = readFileSync(p, "utf8");
    // `...listId: "X"`, `contactListId: "X"`, `find({ listId: "X" })`, and the
    // JSON form `"financeListId": "X"` (note the optional closing quote on the
    // key before the colon, so bindings.json keys match too).
    const re = /(?:[Ll]ist[Ii]d|contactList(?:Id)?)["']?\s*:\s*["']([^"']+)["']/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(src)) !== null) {
      const v = m[1].trim();
      // Only literal list ids — skip template/interpolated values.
      if (v && !v.includes("${") && !v.includes(" ")) {
        ids.add(v);
      }
    }
  }
  return [...ids];
}

export function validateRecipientResolution(params: RecipientGatePaths): void {
  const listIds = collectDeclaredListIds(params);
  if (listIds.length === 0) {
    return;
  } // no statically-named lists -> nothing to resolve
  // Only HARD-fail on a missing list when the FLOW.md actually addresses a
  // `contact-list:` — that's the strong signal the named ids are contact
  // lists. Without it, a `*ListId` config key could belong to something other
  // than the contacts directory, so a missing id is a warning, not a failure
  // (avoid false-positive build rejections on unrelated flows).
  const flowSrc = existsSync(params.flowPath) ? readFileSync(params.flowPath, "utf8") : "";
  const addressesContactList = /contact-list:/.test(flowSrc);
  const missing: string[] = [];
  const empty: string[] = [];
  for (const id of listIds) {
    const list = getContactList(id);
    if (!list) {
      missing.push(id);
      continue;
    }
    if (countContacts({ listId: id }) === 0) {
      empty.push(id);
    }
  }
  if (missing.length > 0 && addressesContactList) {
    throw new Error(
      `Flowdown build acceptance failed: the flow names contact list(s) that do not exist in the ` +
        `directory: ${missing.join(", ")}. A real run would fail to resolve recipients. Create the list ` +
        `(contact_lists_manage) and add members, or resolve the dependency in REVIEW.md to an existing list. ` +
        (empty.length ? `(Also empty: ${empty.join(", ")}.)` : ""),
    );
  }
  if (missing.length > 0 && !addressesContactList) {
    console.warn(
      `[flow.build] recipient-resolution: named id(s) not found as contact lists: ${missing.join(", ")} ` +
        `(flow=${params.flowPath}). Not failing — the FLOW.md does not reference a contact-list, so these may ` +
        `not be contacts directory ids.`,
    );
  }
  // Empty (exists but no members) is a warning, not a hard fail — the operator
  // may populate it before the flow first fires. Surface it in the log.
  if (empty.length > 0) {
    console.warn(
      `[flow.build] recipient-resolution: contact list(s) exist but are empty: ${empty.join(", ")} ` +
        `(flow=${params.flowPath}). The flow will have no recipients until they are populated.`,
    );
  }
}

/**
 * Entry-point gate. If the FLOW.md declares an `## Entry Point` section, the
 * manifest MUST carry entryPoint.inputSchema — otherwise the build is accepted
 * but `not_direct_callable`, so nothing can start it (caught 2026-05-24: a
 * new-starter recompile silently dropped the schema). Make the gate fail so
 * the compiler emits it / retries, rather than shipping a dead direct-call flow.
 */
/**
 * Read `entryPoint.inputSchema` from a flow dir's `manifest.json`, if present.
 * flow_build takes entryPoint from its params, not the on-disk manifest — so a
 * REVISE that edits business-logic and re-builds WITHOUT re-passing entryPoint
 * would lose the schema and fail the entry-point gate (a costly retry). Reading
 * the existing manifest lets "don't touch the manifest" deterministically keep
 * the flow direct-callable, so a logic-only edit re-accepts in one pass.
 */
export function readEntryPointFromManifest(flowDir: string): Record<string, unknown> | null {
  if (!flowDir) {
    return null;
  }
  const manifestPath = join(flowDir, "manifest.json");
  if (!existsSync(manifestPath)) {
    return null;
  }
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { entryPoint?: unknown };
    const ep = manifest.entryPoint;
    if (ep && typeof ep === "object" && !Array.isArray(ep)) {
      const schema = (ep as { inputSchema?: unknown }).inputSchema;
      if (schema && typeof schema === "object" && !Array.isArray(schema)) {
        return schema as Record<string, unknown>;
      }
    }
  } catch {
    // unparsable manifest -> no fallback
  }
  return null;
}

export function validateEntryPointSchema(params: {
  flowPath: string;
  entryPointInputSchema: Record<string, unknown> | null;
}): void {
  const flowSrc = existsSync(params.flowPath) ? readFileSync(params.flowPath, "utf8") : "";
  const declaresEntryPoint = /^\s*##\s+Entry\s+Point\s*$/im.test(flowSrc);
  if (declaresEntryPoint && !params.entryPointInputSchema) {
    throw new Error(
      "Flowdown build acceptance failed: the FLOW.md declares an `## Entry Point` section but the manifest " +
        "carries no entryPoint.inputSchema, so the build would be not_direct_callable (nothing could start it). " +
        "Emit the entry-point input schema in the manifest under entryPoint.inputSchema (a contactId-array arg " +
        'types as string with description "contact id"). See flowdown-compiler-contacts § Entry Point.',
    );
  }
}

// ---------------------------------------------------------------------------
// Grounded acceptance (Piece 4) — make "accepted" mean "right", not just
// "runs". The build gate blocks only shapes that CRASH; these checks surface the
// SEMANTIC gaps the acceptance smoke stubs over — recipients that resolve to
// no-one, and grounding sources that aren't there. The functions stay PURE
// (they return human-readable issues and never throw), so they're reusable by
// the blast-radius report and unit tests; the build wiring (runFlowBuild)
// decides severity. As of 2026-05-25 the wiring promotes any returned issue to
// a hard build failure: the catalogue is clean (28/28) and this is a new system
// with no fleet to migrate, so an accepted build must actually work. See
// private-repo/1p/plans/flow-review/PLAN.md → Piece 4.
// ---------------------------------------------------------------------------

/** Recipients-reachable: every contact-list the flow addresses must resolve to
 *  at least one real contact WITH a usable channel. Warns (does not throw) on a
 *  missing list, an empty list, or a list whose members have no channel — all of
 *  which mean "the flow would contact no-one" at run time. Scoped to flows that
 *  actually address a `contact-list:` (same gate as validateRecipientResolution). */
export function collectRecipientWarnings(params: RecipientGatePaths): string[] {
  const warnings: string[] = [];
  const flowSrc = existsSync(params.flowPath) ? readFileSync(params.flowPath, "utf8") : "";
  if (!/contact-list:/.test(flowSrc)) {
    return warnings;
  }
  for (const id of collectDeclaredListIds(params)) {
    if (!getContactList(id)) {
      warnings.push(`recipient list "${id}" does not exist in the directory`);
      continue;
    }
    const members = listContacts({ listId: id });
    if (members.length === 0) {
      warnings.push(`recipient list "${id}" is EMPTY — the flow would contact no-one`);
      continue;
    }
    const reachable = members.filter((m) => Array.isArray(m.channels) && m.channels.length > 0);
    if (reachable.length === 0) {
      warnings.push(
        `recipient list "${id}" has ${members.length} member(s) but NONE has a reachable channel (email/telegram/...)`,
      );
    }
  }
  return warnings;
}

/** A bindings VALUE names a real data/KB file the flow reads — vs an HTTP route
 *  (`webhookPath:"/webhooks/x"`), a payload field selector (`eventTypePath:
 *  "eventType"`), a template, or a URL. The signal that says "file" is a data
 *  extension on the value, NOT the key name: real grounding sources observed in
 *  the catalogue (`accountsDataPath:"…/overdue.json"`, `knowledgeBaseSource:"…
 *  /knowledge-base.md"`, `zendeskCredentialsPath:"config/credentials/zendesk.json"`)
 *  all end in one; the false positives (`webhookPath`, `eventTypePath`) never do.
 *  Keying off the value's extension catches the former and drops the latter. */
const DATA_FILE_EXT = /\.(json|jsonl|ndjson|md|markdown|csv|tsv|txt|ya?ml)$/i;
function namesGroundingFile(value: string): boolean {
  if (value.includes("${") || /^https?:\/\//i.test(value)) {
    return false;
  } // templates / URLs
  return DATA_FILE_EXT.test(value.trim());
}

/** Grounding-sources-exist: a flow that reads a data/KB FILE declared in
 *  bindings.json must have that file present, or its grounded decisions run on
 *  nothing. Warns (does not throw) on a declared source that isn't found.
 *  Best-effort path resolution: flow dir, the workspace root (flowDir/../..), or
 *  absolute. Scoped by the value's data-file extension (see namesGroundingFile)
 *  so webhook routes / payload-field selectors don't false-positive. */
export function collectGroundingWarnings(params: RecipientGatePaths): string[] {
  const warnings: string[] = [];
  const flowDir = params.artifactCwd && isAbsolute(params.artifactCwd) ? params.artifactCwd : dirname(params.flowPath);
  const bindingsPath = params.bindingsPath ?? join(flowDir, "bindings.json");
  if (!existsSync(bindingsPath)) {
    return warnings;
  }
  let bindings: Record<string, unknown>;
  try {
    bindings = JSON.parse(readFileSync(bindingsPath, "utf8")) as Record<string, unknown>;
  } catch {
    return warnings;
  }
  // workspace root: a flow dir is conventionally <wsRoot>/flows/<flow>.
  const wsRoot = dirname(dirname(flowDir));
  for (const [key, value] of Object.entries(bindings)) {
    if (typeof value !== "string" || !value.trim()) {
      continue;
    }
    if (!namesGroundingFile(value)) {
      continue;
    }
    const candidates = [join(wsRoot, value), join(flowDir, value), value];
    if (!candidates.some((p) => existsSync(p))) {
      warnings.push(
        `grounding source "${key}" = "${value}" not found — the flow reads it at run time, so its decisions would run on nothing`,
      );
    }
  }
  return warnings;
}

/** Combined grounded-acceptance warnings (recipients-reachable + grounding-
 *  sources-exist). Surfaced at build time (warn-logged, non-blocking) and by the
 *  catalogue blast-radius report. */
export function collectGroundedAcceptanceWarnings(params: RecipientGatePaths): string[] {
  return [...collectRecipientWarnings(params), ...collectGroundingWarnings(params)];
}
