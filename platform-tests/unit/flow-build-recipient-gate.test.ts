/**
 * Unit tests — the build-acceptance recipient + entry-point gate teeth.
 *
 * The acceptance smoke stubs the human/contact boundary, so a flow that
 * addresses a contact-list the wrong way passed the gate and only failed on
 * the first real run (three of four catalogue list-flows did, 2026-05-24).
 * These validators give the gate teeth at build time:
 *   - validateRecipientShapes — the artifact must use the canonical
 *     enumerate-then-target primitive and not the known-broken shapes.
 *   - validateRecipientResolution — the contact lists the artifact names must
 *     actually exist in the directory (resolved for real).
 *   - validateEntryPointSchema — a declared `## Entry Point` must yield an
 *     inputSchema, else the build is accepted-but-not_direct_callable.
 *
 * See private-repo/1p/plans/flowdown-v6/details/catalogue-testing.md "Headline finding".
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import * as nodeOs from "node:os";
import { setOrchestrationDbPathForTests as setDbPathForTests, closeOrchestrationDb as closeDb } from "../../runtime/src/player-one-db/orchestration-store.js";
import { createContact, addChannel } from "../../runtime/src/flowdown/runtime/contacts.js";
import {
  validateRecipientShapes,
  validateRecipientResolution,
  validateEntryPointSchema,
  collectDeclaredListIds,
  readEntryPointFromManifest,
  collectRecipientWarnings,
  collectGroundingWarnings,
} from "../../runtime/src/flowdown/runtime/recipient-gate.js";

let dir: string;
let tmpDb: string;

beforeEach(() => {
  dir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "recipient-gate-"));
  tmpDb = nodePath.join(dir, "test.db");
  setDbPathForTests(tmpDb);
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  try { nodeFs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
});

/** Write a flows/<name>/ dir with FLOW.md + artifact.mjs and return flowPath. */
function stageFlow(opts: { flow: string; artifact: string; businessLogic?: string; bindings?: Record<string, unknown> }): string {
  const flowDir = nodePath.join(dir, "flow");
  nodeFs.mkdirSync(flowDir, { recursive: true });
  nodeFs.writeFileSync(nodePath.join(flowDir, "FLOW.md"), opts.flow);
  nodeFs.writeFileSync(nodePath.join(flowDir, "artifact.mjs"), opts.artifact);
  if (opts.businessLogic) nodeFs.writeFileSync(nodePath.join(flowDir, "business-logic.mjs"), opts.businessLogic);
  if (opts.bindings) nodeFs.writeFileSync(nodePath.join(flowDir, "bindings.json"), JSON.stringify(opts.bindings, null, 2));
  return nodePath.join(flowDir, "FLOW.md");
}

const FLOW_WITH_LIST = "# Flow: t\n\n## Steps\n\nNOTIFY every `contact-list:team` member.\n";
const FLOW_NO_LIST = "# Flow: t\n\n## Steps\n\nASK `contact:operator` to approve.\n";

