import { afterEach, describe, expect, it } from "vitest";
import { withStateDirEnv } from "../../test-helpers/state-dir-env.js";
import { saveAuthProfileStore } from "../auth-profiles.js";
import { mayRunOnAntigravity } from "./router-affinity-scope.js";
import {
  clearAdapterSnapshotsForTests,
  setAdapterSnapshots,
  type VirtualAccountSnapshot,
} from "./virtual-account-adapter.js";

function listed(
  provider: string,
  servedModels: string[],
  wireModelIds?: Record<string, string>,
): VirtualAccountSnapshot {
  return {
    provider,
    accountKind: "subscription",
    ref: `idx-${provider}`,
    servedModels,
    servedKinds: ["chat"],
    ...(wireModelIds ? { wireModelIds } : {}),
    label: "CLIProxyAPI",
    observedAt: 1,
  };
}

const inStateDir = (run: () => void) => withStateDirEnv("router-affinity-scope-", async () => run());

afterEach(() => {
  clearAdapterSnapshotsForTests();
});

describe("a model an Antigravity account may serve", () => {
  it("is known by the id form only Antigravity uses", async () => {
    await inStateDir(() => {
      for (const id of [
        "claude-opus-5-5-high",
        "gemini-4-neon-xhigh",
        "gpt-oss-120b-medium",
        "a1/claude-opus-5-5-high",
        "claude-opus-5-5-high(low)",
      ]) {
        expect(mayRunOnAntigravity("cliproxy", id), id).toBe(true);
      }
      for (const id of ["claude-opus-5-5", "claude-opus-5-5(high)", "gpt-6", "grok-4.7", "my-model-high"]) {
        expect(mayRunOnAntigravity("cliproxy", id), id).toBe(false);
      }
    });
  });

  it("is known by the router's last listing, also when another plan serves it too", async () => {
    await inStateDir(() => {
      setAdapterSnapshots("cliproxy", [
        listed("anthropic", ["claude-opus-5-5", "claude-sonnet-5-5"]),
        listed("google-antigravity", ["claude-opus-5-5", "claude-opus-5-5-high"]),
      ]);
      expect(mayRunOnAntigravity("cliproxy", "claude-opus-5-5")).toBe(true);
      expect(mayRunOnAntigravity("cliproxy", "claude-opus-5-5(high)")).toBe(true);
      expect(mayRunOnAntigravity("cliproxy", "claude-sonnet-5-5")).toBe(false);
      // Another router's accounts say nothing about this one.
      expect(mayRunOnAntigravity("cliproxy-work", "claude-opus-5-5")).toBe(false);
    });
  });

  it("is judged by the id the router uses, not the shortened one Arc shows", async () => {
    await inStateDir(() => {
      setAdapterSnapshots("cliproxy", [
        listed("google-antigravity", ["claude-opus-5-5"], { "claude-opus-5-5": "claude-opus-5-5-high" }),
      ]);
      expect(mayRunOnAntigravity("cliproxy", "claude-opus-5-5")).toBe(false);
      expect(mayRunOnAntigravity("cliproxy", "claude-opus-5-5-high")).toBe(true);
    });
  });

  it("is known from the stored accounts when nothing has been listed since a restart", async () => {
    await inStateDir(() => {
      saveAuthProfileStore({
        version: 1,
        profiles: {
          "google-antigravity:via:cliproxy:a1": {
            type: "api_key",
            provider: "google-antigravity",
            key: "test-router-key", // secret-scan-ok: inert fixture
            accountKind: "subscription",
            servedModels: ["claude-opus-5-5", "claude-opus-5-5-high"],
            servedKinds: ["chat"],
            via: {
              adapter: "cliproxy",
              connectionProfileId: "cliproxy:default",
              prefix: "a1",
              ref: "idx-a1",
              label: "CLIProxyAPI",
            },
          },
        },
      });
      expect(mayRunOnAntigravity("cliproxy", "claude-opus-5-5")).toBe(true);
      expect(mayRunOnAntigravity("cliproxy", "claude-sonnet-5-5")).toBe(false);
      expect(mayRunOnAntigravity("cliproxy-work", "claude-opus-5-5")).toBe(false);
    });
  });
});
