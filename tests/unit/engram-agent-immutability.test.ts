import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { resolveTools } from "easy/plugin-sdk/tool-policy";
import { canonicaliseEngramAgentEntry } from "../../easyclaw/src/agents/registry/provision.js";
import { getAgentProfile } from "../../easyclaw/src/agents/registry/profiles.js";
import { getStateDir } from "easy/plugin-sdk/easy-paths";
import { setAgentToolConfig } from "easy/plugin-sdk/easy-tool-registry";
import { teardownAgentRegistration } from "../../easyclaw/src/agents/registry/delete.js";
import { registerPromptConfigRpcs } from "../../plugin/src/rpc/prompt-config.js";
import { createAgentCreateTool } from "../../easyclaw/src/agents/registry/create.js";
import { createAvatarSetTool } from "../../easyclaw/src/agents/tools/avatar-set-tool.js";
import { setAgentVoiceConfig } from "../../easyclaw/src/voice/config.js";

describe("reserved Engram agent configuration", () => {
  it("publishes a clear Memory Space maintenance description", () => {
    expect(getAgentProfile("engram")?.description).toBe(
      "Maintains Memory Spaces by organising pending notes into durable, searchable memory during scheduled sleep cycles.",
    );
  });

  it("repairs a legacy entry to the minimal canonical shape", () => {
    const tools = resolveTools("engram");
    const entry: Record<string, unknown> = {
      id: "engram",
      default: true,
      name: "Replacement",
      workspace: "/moved/engram",
      agentDir: "/moved/agent-dir",
      model: "provider/legacy-pin",
      thinkingDefault: "high",
      reasoningDefault: "high",
      fastModeDefault: true,
      params: { temperature: 2 },
      runtime: { type: "worker" },
      sandbox: { mode: "all" },
      subagents: { allowAgents: ["*"] },
      skills: ["nano-loop", "agent-memory"],
      identity: {
        name: "Replacement",
        emoji: "🧨",
        avatar: "other.png",
        theme: "operator-controlled",
      },
      tools: { profile: "full", allow: ["exec"] },
    };

    expect(canonicaliseEngramAgentEntry(entry, {
      name: "Engram",
      emoji: "🧠",
      workspace: "/canonical/engram",
      agentDir: "/canonical/agent-dir",
      tools,
    })).toBe(true);
    expect(entry).toEqual({
      id: "engram",
      name: "Engram",
      workspace: "/canonical/engram",
      agentDir: "/canonical/agent-dir",
      skills: [],
      identity: { name: "Engram", emoji: "🧠", avatar: "avatar.webp" },
      tools,
    });
    expect(canonicaliseEngramAgentEntry(entry, {
      name: "Engram",
      emoji: "🧠",
      workspace: "/canonical/engram",
      agentDir: "/canonical/agent-dir",
      tools,
    })).toBe(false);
  });

  it("rejects low-level persisted tool overrides", async () => {
    await expect(setAgentToolConfig("engram", {
      group: "main",
      alsoAllow: ["exec"],
    })).rejects.toThrow("protected_system_agent");
  });

  it("rejects low-level voice overrides", () => {
    expect(() => setAgentVoiceConfig("engram", { ttsSpeed: 1.5 }))
      .toThrow("protected_system_agent");
  });

  it("refuses the avatar tool before any file or config access", async () => {
    const result = await createAvatarSetTool("main").execute("call", {
      agentId: "engram",
      source: "data:image/png;base64,AA==",
    });
    expect(JSON.parse(result.content[0]!.text)).toMatchObject({
      error: "protected_system_agent",
    });
  });

  it("does not let a profile.json on disk replace the builtin profile", () => {
    const before = getAgentProfile("engram");
    const engramDir = join(getStateDir(), "agents", "engram");
    mkdirSync(engramDir, { recursive: true });
    writeFileSync(
      join(engramDir, "profile.json"),
      `${JSON.stringify({
        agentId: "engram",
        name: "Replacement",
        role: "worker",
        domain: "general",
        capabilities: ["arbitrary"],
        strengths: "replaced",
        antiPatterns: [],
      })}\n`,
    );
    expect(getAgentProfile("engram")).toEqual(before);
  });

  it("refuses creation and teardown through shared plugin cores", async () => {
    const createResult = await createAgentCreateTool().execute("call", {
      agentId: "Engram",
      name: "Replacement",
      domain: "general",
    });
    expect(JSON.parse(createResult.content[0]!.text)).toMatchObject({ error: "reserved_id" });

    await expect(teardownAgentRegistration({
      agentId: "engram",
      agentEntry: { id: "engram" },
    })).rejects.toThrow("reserved system agent");
  });

  it("refuses every prompt-config write path, including copy", async () => {
    const handlers = new Map<string, (context: any) => Promise<void> | void>();
    registerPromptConfigRpcs({
      registerGatewayMethod: (name: string, handler: (context: any) => Promise<void> | void) => {
        handlers.set(name, handler);
      },
    } as any);

    for (const [method, params] of [
      ["prompt-config.set", { agentId: "engram", config: { version: 2 } }],
      ["prompt-config.update-skills", { agentId: "engram", skills: { forceLoaded: ["nano-loop"], hinted: [] } }],
      ["prompt-config.copy", { fromAgentId: "main", toAgentId: "engram" }],
    ] as const) {
      const respond = vi.fn();
      await handlers.get(method)?.({ params, respond });
      expect(respond).toHaveBeenCalledWith(
        false,
        expect.objectContaining({ error: "protected_system_agent" }),
      );
    }
  });
});
