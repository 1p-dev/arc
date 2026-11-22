import { afterEach, describe, expect, it } from "vitest";
import { harnessDefinition } from "../../canon/harnesses/index.js";
import { closePlayerOneDb, getPlayerOneDb } from "../../player-one-db/database.js";
import { readHarnessAgentIds, registeredExecutionKind, rosterHarnessOf } from "./execution-kind.js";
import { defaultAgentHarnessRow, setAgentHarness } from "./store.js";

/**
 * A harness agent is `acp` in the roster because its row says so; a row never
 * makes a remote agent, or one of a kind this build cannot read, local.
 */

afterEach(() => {
  closePlayerOneDb();
});

describe("a registration's execution kind with its harness row", () => {
  it("is acp for a harness agent whose registration declares the local kind", () => {
    expect(registeredExecutionKind(undefined, true)).toBe("acp");
    expect(registeredExecutionKind({ type: "embedded" }, true)).toBe("acp");
    expect(registeredExecutionKind(undefined, false)).toBe("embedded");
  });

  it("keeps what any other registration declares", () => {
    expect(registeredExecutionKind({ type: "a2a" }, true)).toBe("a2a");
    expect(registeredExecutionKind({ type: "acp" }, false)).toBe("acp");
    expect(registeredExecutionKind({ type: "warp-drive" }, true)).toBeNull();
  });

  it("lists every harness agent, and none while the rows cannot be read", async () => {
    await setAgentHarness(defaultAgentHarnessRow("robin", "claude"));
    await setAgentHarness(defaultAgentHarnessRow("Quill", "codex"));
    expect([...readHarnessAgentIds()].toSorted()).toEqual(["quill", "robin"]);
    getPlayerOneDb().exec("DROP TABLE agent_harness");
    expect(readHarnessAgentIds().size).toBe(0);
  });
});

describe("the roster's harness block", () => {
  it("carries the harness's name and mark from its definition, so no page keeps a table of harnesses", () => {
    const claude = rosterHarnessOf(defaultAgentHarnessRow("robin", "claude"));
    const kimi = rosterHarnessOf(defaultAgentHarnessRow("kite", "kimi"));

    expect(claude).toMatchObject({
      id: "claude",
      displayName: "Claude Code",
      logo: "/harness-logos/claude.svg",
      avatarTint: harnessDefinition("claude").avatarTint,
    });
    expect(kimi).toMatchObject({ id: "kimi", displayName: "Kimi Code" });
  });

  it("says a harness with no mark has none, and names one Arc does not define by its id", () => {
    const opencode = rosterHarnessOf(defaultAgentHarnessRow("oak", "opencode"));
    const future = rosterHarnessOf({ ...defaultAgentHarnessRow("fox", "claude"), harness: "futurecode" as never });

    expect(opencode).not.toHaveProperty("logo");
    // No mark, so no tint to draw one on.
    expect(opencode).not.toHaveProperty("avatarTint");
    expect(future).toMatchObject({ id: "futurecode", displayName: "futurecode", seeded: false });
    expect(future).not.toHaveProperty("logo");
  });

  it("marks the two seeded agents on their own harnesses, and no other agent, whatever its id", () => {
    expect(rosterHarnessOf(defaultAgentHarnessRow("claude", "claude")).seeded).toBe(true);
    expect(rosterHarnessOf(defaultAgentHarnessRow("codex", "codex")).seeded).toBe(true);
    // An agent a person made, and one that took a seeded id on another harness.
    expect(rosterHarnessOf(defaultAgentHarnessRow("robin", "claude")).seeded).toBe(false);
    expect(rosterHarnessOf(defaultAgentHarnessRow("claude", "codex")).seeded).toBe(false);
  });
});
