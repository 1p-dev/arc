/**
 * The guard: every coded refusal the platform can emit is recognised, and the
 * producers are found by reading the tree rather than by being listed here.
 *
 * This defect has now been fixed five times -- `d1bd0f67a`, then `39367d8d3` /
 * `db1f144b6`, then `c1f3f4de6`, then `24ca5c197` -- and every one of them
 * fixed the producers it knew about and derived its guard from the producers it
 * knew about. So the next unknown producer walked through untouched. The mai
 * probe of 0.3.213 (`.local/next-stage/mai-probe-int10.md`, abnormality 1)
 * found the sixth: `protected_path`, from `workspaces/tools/shared.ts`, in
 * neither vocabulary, behind the full save_memory banner -- while this file's
 * guard read `policy/tools-load.ts` and `oc-vault-tool.results.ts` and nothing
 * else. A refusal recorded as a failure tells the model it has an unresolved
 * fault after the platform has correctly said no, which invites it to retry or
 * work around its own guardrails.
 *
 * Four guards. None of them holds a list of producers:
 *
 *   A. every member of `PLATFORM_REFUSAL_CODES` survives the whole real path,
 *      in every envelope SHAPE a producer in this tree actually writes, built
 *      by the shipped builder that writes it, and read as a refusal at BOTH
 *      hook call shapes. Add a code to the set and it is covered at once.
 *   B. the producer census: `findRefusalProducers` walks `runtime/src` and
 *      returns every agent-tool module that writes a machine-readable code into
 *      an error envelope. The census must not shrink, and it must contain the
 *      producers each previous round was fixed for -- so a scan broken by a
 *      refactor fails loudly instead of passing on an empty set.
 *   C. every producer whose codes are not yet decided is NAMED here, and the
 *      set is exact. A new producer file is either fully classified or it fails
 *      this guard by name; a producer that gets classified must be struck off.
 *      That is the debt, visible and shrinking, rather than invisible and
 *      growing.
 *   D. a code handed to `toolRefusalResult` -- the return path's structural
 *      mark, the twin of `PlatformRefusalError` -- is in the vocabulary. A
 *      refusal added in a NEW file registers itself through the mark (nothing
 *      downstream needs the vocabulary at all) and this fails until the code is
 *      written down, so the two can never disagree.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { WORKSPACE_ACCESS_REFUSAL_CODES } from "../../workspaces/access.js";
import { detectToolFailure } from "../memory/turn-failures.js";
import { toToolDefinitions } from "../pi-tool-definition-adapter.js";
import { isToolResultError } from "../pi-tool-result-error.js";
import { errorResult } from "./oc-vault-tool.results.js";
import { toolsLoadErrorResult } from "./policy/tools-load.js";
import { toolErrorResult, toolRefusalResult } from "./registry/tool-result.js";
import { isPlatformFaultCode, isPlatformRefusalCode, PLATFORM_REFUSAL_CODES } from "./tool-refusal.js";
import { codesFrom, findRefusalProducers } from "./tool-refusal.producers.js";

const SRC_ROOT = fileURLToPath(new URL("../../", import.meta.url));

type AnyTool = Parameters<typeof toToolDefinitions>[0][number];
type ToolResult = Awaited<ReturnType<ReturnType<typeof toToolDefinitions>[number]["execute"]>>;

async function throughBoundary(name: string, result: unknown): Promise<ToolResult> {
  const [definition] = toToolDefinitions([
    {
      name,
      description: name,
      parameters: { type: "object", properties: {} },
      execute: async () => result,
    } as unknown as AnyTool,
  ]);
  if (!definition) {
    throw new Error("missing tool definition");
  }
  return await definition.execute("call-1", {}, undefined, undefined, {} as never);
}

/** `sessions/assistant-images-hooks.ts:271` -- the banner. */
function bannerInput(toolName: string, result: ToolResult) {
  return {
    toolName,
    isError: isToolResultError(result),
    result: (result as { content?: unknown }).content,
    details: (result as { details?: unknown }).details,
  };
}

