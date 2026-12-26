import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RouterReplaceConfirmFacts } from "../../gateway/server-methods/providers-router-replace.js";

const recorded = vi.hoisted(() => ({ calls: [] as Array<Record<string, unknown>> }));
vi.mock("../confirm/record.js", () => ({
  recordConfirmedCall: async (call: Record<string, unknown>) => {
    recorded.calls.push(call);
  },
}));

const { clearConfirmTokensForTest } = await import("../confirm/tokens.js");
const { connectWithRouterReplaceConfirm, RouterReplaceAnswer } = await import("./providers-router-replace.js");

const CTX = { sessionKey: "agent:main:main", runId: "run-1", agentId: "main" };
const CALL = {
  action: "connect",
  provider: "cliproxy",
  baseUrl: "http://127.0.0.1:8317",
  credentialRef: { source: "vault", provider: "player-one", id: "item-new" },
};

const PASTED_FACTS: RouterReplaceConfirmFacts = {
  provider: "cliproxy",
  existingProfileId: "cliproxy:default",
  existingBaseUrl: "http://127.0.0.1:8317",
  keyLabel: "My router key",
  isMintedKey: false,
  managementKeyLinked: false,
  syncedAccountCount: 3,
  poolNames: ["Default Pool", "Work"],
  fingerprint: "fp-router-pasted",
};

const MINTED_FACTS: RouterReplaceConfirmFacts = {
  ...PASTED_FACTS,
  keyLabel: "Arc-managed key",
  isMintedKey: true,
  fingerprint: "fp-router-minted",
};

function gateway(facts: RouterReplaceConfirmFacts = PASTED_FACTS) {
  const sent: Array<{ acknowledgeReplace?: string }> = [];
  const request = async (extra: { acknowledgeReplace?: string }) => {
    sent.push(extra);
    if (extra.acknowledgeReplace !== facts.fingerprint) {
      throw Object.assign(new Error("confirm replace"), {
        details: { routerReplaceConfirm: facts, safeToDiscardCredentialRef: true },
      });
    }
    return { profileId: "cliproxy:default", baseUrl: "http://127.0.0.1:8317/v1" };
  };
  return { request, sent };
}

async function answerOf(promise: Promise<unknown>) {
  const caught = await promise.then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(caught).toBeInstanceOf(RouterReplaceAnswer);
  return (caught as InstanceType<typeof RouterReplaceAnswer>).result;
}

function tokenOf(message: string): string {
  return /confirm: "([^"]+)"/.exec(message)?.[1] ?? "";
}

describe("providers connect: one-time confirm for replacing CLIProxyAPI (T-1212)", () => {
  beforeEach(() => {
    clearConfirmTokensForTest();
    recorded.calls = [];
  });

  it("asks once naming the existing router, key label, pools and plain places/billing loss before replacing", async () => {
    const { request, sent } = gateway(PASTED_FACTS);
    const answer = await answerOf(connectWithRouterReplaceConfirm({ request, toolParams: CALL, ctx: CTX }));
    expect(answer.error).toBe("confirm_required");
    expect(answer.message).toContain("http://127.0.0.1:8317");
    expect(answer.message).toContain("My router key");
    expect(answer.message).toContain("3 synced accounts");
    expect(answer.message).toContain("Default Pool, Work");
    expect(answer.message).toContain("loses its places and billing settings");
    expect(answer.message).not.toContain("rotate: true");
    expect(tokenOf(answer.message)).not.toBe("");
    expect(sent).toEqual([{}]);
  });

  it("says how many chats are set to the router's accounts, and names them", async () => {
    const { request } = gateway({
      ...PASTED_FACTS,
      chats: { total: 2, helpers: 1, named: [{ sessionKey: "agent:main:a", title: "Budget" }] },
    });
    const answer = await answerOf(connectWithRouterReplaceConfirm({ request, toolParams: CALL, ctx: CTX }));
    expect(answer.message).toContain("2 chats are set to them now: “Budget” and 1 started by another chat.");
  });

  it("points to connect_router rotate: true when the existing connection holds an Arc-managed key", async () => {
    const { request } = gateway(MINTED_FACTS);
    const answer = await answerOf(connectWithRouterReplaceConfirm({ request, toolParams: CALL, ctx: CTX }));
    expect(answer.error).toBe("confirm_required");
    expect(answer.message).toContain("Arc-managed key");
    expect(answer.message).toContain("rotate: true");
    expect(answer.message).toContain("loses its places and billing settings");
  });

  it("replaces with acknowledgeReplace once the confirm token and reason come back, and records the call", async () => {
    const { request, sent } = gateway(PASTED_FACTS);
    const first = await answerOf(connectWithRouterReplaceConfirm({ request, toolParams: CALL, ctx: CTX }));
    const token = tokenOf(first.message);

    const noReason = await answerOf(
      connectWithRouterReplaceConfirm({ request, toolParams: { ...CALL, confirm: token }, ctx: CTX }),
    );
    expect(noReason.error).toBe("confirm_reason_required");

    const result = await connectWithRouterReplaceConfirm({
      request,
      toolParams: { ...CALL, confirm: token, reason: "Operator approved replacing the router connection" },
      ctx: CTX,
    });
    expect(result).toEqual({ profileId: "cliproxy:default", baseUrl: "http://127.0.0.1:8317/v1" });
    expect(sent.at(-1)).toEqual({ acknowledgeReplace: "fp-router-pasted" });
    expect(recorded.calls).toHaveLength(1);
    expect(recorded.calls[0]).toMatchObject({ kind: "providers:replace-router" });
  });

  it("refuses a sandboxed caller without issuing a confirm token", async () => {
    const { request } = gateway(PASTED_FACTS);
    const answer = await answerOf(
      connectWithRouterReplaceConfirm({
        request,
        toolParams: CALL,
        ctx: { ...CTX, sandboxed: true },
      }),
    );
    expect(answer.error).toBe("sandboxed");
  });
});
