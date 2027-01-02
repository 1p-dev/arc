import { describe, expect, it, vi } from "vitest";
import "./test-helpers/fast-coding-tools.js";
import type { PlayerOneConfig } from "../config/config.js";
import { createPlayerOneCodingTools } from "./pi-tools.js";
import { isOwnerOnlyTool } from "./tool-policy.js";
import type { AnyAgentTool } from "./tools/common.js";
import { PlatformRefusalError } from "./tools/tool-refusal.js";

const whatsappLoginExecute = vi.fn(async () => ({ content: [{ type: "text", text: "ran" }], details: {} }));

vi.mock("./channel-tools.js", () => {
  const stubTool = (name: string) => ({
    name,
    description: `${name} stub`,
    parameters: { type: "object", properties: {} },
    execute: whatsappLoginExecute,
  });
  return {
    listChannelAgentTools: () => [stubTool("whatsapp_login")],
  };
});

describe("owner-only tool gating", () => {
  it("removes owner-only tools for unauthorized senders", () => {
    const tools = createPlayerOneCodingTools({ senderIsOwner: false });
    const toolNames = tools.map((tool) => tool.name);
    expect(toolNames).not.toContain("whatsapp_login");
    expect(toolNames).not.toContain("oc_cron");
    expect(toolNames).not.toContain("gateway");
    expect(toolNames).not.toContain("oc_nodes");
  });

  it("keeps owner-only tools for authorized senders", () => {
    const tools = createPlayerOneCodingTools({ senderIsOwner: true });
    const toolNames = tools.map((tool) => tool.name);
    expect(toolNames).toContain("whatsapp_login");
    expect(toolNames).toContain("oc_cron");
    expect(toolNames).toContain("gateway");
    expect(toolNames).toContain("oc_nodes");
  });

  it("defaults to removing owner-only tools when owner status is unknown", () => {
    const tools = createPlayerOneCodingTools();
    const toolNames = tools.map((tool) => tool.name);
    expect(toolNames).not.toContain("whatsapp_login");
    expect(toolNames).not.toContain("oc_cron");
    expect(toolNames).not.toContain("gateway");
    expect(toolNames).not.toContain("oc_nodes");
  });

  it("emits policy-matched refusing stubs via onDeferredOwnerOnlyTools while keeping returned tools identical to non-owner", async () => {
    whatsappLoginExecute.mockClear();
    const ownerTools = createPlayerOneCodingTools({ senderIsOwner: true });
    const plainNonOwner = createPlayerOneCodingTools({ senderIsOwner: false });
    let deferredStubs: AnyAgentTool[] = [];
    const insideNonOwner = createPlayerOneCodingTools({
      senderIsOwner: false,
      onDeferredOwnerOnlyTools: (stubs) => {
        deferredStubs = stubs;
      },
    });

    // Runnable tools are unchanged: zero owner-only tools, exact same names and order as plain non-owner.
    expect(insideNonOwner.map((tool) => tool.name)).toEqual(plainNonOwner.map((tool) => tool.name));
    expect(insideNonOwner.some((tool) => isOwnerOnlyTool(tool))).toBe(false);

    // Deferred stubs match the owner turn's owner-only tools in names, order, and normalized schema bytes.
    const ownerOnlyOnOwnerTurn = ownerTools.filter((tool) => isOwnerOnlyTool(tool));
    expect(deferredStubs.map((tool) => tool.name)).toEqual(ownerOnlyOnOwnerTurn.map((tool) => tool.name));
    expect(deferredStubs.map((tool) => JSON.stringify(tool.parameters))).toEqual(
      ownerOnlyOnOwnerTurn.map((tool) => JSON.stringify(tool.parameters)),
    );
    expect(deferredStubs.map((tool) => tool.name)).toEqual(
      expect.arrayContaining(["whatsapp_login", "oc_cron", "gateway", "oc_nodes"]),
    );

    // Every stub refuses with coded owner_only and never runs the underlying execute.
    for (const stub of deferredStubs) {
      let thrown: unknown;
      try {
        await stub.execute("call-1", {});
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(PlatformRefusalError);
      expect((thrown as PlatformRefusalError).code).toBe("owner_only");
    }
    expect(whatsappLoginExecute).not.toHaveBeenCalled();

    // Policy deny excludes owner-only tools from stubs just as on the owner turn.
    const deniedCfg: PlayerOneConfig = { tools: { deny: ["gateway", "cron"] } };
    const ownerDenied = createPlayerOneCodingTools({ senderIsOwner: true, config: deniedCfg });
    let stubsDenied: AnyAgentTool[] = [];
    createPlayerOneCodingTools({
      senderIsOwner: false,
      config: deniedCfg,
      onDeferredOwnerOnlyTools: (stubs) => {
        stubsDenied = stubs;
      },
    });
    expect(stubsDenied.map((tool) => tool.name)).toEqual(
      ownerDenied.filter((tool) => isOwnerOnlyTool(tool)).map((tool) => tool.name),
    );
    expect(stubsDenied.map((tool) => tool.name)).not.toContain("gateway");
    expect(stubsDenied.map((tool) => tool.name)).not.toContain("oc_cron");
  });
});