describe("validateRecipientShapes", () => {
  it("rejects target:{kind:'contact-list'} (resolver has no such kind)", () => {
    const flowPath = stageFlow({
      flow: FLOW_WITH_LIST,
      artifact: `const t = { kind: "contact-list", listId: config.onCallListId };`,
    });
    expect(() => validateRecipientShapes({ flowPath })).toThrow(/contact-list/);
  });

  it("WARNS but does NOT fail on target:{kind:'operator', listId} (harmless dead field on an operator target)", () => {
    // The resolver ignores target.listId; the operator still resolves. Hard-failing
    // false-blocks legitimate operator targets (it blocked a real group-meeting
    // revise). So this warns, not throws.
    const flowPath = stageFlow({
      flow: FLOW_WITH_LIST,
      artifact: `await rt.contacts.find({ listId: config.teamListId, all: true });\nconst t = { kind: "operator", listId: config.operatorListId };`,
    });
    expect(() => validateRecipientShapes({ flowPath })).not.toThrow();
  });

  it("rejects contacts.primary({kind: <a listId>}) (list id is not a kind)", () => {
    const flowPath = stageFlow({
      flow: FLOW_WITH_LIST,
      artifact: `const found = await rt.contacts.primary({ kind: team.contactListId });`,
    });
    expect(() => validateRecipientShapes({ flowPath })).toThrow(/primary.*listId|not a contact kind/i);
  });

  it("rejects a flow that references a contact-list but never enumerates it", () => {
    const flowPath = stageFlow({
      flow: FLOW_WITH_LIST,
      artifact: `await rt.notify_human({ target: { kind: "operator" }, message: "hi" });`,
    });
    expect(() => validateRecipientShapes({ flowPath })).toThrow(/never enumerates|contacts\.find/i);
  });

  it("accepts the canonical enumerate-then-fanout pattern", () => {
    const flowPath = stageFlow({
      flow: FLOW_WITH_LIST,
      artifact:
        `const members = (await rt.contacts.find({ listId: config.teamListId, all: true })).contacts;\n` +
        `for (const m of members) await rt.notify_human({ target: { kind: "contact", id: m.id }, message: "hi" });`,
    });
    expect(() => validateRecipientShapes({ flowPath })).not.toThrow();
  });

  it("does not require enumeration when the flow addresses no contact-list", () => {
    const flowPath = stageFlow({
      flow: FLOW_NO_LIST,
      artifact: `await rt.ask_human({ target: { kind: "contact", id: "operator" }, goal: "approve?" });`,
    });
    expect(() => validateRecipientShapes({ flowPath })).not.toThrow();
  });
});

describe("validateRecipientResolution", () => {
  it("collectDeclaredListIds finds config + find() literals, skips interpolated", () => {
    const flowPath = stageFlow({
      flow: FLOW_WITH_LIST,
      artifact: `const a = await rt.contacts.find({ listId: "finance" });\nconst dyn = await rt.contacts.find({ listId: \`${"${rt.input.x}"}\` });`,
      businessLogic: `export const DEFAULT_CONFIG = { teamListId: "list_main", contactListId: "list_x" };`,
    });
    const ids = collectDeclaredListIds({ flowPath }).sort();
    expect(ids).toContain("finance");
    expect(ids).toContain("list_main");
    expect(ids).toContain("list_x");
  });

  it("collectDeclaredListIds also reads bindings.json (config-level list ids)", () => {
    const flowPath = stageFlow({
      flow: FLOW_WITH_LIST,
      artifact: `await rt.contacts.find({ listId: config.financeListId, all: true });`,
      bindings: { financeListId: "finance", sensitiveThreshold: 1000 },
    });
    expect(collectDeclaredListIds({ flowPath })).toContain("finance");
  });

  it("fails on a config-level list remap (bindings) to a non-existent list", () => {
    const flowPath = stageFlow({
      flow: FLOW_WITH_LIST,
      artifact: `await rt.contacts.find({ listId: config.financeListId, all: true });`,
      bindings: { financeListId: "list_ghost" },
    });
    expect(() => validateRecipientResolution({ flowPath })).toThrow(/do not exist|list_ghost/);
  });

  it("fails when a named list does not exist in the directory", () => {
    // list_main is auto-seeded; the config names a list that doesn't exist.
    const flowPath = stageFlow({
      flow: FLOW_WITH_LIST,
      artifact: `await rt.contacts.find({ listId: config.teamListId, all: true });`,
      businessLogic: `export const DEFAULT_CONFIG = { teamListId: "list_ghost" };`,
    });
    expect(() => validateRecipientResolution({ flowPath })).toThrow(/do not exist|list_ghost/);
  });

  it("passes when named lists exist and have members", () => {
    // list_main is auto-seeded by the schema migration; just give it a member.
    createContact({ listId: "list_main", displayName: "A", kind: "team" });
    const flowPath = stageFlow({
      flow: FLOW_WITH_LIST,
      artifact: `await rt.contacts.find({ listId: config.teamListId, all: true });`,
      businessLogic: `export const DEFAULT_CONFIG = { teamListId: "list_main" };`,
    });
    expect(() => validateRecipientResolution({ flowPath })).not.toThrow();
  });

  it("no statically-named lists -> nothing to resolve (runtime-arg flows)", () => {
    const flowPath = stageFlow({
      flow: FLOW_WITH_LIST,
      artifact: `await rt.contacts.find({ listId: rt.input.contactListId, all: true });`,
    });
    expect(() => validateRecipientResolution({ flowPath })).not.toThrow();
  });

  it("does NOT hard-fail a missing id when the FLOW.md references no contact-list (avoids false positives)", () => {
    const flowPath = stageFlow({
      flow: FLOW_NO_LIST, // no `contact-list:` reference
      artifact: `const x = config.someListId;`,
      businessLogic: `export const DEFAULT_CONFIG = { someListId: "not_a_contact_list" };`,
    });
    expect(() => validateRecipientResolution({ flowPath })).not.toThrow();
  });
});

