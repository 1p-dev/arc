import { describe, expect, it } from "vitest";
import {
  ALIAS_TARGET_ALLOWLIST,
  aliasTargetRejectionReason,
} from "../../easyclaw/src/agents/tools/dynamic/alias-targets.js";

/**
 * An alias runs OWNER-side through the gateway loopback and returns its result
 * to a jailed caller, so this set is a list of tools the platform is willing to
 * execute as the owner on behalf of a member of the public. Admission needs all
 * three of the criteria stated in alias-targets.ts: safe-read with no host-path
 * argument and non-secret output; INSTANCE-GLOBAL output; and no argument that
 * lets the caller pivot the result to another principal.
 *
 * The criteria live in a comment, so nothing stops a name being added without
 * meeting them. This pins the set for the same reason the jail floor is pinned:
 * growth should be a decision someone made, not an edit that slipped through.
 */
describe("alias target allowlist", () => {
  it("is exactly this set", () => {
    // Adding here is an explicit operator decision. State in the source WHY the
    // new target meets all three criteria, and remember the result is handed to
    // whoever is talking to a public bot.
    expect([...ALIAS_TARGET_ALLOWLIST].toSorted()).toEqual(["env_info"]);
  });

  it("rejects everything not named, with a reason", () => {
    // Fail-closed: absence is denial, not silence.
    for (const name of ["read", "exec", "whoami", "some_future_tool", ""]) {
      expect(aliasTargetRejectionReason(name), `${name} must not be aliasable`).toBeTruthy();
    }
  });

  it("says why in words the author can act on, and names no source path", () => {
    // The reason reaches the authoring agent as `unaliasable_target`, so it is
    // a contract, not a log line. It names the CONSTANT, because that is what
    // an author needs; it must not name a file, which goes stale the next time
    // the code moves -- as it did, silently, when this module moved into the
    // gateway.
    const reason = aliasTargetRejectionReason("some_future_tool")!;
    expect(reason).toBe(
      "'some_future_tool' is not on the alias-target allowlist (ALIAS_TARGET_ALLOWLIST); widening it is an explicit operator decision",
    );
    for (const name of ["read", "exec", "whoami", "some_future_tool", "sandbox_x", ""]) {
      const message = aliasTargetRejectionReason(name) ?? "";
      expect(message, `${name} reason must not carry a source path`).not.toMatch(
        /(^|[\s(])(plugin|easyclaw|src)\/|\.ts\b/,
      );
    }
  });

  it("accepts the allowlisted targets", () => {
    for (const name of ALIAS_TARGET_ALLOWLIST) {
      expect(aliasTargetRejectionReason(name), `${name} is allowlisted`).toBeNull();
    }
  });

  it("keeps the hard floor closed even against the allowlist", () => {
    // NEVER_ALIASABLE is checked BEFORE the allowlist, so a mis-edit cannot
    // open these. Owner-side execution of any of them is an immediate breach:
    // exec is arbitrary host access, serve_file proved a /etc/passwd leak,
    // vault_* hands over secrets, and tool_create would let an alias author
    // its own successor.
    for (const forbidden of [
      "exec",
      "serve_file",
      "vault_resolve",
      "tool_create",
      "site_admin",
      "sessions_spawn",
      "cron",
      "logs_query",
    ]) {
      expect(
        aliasTargetRejectionReason(forbidden),
        `${forbidden} must be hard-denied regardless of the allowlist`,
      ).toBeTruthy();
    }
  });

  it("never admits a target that takes a caller-pivoting argument", () => {
    // The loopback executes as the OWNER's session. A target accepting an
    // agentId or sessionId would resolve it as the owner, so a jailed caller
    // could read another agent's private state. agents_list is the worked
    // example in the source comment and must stay out.
    for (const pivotable of ["agents_list", "chat_info", "oc_sessions_history"]) {
      expect(ALIAS_TARGET_ALLOWLIST.has(pivotable)).toBe(false);
    }
  });
});
