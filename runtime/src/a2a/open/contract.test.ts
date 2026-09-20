/**
 * What an agent can and cannot NAME, which is the half of the human-only rule
 * that is not a check inside a handler.
 *
 * The pairing family's own comment states the principle: the tool "has no action
 * that reads a code and no action that confirms one, and that is a property of
 * the ARGUMENT UNION rather than a check inside the handler: an action that does
 * not exist cannot be called by a model that has been argued into trying". The
 * second admission class takes exactly the same shape, so the assertion is
 * against the union and never against a handler's behaviour.
 */

import { describe, expect, it } from "vitest";
import {
  A2A_HUMAN_ONLY_RPC_METHODS,
  A2A_MANAGEMENT_TOOL_ACTIONS,
  A2A_OPERATOR_REFUSAL_REASONS,
  A2A_RPC_METHODS,
  isHumanOnlyA2aRpcMethod,
} from "../contract.js";

describe("the management tool's action union", () => {
  it("has one action for opening and none that confirms", () => {
    expect(A2A_MANAGEMENT_TOOL_ACTIONS).toContain("open");
    // An action that does not exist cannot be called by a model that has been
    // argued into trying. This is the whole enforcement.
    for (const forbidden of ["confirm", "openConfirm", "open.confirm", "resume", "rotate", "update", "code", "approve"]) {
      expect(A2A_MANAGEMENT_TOOL_ACTIONS as readonly string[], forbidden).not.toContain(forbidden);
    }
  });

  it("names no action that could hand an address back", () => {
    // The credential leaves the runtime in two RPC results and nowhere else. A
    // tool action that returned it would put it in a transcript, which is a
    // model path, and that is the rule `docs/access.md` sets for the pairing
    // code and this credential is strictly stronger.
    expect(A2A_MANAGEMENT_TOOL_ACTIONS as readonly string[]).not.toContain("link");
    expect(A2A_MANAGEMENT_TOOL_ACTIONS as readonly string[]).not.toContain("token");
  });
});

describe("which open methods only a person may call", () => {
  it("gates the four that admit the public or raise what it may spend", () => {
    for (const method of [
      A2A_RPC_METHODS.openConfirm,
      A2A_RPC_METHODS.openUpdate,
      A2A_RPC_METHODS.openResume,
      A2A_RPC_METHODS.openRotate,
    ]) {
      expect(isHumanOnlyA2aRpcMethod(method), method).toBe(true);
    }
  });

  it("leaves the four that narrow or end access to management", () => {
    // The inverse, and it matters: an agent must be able to prepare one and to
    // stop one. A rule that gated everything would make the suspend switch
    // wait for a person at the moment it is most needed.
    for (const method of [
      A2A_RPC_METHODS.openPrepare,
      A2A_RPC_METHODS.openList,
      A2A_RPC_METHODS.openSuspend,
      A2A_RPC_METHODS.openClose,
    ]) {
      expect(isHumanOnlyA2aRpcMethod(method), method).toBe(false);
    }
  });

  it("keeps the three pairing methods gated beside them", () => {
    expect([...A2A_HUMAN_ONLY_RPC_METHODS].toSorted()).toEqual(
      [
        A2A_RPC_METHODS.pairCode,
        A2A_RPC_METHODS.pairApprove,
        A2A_RPC_METHODS.pairClaim,
        A2A_RPC_METHODS.openConfirm,
        A2A_RPC_METHODS.openUpdate,
        A2A_RPC_METHODS.openResume,
        A2A_RPC_METHODS.openRotate,
      ].toSorted(),
    );
  });

  it("has a refusal token for every way opening can be refused", () => {
    for (const reason of ["not_sandboxed", "already_open", "not_open", "invalid_settings"]) {
      expect(A2A_OPERATOR_REFUSAL_REASONS as readonly string[], reason).toContain(reason);
    }
  });
});
