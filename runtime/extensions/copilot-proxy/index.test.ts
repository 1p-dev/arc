import { describe, expect, it } from "vitest";
import { registerSingleProviderPlugin } from "../../test/helpers/extensions/plugin-registration.js";
import copilotProxyPlugin from "./index.js";

// The proxy is the operator's own local endpoint: it serves whatever models the
// operator's Copilot plan and VS Code expose, so the connect flow suggests no
// model ids and takes the operator's own list. The ids below are fixture names.
describe("copilot-proxy provider plugin", () => {
  async function connect(typedIds: string) {
    const provider = registerSingleProviderPlugin(copilotProxyPlugin);
    const prompts: Array<{ message: string; initialValue?: string; placeholder?: string }> = [];
    const answers = ["http://localhost:3000", typedIds];
    const result = await provider.auth[0]!.run({
      prompter: {
        text: async (params: { message: string; initialValue?: string; placeholder?: string }) => {
          prompts.push(params);
          return answers.shift() ?? "";
        },
      },
    } as never);
    return { prompts, result };
  }

  it("suggests no model ids, and defaults to the first id the operator typed", async () => {
    const { prompts, result } = await connect("player-one-fixture-proxy-a, player-one-fixture-proxy-b");
    const idsPrompt = prompts[1];
    expect(idsPrompt?.initialValue).toBeUndefined();
    expect(result.defaultModel).toBe("copilot-proxy/player-one-fixture-proxy-a");
    const models = (result.configPatch as { models: { providers: Record<string, { models: Array<{ id: string }> }> } })
      .models.providers["copilot-proxy"]?.models;
    expect(models?.map((model) => model.id)).toEqual(["player-one-fixture-proxy-a", "player-one-fixture-proxy-b"]);
  });

  // models.providers.<id>.apiKey is retired (plan one-provider-connection, phase 7):
  // the connection carries the proxy's placeholder, and the config entry has no key.
  it("writes no key into the config: the copilot-proxy:local connection carries it", async () => {
    const { result } = await connect("player-one-fixture-proxy-a");
    const entry = (result.configPatch as { models: { providers: Record<string, Record<string, unknown>> } }).models
      .providers["copilot-proxy"];
    expect(entry).toBeDefined();
    expect(entry).not.toHaveProperty("apiKey");
    expect(result.profiles.map((profile) => profile.profileId)).toEqual(["copilot-proxy:local"]);
  });
});
