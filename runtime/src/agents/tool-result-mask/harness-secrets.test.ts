import { describe, expect, it } from "vitest";
import { harnessSessionSecrets, holdHarnessSessionSecret } from "../../acp/harness-client/session-secrets.js";
import { harnessSecretValues } from "./harness-secrets.js";

/**
 * The values masked out of what a harness session writes into a chat: every stored secret, and the session's own
 * credentials, which its processes hold and its shell can print (security review of lane J, H1).
 */

const SESSION = "agent:opencode:acp:7c2e";
const EH = "eh_session-credential-fixture"; // secret-scan-ok: a fixture, minted nowhere

describe("the values a harness session's chat is masked of", () => {
  it("are the stored secrets and the session's own credentials, none empty", async () => {
    const values = await harnessSecretValues(SESSION, {
      stored: async () => [{ value: "vault-item-value-0123456789" }],
      own: () => [EH, undefined, "", "seat-key-fixture-0123"],
    });
    expect(values).toEqual(["vault-item-value-0123456789", EH, "seat-key-fixture-0123"]);
  });

  it("hold the adapter's server password while the session lives, and forget it when it closes", async () => {
    const password = "opencode-server-password-fixture"; // secret-scan-ok: a fixture, made nowhere
    const release = holdHarnessSessionSecret(SESSION, password);
    expect(await harnessSecretValues(SESSION, { stored: async () => [] })).toContain(password);
    expect(await harnessSecretValues("agent:opencode:acp:other", { stored: async () => [] })).not.toContain(password);
    release();
    expect(await harnessSecretValues(SESSION, { stored: async () => [] })).not.toContain(password);
  });

  it("drops a TTL-bounded secret once its expiry passes", () => {
    const ephemeral = "https://arc.example.com/webhooks/rn_TtlSynth0123456789ab";
    const now = 1_764_000_000_000;
    holdHarnessSessionSecret(SESSION, ephemeral, { expiresAt: now + 60_000, now });
    expect(harnessSessionSecrets(SESSION, now + 10_000)).toContain(ephemeral);
    expect(harnessSessionSecrets(SESSION, now + 60_001)).not.toContain(ephemeral);
  });

  it("go on with the session's own when the stored list cannot be read", async () => {
    const values = await harnessSecretValues(SESSION, {
      stored: async () => {
        throw new Error("vault locked");
      },
      own: () => [EH],
    });
    expect(values).toEqual([EH]);
  });
});
