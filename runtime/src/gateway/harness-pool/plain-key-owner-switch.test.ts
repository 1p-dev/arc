/**
 * End-to-end owner switch for plain protocol-proxy (`completions`) API keys (T-1208).
 *
 * Uses the real 1p.db key store (`api-keys-store.ts`), the single turn-context
 * seam (`proxyRequestTurnUseContext` / `unheldKeyTurnContext`), the account-use
 * refusal seam (`accountUseRefusal` / `accountUseRefusalMessage`), and #1081's
 * outside-turn dispatch gate (`checkOutsideTurnToolCall`) together.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  accountUseRefusal,
  accountUseRefusalMessage,
  type AccountUseStore,
} from "../../agents/auth-profiles/account-use-refusal.js";
import {
  checkOutsideTurnToolCall,
  OUTSIDE_TURN_ERROR_CODE,
  OUTSIDE_TURN_REFUSAL_MESSAGE,
} from "../../agents/tools/policy/outside-turn-gate.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { createApiKey, revokeApiKey, setApiKeyOwner } from "../api-keys-store.js";
import { INSIDE_TURN_USE_CONTEXT, proxyRequestTurnUseContext, unheldKeyTurnContext } from "./key-turn-context.js";

const OUTSIDE = { unattended: false, outside: true };

/** An account kept off for other people's use (like the Done Gate on mai). */
function accountOffForOthers(): AccountUseStore {
  return {
    profiles: {
      "anthropic:owner-sub": {
        type: "oauth",
        provider: "anthropic",
        email: "owner@example.com",
      },
    },
    accountUse: {
      "anthropic:owner-sub": {
        others: { allowed: false, by: "operator", at: 1_700_000_000_000 },
      },
    },
  };
}

let dir = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "plain-key-owner-switch-"));
  setPlayerOneDbPathForTests(join(dir, "1p.db"));
});

afterEach(() => {
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  rmSync(dir, { recursive: true, force: true });
});

describe("plain completions API key owner switch (T-1208)", () => {
  it("defaults off: outside for account-use and #1081's gate with reason-only refusal text", () => {
    const { record } = createApiKey({ name: "script" });
    expect(record.scopes).toEqual(["completions"]);

    const turnContext = proxyRequestTurnUseContext(record.id);
    expect(turnContext).toEqual(OUTSIDE);

    const store = accountOffForOthers();
    const refusal = accountUseRefusal(store, "anthropic:owner-sub", turnContext);
    expect(refusal).toBe("not_for_others");
    const accountSentence = accountUseRefusalMessage(store, "anthropic:owner-sub", refusal!, turnContext);
    expect(accountSentence).toBe("This isn't used for other people's chats.");
    expect(accountSentence).not.toContain("owner@example.com");
    expect(accountSentence).not.toContain("anthropic");

    // #1081 outside-turn gate refuses with its exact reason-only message.
    expect(
      checkOutsideTurnToolCall({
        toolName: "exec",
        useContext: turnContext,
      }),
    ).toEqual({
      allowed: false,
      code: OUTSIDE_TURN_ERROR_CODE,
      reason: OUTSIDE_TURN_REFUSAL_MESSAGE,
    });
  });

  it("carries the owner flag when turned on, and turning it off takes effect on the very next call", () => {
    const { record } = createApiKey({ name: "owner script" });
    const store = accountOffForOthers();

    // Off initially -> refused.
    expect(proxyRequestTurnUseContext(record.id)).toEqual(OUTSIDE);
    expect(accountUseRefusal(store, "anthropic:owner-sub", proxyRequestTurnUseContext(record.id))).toBe(
      "not_for_others",
    );

    // Operator turns Owner on -> served immediately on the next call.
    expect(setApiKeyOwner(record.id, true).ok).toBe(true);
    const onContext = proxyRequestTurnUseContext(record.id);
    expect(onContext).toEqual(INSIDE_TURN_USE_CONTEXT);
    expect(accountUseRefusal(store, "anthropic:owner-sub", onContext)).toBeUndefined();
    expect(checkOutsideTurnToolCall({ toolName: "exec", useContext: onContext })).toEqual({ allowed: true });

    // Operator turns Owner off -> takes effect on the very next call with no cache or restart.
    expect(setApiKeyOwner(record.id, false).ok).toBe(true);
    const nextContext = proxyRequestTurnUseContext(record.id);
    expect(nextContext).toEqual(OUTSIDE);
    expect(accountUseRefusal(store, "anthropic:owner-sub", nextContext)).toBe("not_for_others");
    expect(accountUseRefusalMessage(store, "anthropic:owner-sub", "not_for_others", nextContext)).toBe(
      "This isn't used for other people's chats.",
    );
    expect(checkOutsideTurnToolCall({ toolName: "exec", useContext: nextContext })).toEqual({
      allowed: false,
      code: OUTSIDE_TURN_ERROR_CODE,
      reason: OUTSIDE_TURN_REFUSAL_MESSAGE,
    });
  });

  it("drops the owner flag immediately when a key created with completions.owner is revoked", () => {
    const { record } = createApiKey({ name: "temp owner", scopes: ["completions", "completions.owner"] });
    expect(unheldKeyTurnContext(record.id)).toEqual(INSIDE_TURN_USE_CONTEXT);

    expect(revokeApiKey(record.id)).toBe(true);
    expect(unheldKeyTurnContext(record.id)).toEqual(OUTSIDE);
  });
});
