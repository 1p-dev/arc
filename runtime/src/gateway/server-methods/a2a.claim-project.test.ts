/**
 * The project a person imports an agent into, through the RPC the Connections
 * page calls.
 *
 * The operator's report of 2026-09-23: an agent imported from inside their own
 * project turned up in the default one, because nothing between the page and
 * the registration knew which project the person was in. The page now sends it
 * (`a2a.pair.claim { requestId, projectId }`) and the claim files the agent
 * there; `outgoing.test.ts` proves the filing against a real owner. This file
 * proves the half in between: the handler hands the project to the claim, and
 * a project the caller may not use is refused before anything is asked.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createA2aTestEnvironment, type A2aTestEnvironment } from "../../a2a/a2a.test-helpers.js";
import { A2A_RPC_METHODS } from "../../a2a/contract.js";
import { listA2aImportedAgents } from "../../a2a/store/grants.js";
import { createProject } from "../../projects/store.js";
import { GATEWAY_CLIENT_MODES } from "../protocol/client-info.js";
import { A2aPairClaimParamsSchema } from "../protocol/schema/a2a.js";
import { a2aHandlers } from "./a2a.js";

const claimed = vi.hoisted(() => ({ inputs: [] as Array<Record<string, unknown>> }));

vi.mock("../../a2a/pairing/outgoing.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../a2a/pairing/outgoing.js")>();
  return {
    ...original,
    claimOutgoingPairingRequest: async (input: Parameters<typeof original.claimOutgoingPairingRequest>[0]) => {
      claimed.inputs.push(input as unknown as Record<string, unknown>);
      return original.claimOutgoingPairingRequest(input);
    },
  };
});

let env: A2aTestEnvironment;

beforeEach(() => {
  env = createA2aTestEnvironment("a2a-claim-project-");
  claimed.inputs.length = 0;
});

afterEach(() => {
  env.dispose();
});

async function claim(params: Record<string, unknown>) {
  const respond = vi.fn();
  await a2aHandlers[A2A_RPC_METHODS.pairClaim]?.({
    params,
    respond,
    client: {
      connect: {
        role: "operator",
        scopes: ["operator.pairing", "operator.admin"],
        client: { mode: GATEWAY_CLIENT_MODES.UI },
      },
    },
  } as never);
  const [ok, , error] = respond.mock.calls[0] ?? [];
  return { ok: ok === true, reason: ok === false ? error?.details?.reason : undefined };
}

describe("a2a.pair.claim and the person's project", () => {
  it("hands the project the page sent to the claim", async () => {
    const project = createProject({ name: "Acme" });
    await claim({ requestId: "req-1", projectId: project.id });
    expect(claimed.inputs[0]).toMatchObject({ requestId: "req-1", projectId: project.id });
  });

  it("hands no project when the page sent none, so the default project takes it as before", async () => {
    await claim({ requestId: "req-1" });
    expect(claimed.inputs[0]).toMatchObject({ requestId: "req-1" });
    expect(claimed.inputs[0]).not.toHaveProperty("projectId");
  });

  it("refuses a project this instance does not have, before asking anybody, and imports nothing", async () => {
    const said = await claim({ requestId: "req-1", projectId: "no-such-project" });
    expect(said).toEqual({ ok: false, reason: "unknown_project" });
    expect(listA2aImportedAgents()).toHaveLength(0);
  });

  it("takes the project in its published parameters, and nothing else new", () => {
    expect(Object.keys(A2aPairClaimParamsSchema.properties).toSorted()).toEqual(["projectId", "requestId"]);
    expect(A2aPairClaimParamsSchema.required).toEqual(["requestId"]);
  });
});