describe("validateEntryPointSchema", () => {
  const FLOW_WITH_EP = "# Flow: t\n\n## Entry Point\n\n- `x` (string)\n\n## Steps\n\nDo it.\n";
  const FLOW_NO_EP = "# Flow: t\n\n## Trigger\n\nEmail.\n\n## Steps\n\nDo it.\n";

  it("fails when FLOW.md declares an Entry Point but no inputSchema was emitted", () => {
    const flowPath = stageFlow({ flow: FLOW_WITH_EP, artifact: "// noop" });
    expect(() => validateEntryPointSchema({ flowPath, entryPointInputSchema: null })).toThrow(/Entry Point|not_direct_callable/);
  });

  it("passes when the Entry Point has an inputSchema", () => {
    const flowPath = stageFlow({ flow: FLOW_WITH_EP, artifact: "// noop" });
    expect(() => validateEntryPointSchema({ flowPath, entryPointInputSchema: { type: "object" } })).not.toThrow();
  });

  it("passes a trigger-only flow with no Entry Point and no schema", () => {
    const flowPath = stageFlow({ flow: FLOW_NO_EP, artifact: "// noop" });
    expect(() => validateEntryPointSchema({ flowPath, entryPointInputSchema: null })).not.toThrow();
  });
});

describe("grounded acceptance (Piece 4, WARN mode)", () => {
  it("collectRecipientWarnings: warns on a missing list", () => {
    const flowPath = stageFlow({
      flow: FLOW_WITH_LIST,
      artifact: `await rt.contacts.find({ listId: config.teamListId, all: true });`,
      businessLogic: `export const C = { teamListId: "list_ghost" };`,
    });
    expect(collectRecipientWarnings({ flowPath }).join(" ")).toMatch(/list_ghost.*does not exist/);
  });

  it("collectRecipientWarnings: warns on an EMPTY list", () => {
    // list_main is auto-seeded but empty here.
    const flowPath = stageFlow({
      flow: FLOW_WITH_LIST,
      artifact: `await rt.contacts.find({ listId: config.teamListId, all: true });`,
      businessLogic: `export const C = { teamListId: "list_main" };`,
    });
    expect(collectRecipientWarnings({ flowPath }).join(" ")).toMatch(/list_main.*EMPTY/);
  });

  it("collectRecipientWarnings: warns when members have no reachable channel", () => {
    createContact({ listId: "list_main", displayName: "NoChannel", kind: "team" }); // no addChannel
    const flowPath = stageFlow({
      flow: FLOW_WITH_LIST,
      artifact: `await rt.contacts.find({ listId: config.teamListId, all: true });`,
      businessLogic: `export const C = { teamListId: "list_main" };`,
    });
    expect(collectRecipientWarnings({ flowPath }).join(" ")).toMatch(/no.*reachable channel/i);
  });

  it("collectRecipientWarnings: no warning when the list has a reachable member", () => {
    const c = createContact({ listId: "list_main", displayName: "Reachable", kind: "team" });
    addChannel({ contactId: c.id, channel: "email", address: "x@example.com" });
    const flowPath = stageFlow({
      flow: FLOW_WITH_LIST,
      artifact: `await rt.contacts.find({ listId: config.teamListId, all: true });`,
      businessLogic: `export const C = { teamListId: "list_main" };`,
    });
    expect(collectRecipientWarnings({ flowPath })).toEqual([]);
  });

  it("collectRecipientWarnings: silent when the flow addresses no contact-list", () => {
    const flowPath = stageFlow({ flow: FLOW_NO_LIST, artifact: `// noop`, businessLogic: `export const C = { someListId: "list_ghost" };` });
    expect(collectRecipientWarnings({ flowPath })).toEqual([]);
  });

  it("collectGroundingWarnings: warns on a declared source that doesn't exist", () => {
    const flowPath = stageFlow({
      flow: FLOW_NO_LIST,
      artifact: `// noop`,
      bindings: { dataPath: "data/overdue.json", threshold: 1000 },
    });
    expect(collectGroundingWarnings({ flowPath }).join(" ")).toMatch(/dataPath.*not found/);
  });

  it("collectGroundingWarnings: no warning when the source exists (flow-dir relative)", () => {
    const flowDir = nodePath.join(dir, "flow");
    const flowPath = stageFlow({
      flow: FLOW_NO_LIST,
      artifact: `// noop`,
      bindings: { dataPath: "data/overdue.json" },
    });
    nodeFs.mkdirSync(nodePath.join(flowDir, "data"), { recursive: true });
    nodeFs.writeFileSync(nodePath.join(flowDir, "data", "overdue.json"), "[]");
    expect(collectGroundingWarnings({ flowPath })).toEqual([]);
  });

  it("collectGroundingWarnings: ignores non-path config values + URLs", () => {
    const flowPath = stageFlow({
      flow: FLOW_NO_LIST,
      artifact: `// noop`,
      bindings: { tone: "polite, concise", endpoint: "https://api.example.com/x", threshold: 500 },
    });
    expect(collectGroundingWarnings({ flowPath })).toEqual([]);
  });

  // Blast-radius report (2026-05-25) surfaced these as false positives: a
  // `*Path` KEY name is not enough — the value must name a real data FILE.
  it("collectGroundingWarnings: does NOT flag a webhook ROUTE path (webhookPath)", () => {
    const flowPath = stageFlow({
      flow: FLOW_NO_LIST,
      artifact: `// noop`,
      bindings: { webhookPath: "/webhooks/analyse", webhookName: "analyse" },
    });
    expect(collectGroundingWarnings({ flowPath })).toEqual([]);
  });

  it("collectGroundingWarnings: does NOT flag a payload field selector (eventTypePath)", () => {
    const flowPath = stageFlow({
      flow: FLOW_NO_LIST,
      artifact: `// noop`,
      bindings: { eventTypePath: "eventType", statusPath: "data.status" },
    });
    expect(collectGroundingWarnings({ flowPath })).toEqual([]);
  });

  it("collectGroundingWarnings: still flags a real data file under a *Source key", () => {
    const flowPath = stageFlow({
      flow: FLOW_NO_LIST,
      artifact: `// noop`,
      bindings: { knowledgeBaseSource: "fold/knowledge/kb.md" },
    });
    expect(collectGroundingWarnings({ flowPath }).join(" ")).toMatch(/knowledgeBaseSource.*not found/);
  });
});

