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
  it("lets an agent open a link and manage it, which is the operator's ruling", () => {
    // a sandboxed public share needs no approval, and an agent may "also suspend, resume, rotate,
    // update and close". Every one of those is an action or the ruling is not
    // built: a model reaches this tool and nothing else.
    for (const action of ["open", "open_update", "open_suspend", "open_resume", "open_rotate", "open_close"]) {
      expect(A2A_MANAGEMENT_TOOL_ACTIONS as readonly string[], action).toContain(action);
    }
  });

  it("still has no action that ENTERS a pairing code or presses the confirm click", () => {
    // An action that does not exist cannot be called by a model that has been
    // argued into trying. Since the operator's ruling of 2026-09-21 an agent
    // may show the code of a request THIS instance made (`code`) and finish the
    // import (`claim`, safe by construction under pairing wire 4); entering a
    // code stays a person's. This pin still named `code` and `claim` and had
    // been red on main since that ruling landed, unseen because no lane named
    // this file. `../contract.test.ts` pins the same rule from the pairing side.
    for (const forbidden of ["approve", "enter", "accept", "confirm", "openConfirm", "open.confirm"]) {
      expect(A2A_MANAGEMENT_TOOL_ACTIONS as readonly string[], forbidden).not.toContain(forbidden);
    }
  });

  it("prefixes every open verb, so a model cannot close a link meaning to revoke a grant", () => {
    // `close`, `revoke` and `unpublish` end three different things. The prefix
    // is what makes the wrong one unnameable rather than merely discouraged.
    for (const bare of ["suspend", "resume", "rotate", "update", "close"]) {
      expect(A2A_MANAGEMENT_TOOL_ACTIONS as readonly string[], bare).not.toContain(bare);
    }
  });
});

describe("which open methods only a person may call", () => {
  it("gates the confirm CLICK and nothing else about an open link", () => {
    // The click exists only for an instance that set
    // `a2a.open.requireConfirmation`, and the whole of what that operator asked
    // for is a click an agent cannot press.
    expect(isHumanOnlyA2aRpcMethod(A2A_RPC_METHODS.openConfirm)).toBe(true);
  });

  it("leaves opening, changing, stopping, resuming, rotating and closing to management", () => {
    // THE RULING, and the inverse case that makes the one above mean something.
    // Three of these were human-only and are not any more: "the sandboxed public
    // share must not need approval", and a limit is now the operator's choice
    // rather than the platform's imposition, so raising one is not the lever it
    // was.
    for (const method of [
      A2A_RPC_METHODS.openCreate,
      A2A_RPC_METHODS.openList,
      A2A_RPC_METHODS.openSuspend,
      A2A_RPC_METHODS.openClose,
      A2A_RPC_METHODS.openUpdate,
      A2A_RPC_METHODS.openResume,
      A2A_RPC_METHODS.openRotate,
    ]) {
      expect(isHumanOnlyA2aRpcMethod(method), method).toBe(false);
    }
  });

  it("keeps entering a pairing code gated beside it, and nothing else", () => {
    // `pairCode` and `pairClaim` left the list with the ruling of 2026-09-21
    // (`../contract.ts` says why each is safe for an agent).
    expect([...A2A_HUMAN_ONLY_RPC_METHODS].toSorted()).toEqual(
      [A2A_RPC_METHODS.pairApprove, A2A_RPC_METHODS.openConfirm].toSorted(),
    );
  });

  it("has a refusal token for every way opening can be refused", () => {
    for (const reason of ["not_sandboxed", "already_open", "not_open", "invalid_settings"]) {
      expect(A2A_OPERATOR_REFUSAL_REASONS as readonly string[], reason).toContain(reason);
    }
  });
});
