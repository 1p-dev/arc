import { describe, expect, it, vi } from "vitest";
import {
  SPAWN_TITLE_SOURCE,
  spawnChatDescription,
  spawnChatTitle,
  trimAtWordBoundary,
  writeSpawnChatTitle,
} from "./spawn-chat-identity.js";

describe("spawnChatTitle", () => {
  it("takes the spawner's title when it gave one", () => {
    expect(spawnChatTitle({ title: "  Working on UI  ", task: "Rewrite the settings page" })).toBe("Working on UI");
  });

  it("falls back to the first line of the task, so a helper chat is never untitled", () => {
    expect(spawnChatTitle({ task: "Rewrite the settings page\nThen run the tests." })).toBe(
      "Rewrite the settings page",
    );
  });

  it("passes over the runtime's own markers when falling back to the task", () => {
    const task = '[[oc:worker-task-init]] {"taskId":"t1","jobId":"j1"}\n\nWrite one haiku about rain.';
    expect(spawnChatTitle({ task })).toBe("Write one haiku about rain.");
    expect(spawnChatTitle({ task: '[[oc:worker-task-init]] {"taskId":"t1"}' })).toBeUndefined();
  });

  it("trims a long title at a word boundary rather than mid-word", () => {
    const title = spawnChatTitle({
      title: "Working on the settings page redesign and the sidebar rework",
    });
    expect(title).toBe("Working on the settings page redesign and the");
    expect(title!.length).toBeLessThanOrEqual(48);
  });

  it("cuts one long word where it runs out", () => {
    expect(trimAtWordBoundary("a".repeat(60), 48)).toHaveLength(48);
  });

  it("has no title for a spawn with neither a title nor a task", () => {
    expect(spawnChatTitle({ title: "   ", task: "" })).toBeUndefined();
  });
});

describe("spawnChatDescription", () => {
  it("keeps one trimmed sentence", () => {
    expect(spawnChatDescription("  Rebuilding the settings page.  ")).toBe("Rebuilding the settings page.");
  });

  it("trims a long description at a word boundary", () => {
    const description = spawnChatDescription(`${"word ".repeat(60)}end`);
    expect(description!.length).toBeLessThanOrEqual(200);
    expect(description!.endsWith("word")).toBe(true);
  });

  it("is absent for a chat nobody described", () => {
    expect(spawnChatDescription(undefined)).toBeUndefined();
    expect(spawnChatDescription("  ")).toBeUndefined();
  });
});

describe("writeSpawnChatTitle", () => {
  it("writes through the title authority with a provenance no machine writer replaces", async () => {
    const callGateway = vi.fn().mockResolvedValue({ changed: true });
    await writeSpawnChatTitle({ sessionKey: "agent:main:subagent:a", title: "Working on UI", callGateway });
    expect(callGateway).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "sessions.title.set",
        params: { sessionKey: "agent:main:subagent:a", title: "Working on UI", source: SPAWN_TITLE_SOURCE },
      }),
    );
  });

  it("does not call the gateway when there is no title", async () => {
    const callGateway = vi.fn();
    await writeSpawnChatTitle({ sessionKey: "agent:main:subagent:a", title: undefined, callGateway });
    expect(callGateway).not.toHaveBeenCalled();
  });

  it("reports a failed write instead of throwing: a title is not a spawn to unwind", async () => {
    const callGateway = vi.fn().mockRejectedValue(new Error("gateway down"));
    const onError = vi.fn();
    await expect(
      writeSpawnChatTitle({ sessionKey: "agent:main:subagent:a", title: "Working on UI", callGateway, onError }),
    ).resolves.toBeUndefined();
    expect(onError).toHaveBeenCalledWith("gateway down");
  });
});