/**
 * `sessions/llm-capture-hooks.ts:87` -- the failure store, and a different
 * shape: the whole result, no `isError`, and an `error` string the hook fills
 * from `extractToolErrorMessage`. See the note in
 * `pi-tool-definition-adapter.returned-refusal.test.ts`.
 */
function failureStoreInput(toolName: string, result: ToolResult) {
  const details = (result as { details?: { message?: unknown; error?: unknown } }).details;
  return {
    toolName,
    error: isToolResultError(result)
      ? typeof details?.message === "string"
        ? details.message
        : typeof details?.error === "string"
          ? details.error
          : "vault refused"
      : undefined,
    result,
    details,
  };
}

/**
 * Every envelope a coded refusal actually reaches a reader in, each built by the
 * shipped builder that writes it. The list is the census's, not an author's:
 * every one of these shapes is written by a module `findRefusalProducers`
 * returns, and each was added only after a live probe found the reader could not
 * see it.
 *
 *   `{status:"error", error:<code>, message}`   `tools_load`, `toolErrorResult`
 *   the same, marked                            `toolRefusalResult`
 *   `{ok:false, error:<code>}`                  the Vault, code in `error`
 *   `{ok:false, error:"access_denied",
 *     reason:<code>}`                           the Vault, code in `reason` --
 *                                               the live `kind_use_only` shape
 *   `{ok:false, error:<code>, message}` bare    `site_admin`, `task_claim` and
 *                                               `sandbox_memory_search` return
 *                                               the payload itself, with no
 *                                               `content[]` for the boundary to
 *                                               read; the adapter coerces it.
 *
 * The Vault builder's parameter is a union of the three codes it happens to
 * write today; the cast puts an arbitrary code in the same slot without
 * restating the shape, which is the part that kept drifting.
 */
type VaultCode = Parameters<typeof errorResult>[0];

function envelopesFor(code: string): Array<{ tool: string; result: unknown }> {
  return [
    { tool: "tools_load", result: toolsLoadErrorResult(code, `refused: ${code}.`) },
    { tool: "workspace_write_file", result: toolErrorResult(code, `refused: ${code}.`) },
    { tool: "workspace_write_file", result: toolRefusalResult(code, `refused: ${code}.`) },
    { tool: "oc_vault", result: errorResult(code as VaultCode) },
    { tool: "oc_vault", result: errorResult("access_denied", { reason: code }) },
    { tool: "site_admin", result: { ok: false, error: code, message: `refused: ${code}.` } },
  ];
}

describe("guard A: every platform refusal code survives the real path", () => {
  for (const code of PLATFORM_REFUSAL_CODES) {
    it(`${code} is stamped at the boundary and refused at both hooks`, async () => {
      for (const { tool, result } of envelopesFor(code)) {
        const built = await throughBoundary(tool, result);
        const shape = JSON.stringify(result);

        expect((built as { details?: Record<string, unknown> }).details?.refusal, shape).toBe(true);
        expect(detectToolFailure(bannerInput(tool, built))?.exploratory, shape).toBe(true);
        expect(detectToolFailure(failureStoreInput(tool, built))?.exploratory, shape).toBe(true);
      }
    });
  }
});

const PRODUCERS = findRefusalProducers(SRC_ROOT);

/**
 * The producers each earlier round was fixed for, plus the one the 0.3.213
 * probe found. Not the guard's input -- the census is that -- but its control:
 * a scan that stopped matching would otherwise report an empty tree and pass.
 */
const KNOWN_PRODUCERS = [
  "agents/tools/policy/tools-load.ts",
  "workspaces/tools/files.ts",
  "workspaces/cloud-tools.ts",
  "agents/memory/save-memory.ts",
  "agents/tools/site-admin.ts",
  "agents/tools/todo.ts",
];

