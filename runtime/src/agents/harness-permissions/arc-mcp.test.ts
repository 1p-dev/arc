import { afterEach, describe, expect, it } from "vitest";
import {
  ensureHarnessSessionCredential,
  resetHarnessSessionCredentialsForTests,
  revokeHarnessSessionCredential,
} from "../../mcp-server/harness-session/credential.js";
import { harnessSessionHasArcMcp } from "./index.js";

afterEach(() => {
  resetHarnessSessionCredentialsForTests();
});

// Frank, 21 Nov 2026: "they should ALL be working the same way or they're not working". Every harness takes Arc's
// MCP, on this installation and on a paired computer, on its own login or Arc's account, and the credential never
// leaves the gateway, so whether a session has it is whether it holds one.
describe("whether a harness session has Arc's MCP", () => {
  it("has it exactly while it holds a credential, whatever its harness, login or machine", () => {
    for (const agent of ["claude", "codex", "kimi", "opencode", "pi", "gemini"]) {
      const sessionKey = `agent:robin-${agent}:acp:has`;
      expect(harnessSessionHasArcMcp({ sessionKey }), agent).toBe(false);
      ensureHarnessSessionCredential({ sessionKey, agent });
      expect(harnessSessionHasArcMcp({ sessionKey }), agent).toBe(true);
      revokeHarnessSessionCredential(sessionKey);
      expect(harnessSessionHasArcMcp({ sessionKey }), agent).toBe(false);
    }
  });
});
