import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type A2aTestEnvironment, createA2aTestEnvironment } from "../a2a.test-helpers.js";
import { findA2aPublishedAgent, listA2aPublishedAgents, upsertA2aPublishedAgent } from "./publications.js";

/**
 * A publication is namespaced by the peer that hosts it.
 *
 * The case that bites is `keeps the same host agent id on two peers apart`:
 * drop the host peer from the key and two instances that both publish a
 * "researcher" collapse into one row, which is the name collision
 * `docs/access.md` names as a thing that must not happen.
 */

let env: A2aTestEnvironment;

beforeEach(() => {
  env = createA2aTestEnvironment("a2a-publications-");
});

afterEach(() => {
  env.dispose();
});

describe("published agents", () => {
  // THE ONE THAT BITES.
  it("keeps the same host agent id on two peers apart", async () => {
    const theirs = await upsertA2aPublishedAgent({ hostPeerId: "peer-a", hostAgentId: "researcher" });
    const others = await upsertA2aPublishedAgent({ hostPeerId: "peer-b", hostAgentId: "researcher" });
    expect(others.publicationId).not.toBe(theirs.publicationId);
    expect(findA2aPublishedAgent("peer-a", "researcher")?.publicationId).toBe(theirs.publicationId);
    expect(findA2aPublishedAgent("peer-b", "researcher")?.publicationId).toBe(others.publicationId);
  });

  it("returns the same row for the same host and agent", async () => {
    const first = await upsertA2aPublishedAgent({ hostPeerId: "peer-a", hostAgentId: "researcher" });
    const again = await upsertA2aPublishedAgent({ hostPeerId: "peer-a", hostAgentId: "researcher" });
    expect(again.publicationId).toBe(first.publicationId);
  });

  it("refreshes the card and the name without changing identity", async () => {
    // A profile refresh is exactly this: new metadata, same publication.
    const first = await upsertA2aPublishedAgent({
      hostPeerId: "peer-a",
      hostAgentId: "researcher",
      displayName: "Rae",
      cardUrl: "https://a.example/.well-known/agent-card.json",
    });
    const refreshed = await upsertA2aPublishedAgent({
      hostPeerId: "peer-a",
      hostAgentId: "researcher",
      displayName: "Rae the second",
      cardUrl: "https://a.example/v2/agent-card.json",
    });
    expect(refreshed.publicationId).toBe(first.publicationId);
    expect(refreshed.displayName).toBe("Rae the second");
    expect(refreshed.cardUrl).toBe("https://a.example/v2/agent-card.json");
    expect(listA2aPublishedAgents("peer-a")).toHaveLength(1);
  });

  it("keeps metadata a refresh did not mention", async () => {
    await upsertA2aPublishedAgent({ hostPeerId: "peer-a", hostAgentId: "researcher", displayName: "Rae" });
    const refreshed = await upsertA2aPublishedAgent({ hostPeerId: "peer-a", hostAgentId: "researcher" });
    expect(refreshed.displayName).toBe("Rae");
  });

  it("lists one host's publications, and all of them", async () => {
    await upsertA2aPublishedAgent({ hostPeerId: "peer-a", hostAgentId: "researcher" });
    await upsertA2aPublishedAgent({ hostPeerId: "peer-a", hostAgentId: "planner" });
    await upsertA2aPublishedAgent({ hostPeerId: "peer-b", hostAgentId: "researcher" });
    expect(listA2aPublishedAgents("peer-a")).toHaveLength(2);
    expect(listA2aPublishedAgents()).toHaveLength(3);
  });

  it("survives a restart", async () => {
    const created = await upsertA2aPublishedAgent({ hostPeerId: "peer-a", hostAgentId: "researcher" });
    env.restart();
    expect(findA2aPublishedAgent("peer-a", "researcher")?.publicationId).toBe(created.publicationId);
  });
});
