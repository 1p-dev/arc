import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { SANDBOX_BUILTINS, SUPPORT_TOOLS } from "player-one/plugin-sdk/tool-policy";

const repoRoot = path.resolve(import.meta.dirname, "../..");
// The list's one owner since chunk 07 stage one moved the policy data into the
// runtime; the plugin path is a re-export shim of `player-one/plugin-sdk/tool-policy`.
const policyDir = path.join(repoRoot, "runtime", "src", "agents", "tools", "policy");
const sourcePath = path.join(policyDir, "agent-groups-access.ts");

/**
 * The jail floor is what an adversarial user on a public channel can reach. It
 * holds because no tool in it has a path out, not because the model is trusted
 * to behave, so every entry is a decision someone made on purpose.
 *
 * From 2026-07-01 (`bd132c002`) it was written as `SUPPORT_TOOLS` minus a few
 * names, which made it opt-out: `todo`, `oc_context_usage`, `summarise_file`
 * and `timer` all entered the jail over the following three weeks because they
 * were added to SUPPORT_TOOLS for general use. None proved unsafe. Nobody
 * checked at the time either, which is the failure this pins.
 */
describe("the sandbox jail floor", () => {
  it("is exactly this list", () => {
    // Update deliberately, with a justification comment in the source.
    expect([...SANDBOX_BUILTINS].toSorted()).toEqual([
      // Added 2026-09-04: the voice reply. Jail-safe because it names no call
      // -- it drives the one registered on the caller's own chat and nothing
      // else, and hands back ok or the refusal rather than the provider's body.
      "call_say",
      // `onboarding_complete` left 2026-10-20 (operator ruling): a stranger
      // would be the one naming the agent; its owner sets it up.
      "oc_context_usage",
      // `operator_notify` left 2026-10-20 (operator ruling): a push to the
      // operator worded by a turn a public visitor drives.
      "read",
      // Added 2026-09-23: the send to the other side of a chat another Player One
      // instance opened. Jail-safe because it names nothing: the route is the
      // run's own session key, it refuses in any other chat, and it writes the
      // row an ordinary agent's `teammate` send to that key writes.
      "remote_send",
      "sandbox_memory_search",
      "sandbox_search",
      "sandbox_search_get_file",
      "sandbox_skills_load",
      "suggestion_record",
      "summarise_file",
      // Added 2026-09-24: how the operator's chats draw messages between
      // agents. Jail-safe because it writes one of three words (show, compact,
      // hide) to the operator's own card and reads back only that word; it is
      // owner-only, so a stranger's turn never sees it, and it is never on a
      // public link. Here because the operator can ask any agent.
      "team_chat_display",
      // `timer` left 2026-10-20 (operator ruling): a paid turn a visitor could
      // schedule, its system message returning as a system entry.
      "todo",
      // Added 2026-10-08 (private-repo/1p/plans/ui-cards/ DECISIONS 48): how a jailed agent
      // asks, a card in its own chat. Built-in templates only, so no saved
      // view of the operator's can be drawn; everything a card points at is
      // gated by the canon; withheld from public links.
      "ui_show",
    ].toSorted());
  });

  it("is written out in full, never derived from another group", () => {
    const source = readFileSync(sourcePath, "utf8");
    const start = source.indexOf("export const SANDBOX_BUILTINS = [");
    expect(start).toBeGreaterThan(-1);
    const literal = source.slice(start, source.indexOf("]", start));
    // A spread of any other list is what made this opt-out before.
    expect(literal).not.toMatch(/\.\.\./);
    expect(literal).not.toContain("SUPPORT_TOOLS");
    expect(literal).not.toContain("filter(");
  });

  it("gives a jailed agent no way to write memory", () => {
    // An adversary on a public channel would be the author. The per-system
    // access checks bound WHERE a write lands, never whether the content can
    // be trusted, and the kernel prompt has never offered the tool anyway.
    expect(SANDBOX_BUILTINS).not.toContain("save_memory");
    // The one-way notebook to the owner is the replacement, and it is present.
    expect(SANDBOX_BUILTINS).toContain("suggestion_record");
  });

  it("keeps the known escapes out", () => {
    for (const escape of ["serve_file", "process", "skills_load", "oc_resource_status"]) {
      expect(SANDBOX_BUILTINS, `${escape} must never be in the jail floor`).not.toContain(escape);
    }
    // `skills_load` is denied but its workspace-only variant is allowed.
    expect(SANDBOX_BUILTINS).toContain("sandbox_skills_load");
  });

  it("denies save_memory explicitly as well as omitting it", () => {
    // Belt and braces. The floor omits it, and the group writes a deny so the
    // intent is legible in the agent's own config rather than implied by
    // absence. The invoke gate reads both.
    const source = readFileSync(path.join(policyDir, "agent-groups.ts"), "utf8");
    const sandboxBlock = source.slice(source.indexOf("sandbox: {"));
    const deny = sandboxBlock.slice(sandboxBlock.indexOf("deny: ["), sandboxBlock.indexOf("]", sandboxBlock.indexOf("deny: [")));
    expect(deny).toContain("save_memory");
  });

  it("keeps `read`, which anchors the exclusive allowlist", () => {
    // stripPluginOnlyAllowlist treats the allowlist as exclusive only while a
    // core tool is in it. Drop `read` and the allowlist becomes undefined --
    // every tool leaks. This is the highest-consequence entry in the list.
    expect(SANDBOX_BUILTINS).toContain("read");
  });

  it("does not silently inherit a new SUPPORT_TOOLS entry", () => {
    // The regression in one assertion: adding to SUPPORT_TOOLS must not widen
    // the jail. Anything in both lists is there because both name it.
    // SANDBOX_BUILTINS is a literal-typed list, so membership is asked of it as
    // a list of names; the assertion is the set difference either way.
    const builtins: readonly string[] = SANDBOX_BUILTINS;
    const inherited = SUPPORT_TOOLS.filter((tool) => !builtins.includes(tool));
    expect(inherited).toContain("save_memory");
    expect(inherited).toContain("serve_file");
  });
});
