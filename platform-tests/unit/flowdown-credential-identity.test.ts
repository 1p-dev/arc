/**
 * #604, the halves that live beside the plugin's own code: the tool-argument
 * validator refusing a dotted capability before `flowdown_check_capabilities`
 * runs, and `flow_build` (artifact-runner) naming the failing condition.
 * The identity check itself is runtime code now
 * (runtime/src/flowdown/credential-identity.test.ts pins it).
 */
import { describe, expect, it } from "vitest";

describe("#604 credential identity at the plugin's edges", () => {
  describe("the tool schema refuses a mis-shaped identity before the tool runs", () => {
    // 20s, not the 5s default: this case dynamically imports
    // flowdown-check-capabilities, whose graph is ~24 modules and ~11,700
    // lines, and vitest transforms all of it on the way in. It measured ~4s on
    // an idle box and timed out on a loaded one (lane 14, 2026-08-29), so the
    // default was a budget the work does not fit rather than a slow test. The
    // assertions below are unchanged.
    it(
      "rejects a dotted capability at the gateway's own argument validator, and accepts the split form",
      { timeout: 20_000 },
      async () => {
        // The same validator the runtime runs on every tool call, so this proves
        // what happens to the agent's call, not what a generic validator thinks.
        const { validateToolArguments } =
          await import("../../runtime/node_modules/@earendil-works/pi-ai/dist/utils/validation.js");
        const { FlowdownCheckCapabilitiesInput } =
          await import("../../runtime/src/agents/tools/flowdown/flowdown-check-capabilities.js");
        const tool = {
          name: "flowdown_check_capabilities",
          description: "",
          parameters: FlowdownCheckCapabilitiesInput as never,
        };
        const call = (credentials: unknown) => ({
          type: "toolCall" as const,
          id: "t",
          name: "flowdown_check_capabilities",
          arguments: { path: "flows/x/FLOW.md", credentials },
        });
        const ref = {
          source: "connection",
          provider: "player-one",
          adapter: "google-workspace",
          id: "e0ebb2ad",
        };
        expect(() =>
          validateToolArguments(
            tool,
            call([{ name: "gmail_readonly", connectionRef: ref, capability: "gmail.readonly" }]),
          ),
        ).toThrow(/capability/);
        expect(() =>
          validateToolArguments(
            tool,
            call([
              {
                name: "gmail_readonly",
                connectionRef: ref,
                capability: "gmail",
                access: "readonly",
              },
            ]),
          ),
        ).not.toThrow();
      },
    );
  });

  describe("flow_build names the failing condition, not a sentence that covers six", () => {
    it("says the capability format is wrong and how to split it, for the live gmail.readonly case", async () => {
      const { parseFlowVaultBindingDefinitions } =
        await import("../../runtime/src/flowdown/runtime/artifact-runner.js");
      const manifest = {
        credentials: [
          {
            name: "gmail_readonly",
            connectionRef: {
              source: "connection",
              provider: "player-one",
              adapter: "google-workspace",
              id: "e0ebb2ad",
            },
            capability: "gmail.readonly",
            access: "readonly",
          },
        ],
      };
      let message = "";
      try {
        parseFlowVaultBindingDefinitions(manifest);
      } catch (e) {
        message = (e as Error).message;
      }
      // Not the old catch-all. A worker read that one as "remove optional
      // fields", stripped access, and got it again.
      expect(message).not.toBe(
        "Flowdown connection binding 'gmail_readonly' requires connectionRef and capability only",
      );
      expect(message).toContain("capability must be the adapter's published capability id");
      expect(message).toContain("got 'gmail.readonly'");
      expect(message).toContain("use 'gmail' and put the level in access");
      // And it does not blame the fields that were fine.
      expect(message).not.toContain("connectionRef.adapter must be");
      expect(message).not.toContain("access must be");
    });

    it("accepts the split form and keeps access", async () => {
      const { parseFlowVaultBindingDefinitions } =
        await import("../../runtime/src/flowdown/runtime/artifact-runner.js");
      const [def] = parseFlowVaultBindingDefinitions({
        credentials: [
          {
            name: "gmail_readonly",
            connectionRef: {
              source: "connection",
              provider: "player-one",
              adapter: "google-workspace",
              id: "e0ebb2ad",
            },
            capability: "gmail",
            access: "readonly",
          },
        ],
      });
      expect(def).toMatchObject({
        name: "gmail_readonly",
        capability: "gmail",
        access: "readonly",
      });
    });

    it("names the stray opaque field when a connectionRef is mixed with a bindingId", async () => {
      const { parseFlowVaultBindingDefinitions } =
        await import("../../runtime/src/flowdown/runtime/artifact-runner.js");
      let message = "";
      try {
        parseFlowVaultBindingDefinitions({
          credentials: [
            {
              name: "x",
              connectionRef: {
                source: "connection",
                provider: "player-one",
                adapter: "google-workspace",
                id: "e",
              },
              capability: "gmail",
              bindingId: "b1",
            },
          ],
        });
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message).toContain(
        "bindingId belongs to an opaque vault binding and cannot be combined with connectionRef",
      );
    });
  });
});
