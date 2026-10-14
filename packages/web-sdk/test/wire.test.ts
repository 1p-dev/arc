import { Role, SendMessageRequest, TaskState } from "@a2a-js/sdk";
import { describe, expect, it } from "vitest";
import { mintVisitorId } from "../src/visitor.js";
import { buildSendRequest, ROLE_USER, taskStateName } from "../src/wire.js";

describe("the numbers wire.ts carries instead of the SDK's enums", () => {
  it("names the user role as the SDK does", () => {
    expect(ROLE_USER).toBe(Role.ROLE_USER);
  });

  it("names every task state as the SDK's enum does", () => {
    for (const [name, value] of Object.entries(TaskState)) {
      if (typeof value !== "number" || value <= 0) continue;
      // TASK_STATE_INPUT_REQUIRED -> input-required
      const expected = name.replace(/^TASK_STATE_/, "").toLowerCase().replace(/_/g, "-");
      expect(taskStateName(value), name).toBe(expected);
    }
    expect(taskStateName(0)).toBe("unknown");
    expect(taskStateName(undefined)).toBe("unknown");
  });
});

describe("the request", () => {
  it("serialises through the SDK's own codec to the wire the route reads", () => {
    const json = SendMessageRequest.toJSON(
      buildSendRequest({ text: "Hi", caller: "person", contextId: "abc", visitorId: "v".repeat(22) }),
    ) as { message: Record<string, unknown> };
    expect(json.message).toMatchObject({
      role: "ROLE_USER",
      contextId: "abc",
      parts: [{ text: "Hi" }],
      metadata: { "player-one.caller": { kind: "person" }, "player-one.visitor": { id: "v".repeat(22) } },
    });
    expect(json.message.taskId).toBeUndefined();
  });
});

describe("the visitor id", () => {
  it("is 128 random bits in base64url", () => {
    const id = mintVisitorId();
    expect(id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    const bytes = Uint8Array.from(atob(id.replace(/-/g, "+").replace(/_/g, "/") + "=="), (c) => c.charCodeAt(0));
    expect(bytes).toHaveLength(16);
  });
});
