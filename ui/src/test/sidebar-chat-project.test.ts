/**
 * The sidebar chat must open in the Default project from every launcher, and
 * the guarantee must not break what already works — so the policy is additive:
 * it acts only on a session that does not exist yet, and every failure leaves
 * the panel opening exactly as before.
 */

import { describe, expect, it, vi } from "vitest";
import { DEFAULT_PROJECT_ID } from "@/monitors/projects";
import { ensureSidebarChatInDefaultProject } from "@/site-assist/sidebarChatProject";

const KEY = "agent:main:aa:f3f07163-c727-427d-9019-7e6f8c808042";

describe("sidebar chat project", () => {
  it("puts a brand-new sidebar chat in Default", async () => {
    const assign = vi.fn(async () => undefined);
    const outcome = await ensureSidebarChatInDefaultProject(
      { loadEntry: async () => null, assign },
      KEY,
    );
    expect(outcome).toBe("assigned");
    expect(assign).toHaveBeenCalledWith(KEY, DEFAULT_PROJECT_ID);
    expect(DEFAULT_PROJECT_ID).toBe("00000000-0000-0000-0000-000000000000");
  });

  it("never re-stamps a chat that already exists", async () => {
    // Reopening must resume the conversation as it was, and an operator who
    // deliberately moved this chat outranks the default.
    const assign = vi.fn(async () => undefined);
    const outcome = await ensureSidebarChatInDefaultProject(
      { loadEntry: async () => ({ sessionKey: KEY, projectId: "some-other-project" }), assign },
      KEY,
    );
    expect(outcome).toBe("existing");
    expect(assign).not.toHaveBeenCalled();
  });

  it("does not guess when the lookup fails", async () => {
    // Assigning blind here could stamp Default over a chat someone moved.
    const assign = vi.fn(async () => undefined);
    const outcome = await ensureSidebarChatInDefaultProject(
      {
        loadEntry: async () => {
          throw new Error("gateway unreachable");
        },
        assign,
      },
      KEY,
    );
    expect(outcome).toBe("failed");
    expect(assign).not.toHaveBeenCalled();
  });

  it("never blocks the panel when the assignment fails", async () => {
    // The column default still puts a new row in Default, so a failure here
    // costs the explicitness, not the behaviour.
    await expect(
      ensureSidebarChatInDefaultProject(
        {
          loadEntry: async () => null,
          assign: async () => {
            throw new Error("assign failed");
          },
        },
        KEY,
      ),
    ).resolves.toBe("failed");
  });

  it("does nothing without a session key", async () => {
    const loadEntry = vi.fn(async () => null);
    const assign = vi.fn(async () => undefined);
    expect(await ensureSidebarChatInDefaultProject({ loadEntry, assign }, "   ")).toBe("failed");
    expect(loadEntry).not.toHaveBeenCalled();
    expect(assign).not.toHaveBeenCalled();
  });
});
