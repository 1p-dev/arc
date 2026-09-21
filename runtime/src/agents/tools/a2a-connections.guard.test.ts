/**
 * What the MODEL learns from a refused pairing, which must be nothing.
 *
 * `outbound-fetch.ts` promises a caller learns that a destination is not
 * allowed and nothing about this instance's network, and it keeps that promise
 * with one sentence for every cause. The tool then had two answers: a refused
 * address read differently from a peer that could not be reached, so a steered
 * agent could walk names one at a time and learn, for each, whether it resolves
 * to something inside -- one bit a call, with no socket opened, so none of the
 * "refused before a socket" work applies to it. The independent review named it
 * as the property the module claims and the surface gave away.
 *
 * THE TWO CASES ARE THE TEST. An address the guard refuses, and a name that
 * does not resolve, have to read identically here. The operator reads a
 * different surface and keeps the sentence that tells them what to do.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { A2A_CONNECTIONS_PATHS } from "../../a2a/contract.js";
import { startOpenTestHarness, type OpenTestHarness } from "../../a2a/open/open.test-helpers.js";
import { createA2aConnectionsTool } from "./a2a-connections.js";

const TOKEN = "t".repeat(43);
let harness: OpenTestHarness;
const tool = createA2aConnectionsTool();

async function run(args: Record<string, unknown>): Promise<string> {
  // As the runner calls it: the tool call id first, the arguments second.
  const answer = await tool.execute("call-1", args as never);
  return answer.content.map((part) => part.text).join("\n");
}

beforeEach(async () => {
  harness = await startOpenTestHarness({ prefix: "a2a-tool-guard-" });
});

afterEach(() => {
  harness.dispose();
});

describe("what `request` tells a model about an address", () => {
  it("answers a refused address and an unreachable name with the SAME words", async () => {
    // Refused by the guard, before any socket: a loopback literal from a
    // caller that is an agent by construction.
    const refused = await run({ action: "request", url: `http://127.0.0.1:9/__a2a__/share/${TOKEN}` });
    // Reached the network and failed: a name that does not resolve. Its detail
    // would otherwise carry the resolver's own words, and for a name that DOES
    // resolve it carries `connect ECONNREFUSED <ip>:<port>`.
    const unreachable = await run({
      action: "request",
      url: `https://no-such-host-for-a2a.invalid/__a2a__/share/${TOKEN}`,
    });
    expect(refused).toBe(unreachable);
    // And the one sentence says nothing about an address, a range or a reason.
    for (const leak of ["127.0.0.1", "loopback", "private", "internal", "network of this machine", "ECONNREFUSED"]) {
      expect(refused.toLowerCase(), leak).not.toContain(leak.toLowerCase());
    }
    // It still routes the model: the one thing it may usefully do is ask the
    // person, which is a refusal doing its job rather than a dead end.
    // ...at the tab where a person pastes a link, by its real address.
    expect(refused).toContain(A2A_CONNECTIONS_PATHS.sharedWithYou);
  }, 30_000);

  it("keeps an answer that is about the ARGUMENT rather than the network", async () => {
    // The control: collapsing every refusal would be its own defect. A string
    // that is not a share link at all is the model's mistake, it tells it
    // nothing about the network, and it must stay readable.
    expect(await run({ action: "request", url: "not a share link" })).toContain("bad_url");
  });
});

describe("how the runner calls this tool", () => {
  it("takes the tool call id first and the arguments second, like every other tool", async () => {
    // The defect this pins: declared `execute(args)`, the tool read its action
    // off the call id and answered "Unknown action" to everything a real agent
    // asked, while tests that passed the arguments first stayed green.
    const listed = await tool.execute("call-2", { action: "list" } as never);
    const words = listed.content.map((part) => part.text).join("\n");
    expect(words).not.toContain("Unknown action");
    expect(tool.execute.length).toBe(2);
  });

  it("still says so when the action really is unknown", async () => {
    const answer = await tool.execute("call-3", { action: "nonsense" } as never);
    expect(answer.content.map((part) => part.text).join("\n")).toContain("Unknown action");
  });
});