describe("readEntryPointFromManifest (revise keeps entryPoint without re-passing it)", () => {
  function stageManifest(manifest: unknown): string {
    const flowDir = nodePath.join(dir, "flow");
    nodeFs.mkdirSync(flowDir, { recursive: true });
    nodeFs.writeFileSync(nodePath.join(flowDir, "manifest.json"), JSON.stringify(manifest, null, 2));
    return flowDir;
  }

  it("returns the inputSchema from the on-disk manifest", () => {
    const flowDir = stageManifest({ entryPoint: { inputSchema: { type: "object", required: ["x"] } } });
    expect(readEntryPointFromManifest(flowDir)).toEqual({ type: "object", required: ["x"] });
  });

  it("returns null when the manifest has no entryPoint", () => {
    const flowDir = stageManifest({ triggerSubscriptions: [] });
    expect(readEntryPointFromManifest(flowDir)).toBeNull();
  });

  it("returns null when no manifest.json exists", () => {
    const flowDir = nodePath.join(dir, "empty");
    nodeFs.mkdirSync(flowDir, { recursive: true });
    expect(readEntryPointFromManifest(flowDir)).toBeNull();
  });

  it("returns null on an unparsable manifest (no throw)", () => {
    const flowDir = nodePath.join(dir, "bad");
    nodeFs.mkdirSync(flowDir, { recursive: true });
    nodeFs.writeFileSync(nodePath.join(flowDir, "manifest.json"), "{ not json");
    expect(readEntryPointFromManifest(flowDir)).toBeNull();
  });
});
