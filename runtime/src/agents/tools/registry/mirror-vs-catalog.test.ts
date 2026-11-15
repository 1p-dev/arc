import { describe, expect, it } from "vitest";
import { listCoreToolSections } from "../../tool-catalog.js";
import { normalizeToolName } from "../../tool-policy-shared.js";
import { isOwnerOnlyToolName } from "../policy/owner-only.js";
import { listTools } from "./catalog.js";

/**
 * The catalog's built-in mirror versus the runtime's own core tool
 * definitions, measured (chunk 05, 2026-08-29).
 *
 * The chunk plan listed "replace the mirror by reading the runtime catalog"
 * as a tightening inside the move. It is not one: the two tables disagree in
 * names (the mirror carries the registered `oc_` names plus five tools the
 * core table does not know; the core table carries six the mirror never
 * offered) and in every description but two, and both sets of strings reach
 * the agent through `tools_search` and `agent.tools.catalogue`. Collapsing
 * them changes what an agent is told it can load, so it is a boundary change
 * with its own ruling, its own commit and its own test.
 *
 * Until then this pins the measured difference. A row that moves here is
 * either that ruling landing (update deliberately) or a drift between two
 * hand-kept tables (the 2026-05-19 class), which is exactly what should fail.
 *
 * Re-measured 2026-09-03 for `phone_line` (#523), added to both tables at
 * once: one more in each count and one more shared, with the only-mirror,
 * only-core and same-description lists unchanged.
 *
 * Re-measured 2026-09-17 for `decide` (then `judge`) (97d6b8f7b), added to both tables at once
 * in the same way: 34, 34 and 28 shared, every list unchanged. The commit that
 * added it did not run this lane, so the full battery before 0.3.248 found it.
 *
 * Re-measured 2026-09-24 for `permission_request` (private-repo/1p/plans/exec-approvals/
 * agent-permission-modes.md, section 9), added to the mirror only, like
 * `channel_inbound` and `connections` beside it: 35 in the mirror, one more
 * only-mirror name, every other count and list unchanged.
 *
 * Re-measured 2026-11-11 for `teammate_send`, the send-only form of `teammate`
 * a coding agent holds in its place, added to the mirror only, beside
 * `teammate`: 36 in the mirror, one more only-mirror name, the rest unchanged.
 *
 * Re-measured 2026-11-15 for `embeddings` (private-repo/1p/plans/semantic-chat-search), added to both
 * tables at once like `decide`: 37, 33 and 29 shared, every list unchanged.
 */

function measure() {
  const mirror = listTools().filter((entry) => entry.source === "player-one");
  const core = listCoreToolSections().flatMap((section) => section.tools);
  const coreIds = new Set(core.map((tool) => tool.id));
  const mirrorByCanonicalName = new Map(mirror.map((entry) => [normalizeToolName(entry.name), entry]));
  const shared = core.filter((tool) => mirrorByCanonicalName.has(tool.id));
  return {
    mirrorCount: mirror.length,
    coreCount: core.length,
    onlyMirror: mirror.filter((entry) => !coreIds.has(normalizeToolName(entry.name))).map((entry) => entry.name),
    onlyCore: core.filter((tool) => !mirrorByCanonicalName.has(tool.id)).map((tool) => tool.id),
    sharedCount: shared.length,
    sameDescription: shared
      .filter((tool) => mirrorByCanonicalName.get(tool.id)!.description === tool.description)
      .map((tool) => tool.id),
    registeredUnderOcPrefix: shared
      .filter((tool) => mirrorByCanonicalName.get(tool.id)!.name !== tool.id)
      .map((tool) => `${mirrorByCanonicalName.get(tool.id)!.name}->${tool.id}`),
  };
}

describe("the built-in mirror and CORE_TOOL_DEFINITIONS are two tables today", () => {
  it("differs exactly as measured", () => {
    expect(measure()).toEqual({
      mirrorCount: 37,
      coreCount: 33,
      onlyMirror: [
        "channel_inbound",
        "channel_pairing",
        "connections",
        "oc_pdf",
        "oc_resource_status",
        "permission_request",
        "teammate",
        "teammate_send",
      ],
      onlyCore: ["apply_patch", "sessions_send", "agent_chat", "sessions_yield"],
      sharedCount: 29,
      sameDescription: ["read", "write", "web_search"],
      registeredUnderOcPrefix: [
        "oc_sessions_list->sessions_list",
        "oc_sessions_history->sessions_history",
        "oc_sessions_spawn->sessions_spawn",
        "oc_subagents->subagents",
        "oc_session_status->session_status",
        "oc_browser->browser",
        "oc_message->message",
        "oc_cron->cron",
        "oc_nodes->nodes",
        "oc_agents_list->agents_list",
        "oc_image->image",
        "oc_tts->tts",
      ],
    });
  });

  it("carries no owner-only flag in either table; the one name source answers", () => {
    // Neither table is an owner-only authority: the mirror stores no flag and
    // the core definitions carry none; agents/tools/policy/owner-only.ts is
    // the one source, and it agrees with the six constructors.
    for (const entry of listTools()) {
      expect(entry, entry.name).not.toHaveProperty("ownerOnly");
    }
    for (const name of ["cron", "gateway", "nodes", "connections", "channel_pairing", "webhook"]) {
      expect(isOwnerOnlyToolName(name), name).toBe(true);
    }
    for (const name of ["browser", "message", "image", "tts", "timer", "read"]) {
      expect(isOwnerOnlyToolName(name), name).toBe(false);
    }
  });
});
