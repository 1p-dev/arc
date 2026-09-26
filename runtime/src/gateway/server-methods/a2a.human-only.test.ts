/**
 * The methods only a person may call, and the one place that says so.
 *
 * ENTERING a pairing code (`a2a.pair.approve`). Showing the code of a request
 * this instance made and finishing an import left the list on the operator's
 * ruling of 2026-09-21, and the last case here pins that they are no longer
 * stopped at this gate. The open confirmation click left with the click itself
 * on 2026-09-26.
 *
 * `A2A_HUMAN_ONLY_RPC_METHODS` says it exists so the tool, the handlers and
 * their tests compare against one list. It had no production caller until
 * chunk D: the tool relied on its action union and the handlers on the pairing
 * functions, so a fifteenth method that touched a code would have been caught
 * by a reviewer and by nothing else.
 *
 * WHAT THIS IS WORTH. `client.mode` is self-declared, so the gate raises the
 * bar and is not a boundary -- `easy gateway call` is unvalidated and carries
 * the CLI's default operator scopes, so an agent with approved host exec can
 * declare any mode it likes. The same is true of `device.pair.approve` today.
 * The test pins the shape of the rule, not a claim that it cannot be walked
 * around.
 */

import { describe, expect, it, vi } from "vitest";
import { A2A_HUMAN_ONLY_RPC_METHODS, A2A_RPC_METHODS } from "../../a2a/contract.js";
import { GATEWAY_CLIENT_MODES } from "../protocol/client-info.js";
import { a2aHandlers } from "./a2a.js";

type Respond = ReturnType<typeof vi.fn>;

function callWithMode(method: string, mode?: string): { respond: Respond } {
  const respond = vi.fn();
  const handler = a2aHandlers[method];
  expect(handler, `${method} has no handler`).toBeTruthy();
  void handler?.({
    params: { requestId: "r1", code: "ABCDE-12345" },
    respond,
    client: mode ? { connect: { role: "operator", scopes: ["operator.pairing"], client: { mode } } } : null,
  } as never);
  return { respond };
}

function refusalOf(respond: Respond): { code?: string; reason?: string } {
  const [ok, , error] = respond.mock.calls[0] ?? [];
  return { code: ok === false ? error?.code : undefined, reason: error?.details?.reason };
}

describe("the human-only pairing methods", () => {
  it("refuses a CLI-mode connection", () => {
    for (const method of A2A_HUMAN_ONLY_RPC_METHODS) {
      const { respond } = callWithMode(method, GATEWAY_CLIENT_MODES.CLI);
      expect(refusalOf(respond).reason, `${method} answered a CLI connection`).toBe("human_confirmation_required");
    }
  });

  it("refuses a backend-mode connection", () => {
    for (const method of A2A_HUMAN_ONLY_RPC_METHODS) {
      const { respond } = callWithMode(method, GATEWAY_CLIENT_MODES.BACKEND);
      expect(refusalOf(respond).reason, `${method} answered a backend connection`).toBe("human_confirmation_required");
    }
  });

  it("lets a UI connection through to the pairing functions", () => {
    // The control: without it every case above would pass on a gate that
    // refuses everybody. It reaches the real function and is refused there for
    // a request that does not exist, which is a different refusal.
    for (const method of A2A_HUMAN_ONLY_RPC_METHODS) {
      const { respond } = callWithMode(method, GATEWAY_CLIENT_MODES.UI);
      expect(refusalOf(respond).reason, `${method} was stopped at the gate`).not.toBe("human_confirmation_required");
    }
  });

  it("gates exactly the methods the contract names", () => {
    // A management method must NOT be gated: an agent may prepare and revoke a
    // connection under its operator's authority, and only entering a code is a
    // person's.
    const { respond } = callWithMode(A2A_RPC_METHODS.peerList, GATEWAY_CLIENT_MODES.CLI);
    expect(refusalOf(respond).reason).not.toBe("human_confirmation_required");
  });

  it("gates entering a code, and no longer showing one or finishing an import", () => {
    expect(A2A_HUMAN_ONLY_RPC_METHODS).toContain(A2A_RPC_METHODS.pairApprove);
    for (const method of [A2A_RPC_METHODS.pairCode, A2A_RPC_METHODS.pairClaim]) {
      expect(A2A_HUMAN_ONLY_RPC_METHODS).not.toContain(method);
    }
    // `pairCode` is synchronous, so its answer is already in: a request that
    // does not exist, from the function, not a refusal from the gate.
    const { respond } = callWithMode(A2A_RPC_METHODS.pairCode, GATEWAY_CLIENT_MODES.CLI);
    expect(refusalOf(respond).reason).toBe("unknown_request");
  });
});