describe("guard B: the producers are found by reading the tree", () => {
  it("finds every agent-tool module that writes a machine-readable code", () => {
    // Raised with the 2026-09-15 widening: 51 producers, 313 codes. The floor
    // is the point of the assertion -- a scan broken by a refactor reports an
    // empty tree and passes every other guard here.
    expect(PRODUCERS.length).toBeGreaterThanOrEqual(51);
    expect(codesFrom(PRODUCERS).length).toBeGreaterThanOrEqual(310);
    for (const known of KNOWN_PRODUCERS) {
      expect(
        PRODUCERS.map((producer) => producer.file),
        `${known} is a producer this defect was already fixed for; the scan no longer sees it`,
      ).toContain(known);
    }
    expect(PRODUCERS.find((producer) => producer.file === "workspaces/tools/files.ts")?.codes).toContain(
      "protected_path",
    );
  });

  /**
   * A call site that passes a code from somewhere else -- `err(structural.code,
   * ...)` -- is a producer whose codes live in another module. `protected_path`
   * is exactly that, and reading only literal arguments is one of the ways it
   * stayed invisible. Every such site is resolved here by name, so a new one
   * fails rather than being skipped.
   */
  const RESOLVED_INDIRECT: Record<string, string> = {
    // `structuralPathRefusal`, the Workspace structural guard.
    "structural.code": "workspaces/tools/shared.ts",
    // `workspaceAccessRefusal`, the Workspace access boundary (`WORKSPACE_ACCESS_REFUSAL_CODES`).
    "accessRefusal.code": "workspaces/access.ts",
    // `resolveToolWorkspaceId`, the one rule for which workspace a file tool
    // acts on (0.3.245): `missing_workspace_id`, registered above.
    "chosen.code": "workspaces/tools/shared.ts",
    // `resolveMemorySpaceToolTarget`: explicit `memorySpace` resolution on
    // `workspace_{write,edit,read}_file` (`invalid_params`,
    // `imported_agent_no_local_resources`, `sandbox_forbidden`,
    // `memory_space_not_found`, `memory_write_access_required`,
    // `memory_read_access_required`, `memory_workspace_not_registered`,
    // `memory_workspace_path_mismatch`, `memory_workspace_path_unsafe`,
    // `memory_inbox_missing`), all registered in `tool-refusal.ts`.
    "memoryTarget.code": "workspaces/tools/memory-space-target.ts",
    // `WorkspaceMountCapacityError`, the mount-capacity guard.
    "error.code": "workspaces/manager.ts",
    // Local descriptors: the code is a literal in the same module, already in
    // that module's census row.
    "targets.error.code": "agents/tools/tools-manage.ts",
    "transition.error": "agents/tools/jobs/job-operator-input.ts",
    "transition.detail.error": "agents/tools/jobs/job-operator-input.ts",
    "claim.error": "agents/tools/jobs/task-claim.ts",
    "writeResult.error": "agents/tools/harness-setup.ts",
    "permitted.code": "knowledge/memory-system-access.ts",
    "invocation.code": "gateway/player-one-registrations/runtime/flowRunsTool.ts",
    // `OperatorCardProtectedError`: `operator_card_protected`, registered in
    // `tool-refusal.ts`.
    "e.code": "flowdown/runtime/contacts.ts",
    // `mergeContacts`: a `ContactMergeRefusal`, each registered in
    // `tool-refusal.ts`.
    "result.error": "flowdown/runtime/contacts.ts",
    // `operator_notes`: the store's `OperatorCardFieldRefusal` (invalid_params,
    // invalid_timezone, invalid_language, notes_too_long, revision_conflict),
    // the time zone rule's `invalid_timezone`, the language rule's
    // `invalid_language`, and the section helper's `not_unique`, a descriptor
    // built in the tool's own module. All registered.
    "fieldRefusal.code": "flowdown/runtime/contacts.ts",
    "zoneCheck.code": "infra/iana-time-zone.ts",
    "languageCheck.code": "infra/speech-language.ts",
    // `team_chat_display`: the display rule's `invalid_display_mode`, and the
    // store's `OperatorCardFieldRefusal` (`fieldRefusal.code` above). Registered.
    "modeCheck.code": "infra/team-chat-display.ts",
    "replaced.code": "agents/tools/operator-notes.ts",
    // The jailed agent's search tool, visible to the census only since its
    // `err` stopped hiding behind its own comment. Both are descriptors built
    // in the same module and forwarded to `err` at the tool boundary: the
    // listing's, and `readFileUnderRoot`'s, which carries the path boundary's
    // and the byte window's codes as well as its own (Player One MCP lane 3 lifted
    // the read out of the tool so `memory_systems.read_file` shares it).
    "listing.error": "knowledge/sandbox-memory-search.ts",
    "read.error": "knowledge/sandbox-memory-search.ts",
    // The `panels` tool forwards the panels service's `PanelRefusal` (`panels/state.ts`, `panels/sources.ts`,
    // `panels/service.ts`): each registered in `tool-refusal.ts`.
    "result.code": "panels/state.ts",
    // The `instructions` tool forwards its own file reading's refusal (`resolveFile`, a descriptor built in the same
    // module): `invalid_params`, `not_found`, `not_a_member`, each registered.
    "resolved.code": "agents/tools/instructions-tool.ts",
    // `workspace_cloud_connect` forwards the readiness step's `error` arm
    // (`connectWhenCloudDriveReady`): `sync_unavailable` or
    // `temporarily_unavailable`, both registered in `tool-refusal.ts`.
    "step.reason": "workspaces/cloud-drive-connect.ts",
    // `memory_accounts` renaming a memory space forwards `memory_spaces.set_title`'s refusal
    // (`memory-space-registry/space-title.ts`: `invalid_argument`, `memory_space_not_found`,
    // `memory_connect_again`, and `memory_space_file_unsafe` from `knowledge/memory-space-contract-write.ts`,
    // each registered), else `memory_accounts_failed`.
    "renamed.code": "agents/tools/memory-accounts-title.ts",
    // `memory_system_update_access` forwards the access edit's `MemorySpaceRefusal`: `memory_space_file_unsafe`
    // (`knowledge/memory-space-contract-write.ts`), registered. The register's slug refusal cannot reach it, since
    // the edit names a space already registered.
    "refusal.code": "knowledge/memory-system-manage.ts",
    // `notification_modes` forwards `resolveEndsAt` (`invalid_ends_at`), `validateModeRoutingTable` and
    // `ContactModeError` (`ContactModeErrorCode` in `notifications/modes-store.ts`), and `factsConfirm`
    // (`confirm_required` / `confirm_reason_required` in `agents/confirm/facts-confirm.ts`), all registered.
    "endsRes.error": "agents/tools/operator/notification-modes.ts",
    "validated.error": "notifications/modes-contract.ts",
    "verdict.error": "agents/confirm/facts-confirm.ts",
    "err.code": "notifications/modes-store.ts",
    // `operator_answer` and `job_provide_input` in a turn a share member's words have joined: `share_member_in_turn`.
    "SHARE_MEMBER_IN_TURN.code": "agents/share-member-turn.ts",
    // `questions` and `job_provide_input` in a turn a share's wake started: `share_wake_turn`.
    "SHARE_WAKE_TURN.code": "agents/share-member-turn.ts",
  };

  it("resolves every code a producer passes indirectly", () => {
    const seen = new Set<string>();
    for (const producer of PRODUCERS) {
      for (const expression of producer.indirect) {
        seen.add(expression);
        expect(
          RESOLVED_INDIRECT[expression],
          `${producer.file} passes ${expression} to a coded-error builder and nothing says where those codes come from`,
        ).toBeTruthy();
      }
    }
    expect(seen.size).toBeGreaterThanOrEqual(5);
  });

  it("classifies the structural guard's own code, read from its module", () => {
    // Read from `shared.ts`, not typed out: the guard returns `{code, message}`
    // and never reaches a builder with a literal, so the census cannot see it.
    const source = readFileSync(fileURLToPath(new URL("../../workspaces/tools/shared.ts", import.meta.url)), "utf8");
    const codes = [...source.matchAll(/\bcode:\s*"([a-z][a-z0-9_]*)"/g)].map((match) => match[1] ?? "");

    expect(codes).toContain("protected_path");
    for (const code of codes) {
      expect(isPlatformRefusalCode(code) || isPlatformFaultCode(code), `${code} is neither refusal nor fault`).toBe(
        true,
      );
    }
  });

  it("classifies every workspace access refusal code as a platform refusal", () => {
    expect(WORKSPACE_ACCESS_REFUSAL_CODES.size).toBeGreaterThan(0);
    for (const code of WORKSPACE_ACCESS_REFUSAL_CODES) {
      expect(
        isPlatformRefusalCode(code),
        `${code} is a workspace access refusal and must be in PLATFORM_REFUSAL_CODES`,
      ).toBe(true);
    }
  });

  /**
   * The scan's own blind spots, each with the producer it went blind on.
   *
   * The 2026-09-10 pass emptied the undecided list and the debt read as paid,
   * but the census was reading three shapes short and ten codes sat behind
   * them, faults by default. Two are asserted here by name because they are the
   * cheapest possible statement of "the scan can still see this":
   *
   *   a builder whose body opens with a COMMENT. `sandbox-memory-search.ts`'s
   *   `err` carries the eight-line note explaining why its envelope must be
   *   readable -- written by the pass that could not then see the builder the
   *   note is attached to -- and every code it writes was invisible, including
   *   `not_granted`, which is the denial a JAILED agent is answered with.
   *
   *   a code in a TERNARY. `err(cond ? "a" : "b", ...)` and the `const code =`
   *   that precedes a forward are how three tools spell a two-way verdict.
   */
  it("sees a builder whose body opens with a comment", () => {
    const codes = PRODUCERS.find((producer) => producer.file === "knowledge/sandbox-memory-search.ts")?.codes ?? [];
    expect(codes, "the jailed agent's search tool hid its whole vocabulary behind a comment").toContain("not_granted");
  });

  it("sees a code written as a ternary, at the call and through a forward", () => {
    const spawn = PRODUCERS.find((producer) => producer.file === "agents/tools/jobs/task-spawn-worker.ts")?.codes ?? [];
    expect(spawn, "an inline ternary in the code slot").toContain("flowdown_planner_already_dispatched");
    const fold = PRODUCERS.find((producer) => producer.file === "knowledge/memory-system-manage.ts")?.codes ?? [];
    expect(fold, "a `const code = a ? x : y` forwarded to the builder").toContain("new_root_missing");
  });

  /**
   * A ternary's CONDITION is not a code. `current.reason === "permit_invalid"`
   * and `stage === "planner"` are internal vocabulary the agent never sees, and
   * sweeping them in would put them in front of guard C as codes to rule --
   * a worse lie than missing them, because someone would then write them down.
   */
  it("does not mistake a ternary's condition for a code", () => {
    for (const mentioned of ["permit_invalid", "planner", "dispatch_permit_stale"]) {
      expect(codesFrom(PRODUCERS), `${mentioned} is compared against, never emitted`).not.toContain(mentioned);
    }
  });

  /**
   * `readFileWindow` returns `{error, message}` and the tool forwards it, so no
   * literal ever reaches a builder: the same reason `protected_path` needed
   * reading from its own module. Read every descriptor code this module writes.
   */
  it("classifies every code the jailed agent's search tool describes", () => {
    const source = readFileSync(
      fileURLToPath(new URL("../../knowledge/sandbox-memory-search.ts", import.meta.url)),
      "utf8",
    );
    const codes = [...source.matchAll(/\berror:\s*"([a-z][a-z0-9_]*)"/g)].map((match) => match[1] ?? "");

    expect(codes).toContain("bad_offset");
    for (const code of codes) {
      expect(isPlatformRefusalCode(code) || isPlatformFaultCode(code), `${code} is neither refusal nor fault`).toBe(
        true,
      );
    }
  });

  it("classifies the mount-capacity guard's codes, read from its module", () => {
    const source = readFileSync(fileURLToPath(new URL("../../workspaces/manager.ts", import.meta.url)), "utf8");
    const codes = [...source.matchAll(/new WorkspaceMountCapacityError\(\s*"([a-z][a-z0-9_]*)"/g)].map(
      (match) => match[1] ?? "",
    );

    expect(codes.length).toBeGreaterThan(0);
    for (const code of codes) {
      expect(isPlatformRefusalCode(code) || isPlatformFaultCode(code), `${code} is neither refusal nor fault`).toBe(
        true,
      );
    }
  });

  it("classifies the reason codes the Vault service records for a denial", () => {
    // `kind_use_only` reaches the agent in `reason`, not `error`, which is the
    // half `db1f144b6` could not read. The service is where those are written.
    const source = readFileSync(fileURLToPath(new URL("../../vault/service.ts", import.meta.url)), "utf8");
    // Written literally at a `#deny`, or chosen by `readDenialReason` (e6a0e770f: a use-only kind, or a secret the
    // person typed into a secret field), whose return union names every read denial.
    const literal = [...source.matchAll(/#deny\([^)]*"([a-z_]+)"\s*\)/g)].map((match) => match[1] ?? "");
    const readUnion = source.match(/function readDenialReason\([^)]*\):([^{]+)\{/)?.[1] ?? "";
    const read = [...readUnion.matchAll(/"([a-z_]+)"/g)].map((match) => match[1] ?? "");
    const reasons = [...literal, ...read];

    expect(reasons).toContain("kind_use_only");
    expect(reasons).toContain("captured_write_only");
    for (const reason of read) {
      expect(isPlatformRefusalCode(reason), `${reason} is a read denial and so a refusal`).toBe(true);
    }
  });

  it("classifies every code the Vault's two result builders accept", () => {
    // The builders' own parameter unions, not their call sites: complete by
    // construction, and they survive a code written through a ternary.
    for (const module of ["./oc-vault-tool.results.ts", "./oc-vault-manage-tool.results.ts"]) {
      const source = readFileSync(fileURLToPath(new URL(module, import.meta.url)), "utf8");
      // Inline union in the signature, or a named union declared beside it:
      // both are complete by construction, and one module uses each.
      const signature = [
        source.match(/export function errorResult\(\s*error:([^,]+),/s)?.[1] ?? "",
        source.match(/export type ManagementError =([^;]+);/s)?.[1] ?? "",
      ].join(" ");
      const codes = [...signature.matchAll(/"([a-z_]+)"/g)].map((match) => match[1] ?? "");

      expect(codes, module).toContain("access_denied");
      for (const code of codes) {
        expect(isPlatformRefusalCode(code) || isPlatformFaultCode(code), `${module}: ${code}`).toBe(true);
      }
    }
  });
});

/**
 * The producers whose codes are NOT yet decided, named, and exact.
 *
 * This is the debt, and the guard's whole value is that it cannot grow in
 * silence: a new agent-tool module that writes a code is either classified in
 * `tool-refusal.ts` or it fails below, by path. It is not the producer list --
 * the census is that, and it covers the whole tree. It is the list of producers
 * the census has found and nobody has ruled on, and it must only ever shrink.
 *
 * The rest -- `tools_load`, the Vault, and every Workspace file, pane, crud and
 * cloud tool, which is where the 0.3.213 probe's finding lives -- are decided,
 * so they are absent from here and guarded by the assertion below.
 */
const UNDECIDED_PRODUCERS = new Set<string>([
  // Empty, and it must stay that way: the 2026-09-10 census pass ruled every
  // code the forty-five producers emit. A new producer is classified in
  // `tool-refusal.ts` before it ships, or guard C below fails by path.
  //
  // An empty list is not the same as no debt, which is the 2026-09-15 finding:
  // it was empty then too, while ten codes were unruled behind three shapes the
  // SCAN could not read. Guard C can only be as honest as the census, so the
  // controls above assert the scan still sees each of those shapes.
]);

/**
 * Guard E: a hand-built error envelope must be one the detector can READ.
 *
 * Classifying a code buys nothing if the envelope carrying it is invisible.
 * `readPlatformRefusalCode` looks for a code only after `status === "error"` or
 * `ok === false`; a tool that serialises `{error, message}` into a text block
 * and nothing else has every refusal it issues read as a fault, whatever the
 * vocabulary says. That is the Vault shape a live probe caught, and the
 * 2026-09-10 census found it again in `knowledge/sandbox-memory-search.ts`,
 * whose refusals are the ones a JAILED agent meets. Reverting that one word
 * left all 231 assertions here green, which is why this guard exists.
 */
describe("guard E: a hand-built error envelope is readable", () => {
  it("carries status or ok beside the code", () => {
    const offenders: string[] = [];
    for (const producer of PRODUCERS) {
      const text = readFileSync(new URL(producer.file, pathToFileURL(SRC_ROOT)), "utf8");
      for (const match of text.matchAll(/JSON\.stringify\(\{([^{}]*)\}/g)) {
        const body = match[1] ?? "";
        const carriesCode = /\b(error|code)\s*:/.test(body);
        const readable = /\b(status|ok)\s*:/.test(body);
        if (carriesCode && !readable) {
          offenders.push(`${producer.file}: ${body.trim().slice(0, 60)}`);
        }
      }
    }
    expect(
      offenders,
      "a producer serialises a code into a text block with no `status`/`ok` beside it, so the detector cannot read it",
    ).toEqual([]);
  });
});

describe("guard C: no decided producer leaves a code unclassified", () => {
  it("classifies every code the decided producers emit", () => {
    const offenders: string[] = [];
    for (const producer of PRODUCERS) {
      if (UNDECIDED_PRODUCERS.has(producer.file)) {
        continue;
      }
      for (const code of producer.codes) {
        if (!isPlatformRefusalCode(code) && !isPlatformFaultCode(code)) {
          offenders.push(`${producer.file}: ${code}`);
        }
      }
    }
    expect(offenders, "a decided producer emits a code that is neither refusal nor fault").toEqual([]);
  });

  it("keeps the undecided list exact, so it can only shrink", () => {
    const found = new Set(PRODUCERS.map((producer) => producer.file));
    const gone = [...UNDECIDED_PRODUCERS].filter((file) => !found.has(file));
    expect(gone, "listed as undecided but the scan no longer finds it -- strike it off or fix the scan").toEqual([]);

    const decided = [...UNDECIDED_PRODUCERS].filter((file) =>
      (PRODUCERS.find((producer) => producer.file === file)?.codes ?? []).every(
        (code) => isPlatformRefusalCode(code) || isPlatformFaultCode(code),
      ),
    );
    expect(decided, "every code here is now classified -- strike the file off the undecided list").toEqual([]);
  });
});

describe("guard D: the return path's mark keeps the vocabulary honest", () => {
  it("has the vocabulary know every code handed to toolRefusalResult", () => {
    const missing: string[] = [];
    for (const producer of PRODUCERS) {
      if (!producer.builders.includes("refuse") && !producer.builders.includes("toolRefusalResult")) {
        continue;
      }
      for (const code of producer.codes) {
        // Only the codes this module marks; a module also builds faults.
        const source = readFileSync(new URL(`../../${producer.file}`, import.meta.url), "utf8");
        const marked = new RegExp(String.raw`\b(?:refuse|toolRefusalResult)\(\s*"${code}"`).test(source);
        if (marked && !isPlatformRefusalCode(code)) {
          missing.push(`${producer.file}: ${code}`);
        }
      }
    }
    expect(missing, "marked as a refusal at the producer and absent from PLATFORM_REFUSAL_CODES").toEqual([]);
  });
});
