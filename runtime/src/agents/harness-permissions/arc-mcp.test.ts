import { afterEach, describe, expect, it } from "vitest";
import { HARNESS_IDS, HARNESSES, type HarnessId } from "../../canon/harnesses/index.js";
import {
  ensureHarnessSessionCredential,
  resetHarnessSessionCredentialsForTests,
} from "../../mcp-server/harness-session/credential.js";
import { holdHarnessSessionKey, resetHarnessSessionKeysForTests } from "../../seat-keys/harness-session-registry.js";
import { harnessArcMcpReaches, harnessSessionHasArcMcp, isLoopbackMcpUrl } from "./index.js";

afterEach(() => {
  resetHarnessSessionCredentialsForTests();
  resetHarnessSessionKeysForTests();
});

describe("where Arc's MCP may reach a harness session", () => {
  it("reaches a session on a paired computer only over ACP, and a settings-home harness only on Arc's home", () => {
    const reach = (id: HarnessId, where: { onComputer: boolean; onArcSettingsHome: boolean }) =>
      harnessArcMcpReaches(HARNESSES[id], where);
    const here = { onComputer: false, onArcSettingsHome: true };
    const computer = { onComputer: true, onArcSettingsHome: true };
    expect(HARNESS_IDS.filter((id) => reach(id, here))).toEqual(["claude", "codex", "kimi", "opencode", "pi"]);
    // Decision 11: no key that opens Arc's tools goes to a computer.
    expect(HARNESS_IDS.filter((id) => reach(id, computer))).toEqual(["claude"]);
    // Pi on its own login reads the person's own folder, which Arc never writes.
    expect(reach("pi", { onComputer: false, onArcSettingsHome: false })).toBe(false);
    expect(reach("opencode", { onComputer: false, onArcSettingsHome: false })).toBe(true);
  });

  it.each(["http://127.0.0.1:18789/mcp", "http://localhost:18789/mcp", "http://[::1]:18789/mcp"])(
    "sends a credential to the loopback route %s",
    (url) => {
      expect(isLoopbackMcpUrl(url)).toBe(true);
    },
  );

  it.each([
    "https://127.0.0.1:18789/mcp",
    "http://arc.example.com/mcp",
    "http://127.0.0.1.example.com/mcp",
    "http://10.0.0.7:18789/mcp",
    "http://user:pass@127.0.0.1:18789/mcp", // secret-scan-ok: a refused address, no real credential
    "http://127.0.0.1@arc.example.com/mcp",
    "not a url",
    "",
  ])("sends no credential to %s", (url) => {
    expect(isLoopbackMcpUrl(url)).toBe(false);
  });

  it("says a session has Arc's MCP only with a credential, where its harness's route reaches", () => {
    const key = "agent:robin:acp:has";
    const pi = { sessionKey: key, definition: HARNESSES.pi, onComputer: false };
    expect(harnessSessionHasArcMcp(pi)).toBe(false);
    ensureHarnessSessionCredential({ sessionKey: key, agent: "pi", url: "http://127.0.0.1:18789/mcp" });
    // On its own login (no endpoint key with its surface) Pi has none.
    expect(harnessSessionHasArcMcp(pi)).toBe(false);
    holdHarnessSessionKey({
      keyId: "k",
      sessionKey: key,
      harness: "pi",
      access: { token: "ehk-fixture", endpoints: { anthropic: "http://127.0.0.1:9/a" } }, // secret-scan-ok: a fixture
    });
    expect(harnessSessionHasArcMcp(pi)).toBe(false);
    holdHarnessSessionKey({
      keyId: "k",
      sessionKey: key,
      harness: "pi",
      access: { token: "ehk-fixture", endpoints: { openai: "http://127.0.0.1:9/o" } }, // secret-scan-ok: a fixture
    });
    expect(harnessSessionHasArcMcp(pi)).toBe(true);
    expect(harnessSessionHasArcMcp({ ...pi, onComputer: true })).toBe(false);
    expect(harnessSessionHasArcMcp({ sessionKey: key, definition: HARNESSES.claude, onComputer: true })).toBe(true);
  });
});
