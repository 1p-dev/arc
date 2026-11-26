// The sentence a no-node refusal ends with. The rule it has to keep: never
// present a pairing stamp as a disconnect time, and never tell the agent to
// retry something only a person can fix.

import { describe, expect, it } from "vitest";
import type { NodeListNode } from "./node-list-types.js";
import { describeOfflineNode, describeOfflineNodes, formatNodeSeenAt } from "./node-offline-note.js";

const AT = Date.UTC(2026, 8, 7, 0, 31, 12);

function offline(over: Partial<NodeListNode> = {}): NodeListNode {
  return { nodeId: "host.example.com", displayName: "host.example.com", connected: false, ...over };
}

describe("describeOfflineNode", () => {
  it("names the computer and the moment the gateway watched it go", () => {
    expect(describeOfflineNode(offline({ disconnectedAtMs: AT }))).toBe(
      "host.example.com is paired but disconnected since 2026-09-07T00:31Z",
    );
  });

  it("falls back to last seen when only the pairing stamps are known", () => {
    // The pairing stamps are written when a computer ARRIVES, so a machine
    // that connected this morning and dropped a minute ago answers with this
    // morning. Calling that a disconnect time would be a lie the user acts on.
    expect(describeOfflineNode(offline({ lastSeenMs: AT }))).toBe(
      "host.example.com is paired but disconnected, last seen 2026-09-07T00:31Z",
    );
  });

  it("says only what it knows when there is no stamp at all", () => {
    expect(describeOfflineNode(offline())).toBe("host.example.com is paired but disconnected");
  });

  it("prefers the shown label over the machine's raw displayName", () => {
    expect(describeOfflineNode(offline({ displayName: "devbox", label: "devbox (2)", disconnectedAtMs: AT }))).toBe(
      "devbox (2) is paired but disconnected since 2026-09-07T00:31Z",
    );
  });

  it("falls back to the node id when the pairing carries no name", () => {
    expect(describeOfflineNode({ nodeId: "n-1", connected: false })).toBe("n-1 is paired but disconnected");
  });
});

describe("describeOfflineNodes", () => {
  it("ends the refusal with what to do, which is not to retry", () => {
    const text = describeOfflineNodes([offline({ disconnectedAtMs: AT })]);
    expect(text).toBe(
      "host.example.com is paired but disconnected since 2026-09-07T00:31Z. " +
        "Ask the user to open Sidekick on it rather than retrying.",
    );
  });

  it("is empty when every paired computer is connected", () => {
    expect(describeOfflineNodes([{ nodeId: "n-1", connected: true }])).toBe("");
    expect(describeOfflineNodes([])).toBe("");
  });

  it("puts the most recently seen computer first", () => {
    const text = describeOfflineNodes([
      offline({ nodeId: "old", displayName: "OLD-PC", lastSeenMs: AT - 86_400_000 }),
      offline({ disconnectedAtMs: AT }),
    ]);
    expect(text.indexOf("host.example.com")).toBeLessThan(text.indexOf("OLD-PC"));
  });
});

describe("formatNodeSeenAt", () => {
  it("renders a minute of UTC and refuses anything that is not a stamp", () => {
    expect(formatNodeSeenAt(AT)).toBe("2026-09-07T00:31Z");
    expect(formatNodeSeenAt(undefined)).toBeUndefined();
    expect(formatNodeSeenAt(0)).toBeUndefined();
    expect(formatNodeSeenAt(Number.NaN)).toBeUndefined();
  });
});
