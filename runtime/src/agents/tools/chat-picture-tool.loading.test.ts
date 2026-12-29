import { describe, expect, it } from "vitest";
import { AGENT_PROFILES } from "../agent-profiles/table.js";
import { createChatPictureTool } from "./chat-picture-tool.js";
import { resolveToolVisibilityFromInputs } from "./policy/visibility.js";

/**
 * `chat_picture` costs a chat nothing until it is asked for: no kind of agent
 * starts with it or is told about it in its prompt, and one load attaches it.
 */
const TOOL = createChatPictureTool().name;

/** A turn's tools, by the function that decides them, for an agent whose policy allows every tool. */
function toolsOf(profile: (typeof AGENT_PROFILES)[keyof typeof AGENT_PROFILES], loadedTools: string[]) {
  const starting = [...profile.forceLoadedTools, ...profile.hintedTools];
  const tools = resolveToolVisibilityFromInputs({
    agentId: "an-agent",
    isSandbox: false,
    effective: { forceLoaded: [...profile.forceLoadedTools], hinted: [...profile.hintedTools] },
    allowlist: null,
    toolPolicy: null,
    loadedTools,
    registryTools: [...new Set([...starting, TOOL])].map((name) => ({ name, description: name })),
    modeForcedTools: [],
  });
  const names = (list: Array<{ name: string }>) => list.map((tool) => tool.name);
  return { attached: names(tools.forceLoaded), hinted: names(tools.hinted), findable: names(tools.discoverable) };
}

describe.each(Object.entries(AGENT_PROFILES))("chat_picture for the %s profile", (_id, profile) => {
  it("is not in a new session, which can find it", () => {
    const tools = toolsOf(profile, []);
    expect(tools.attached).not.toContain(TOOL);
    expect(tools.hinted).not.toContain(TOOL);
    expect(tools.findable).toContain(TOOL);
  });

  it("is there once the session has loaded it", () => {
    expect(toolsOf(profile, [TOOL]).attached).toContain(TOOL);
  });
});
