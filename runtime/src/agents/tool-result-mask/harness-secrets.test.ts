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

  it("never evicts no-TTL secrets across 130 notices and evicts finite-TTL entries soonest-expiry first", async () => {
    const sessionKey = "agent:opencode:acp:eviction-130-notices";
    const adapterPass = "opencode-permanent-fixture-val"; // secret-scan-ok: synthetic fixture
    const now = Date.now();
    const releasePermanent = holdHarnessSessionSecret(sessionKey, adapterPass, { now });
    try {
      // Insert 130 notices (260 finite-TTL entries: URL + path segment) with
      // staggered expiries: the first notice expires soonest and the last latest.
      for (let i = 0; i < 130; i += 1) {
        const slug = `rn_EvictSynth${String(i).padStart(4, "0")}abcdef12`; // secret-scan-ok: synthetic fixture
        const url = `https://arc.example.com/webhooks/${slug}`;
        const expiresAt = now + (i + 1) * 60_000;
        holdHarnessSessionSecret(sessionKey, url, { expiresAt, now });
        holdHarnessSessionSecret(sessionKey, slug, { expiresAt, now });
      }
      const active = harnessSessionSecrets(sessionKey, now);
      // Permanent adapter server password must never be evicted.
      expect(active).toContain(adapterPass);
      expect(await harnessSecretValues(sessionKey, { stored: async () => [] })).toContain(adapterPass);
      // Total active entries = 1 permanent + 128 finite-TTL entries.
      expect(active.length).toBe(129);
      // Soonest-expiry notices were evicted; latest-expiry notices remain.
      expect(active).not.toContain("https://arc.example.com/webhooks/rn_EvictSynth0000abcdef12");
      expect(active).toContain("https://arc.example.com/webhooks/rn_EvictSynth0129abcdef12");
      // Out-of-order insertion: a newly inserted entry expiring sooner than all
      // remaining entries is evicted rather than later-expiring entries or the permanent secret.
      const shortSlug = "rn_ShortLivedSoonest0123456"; // secret-scan-ok: synthetic fixture
      holdHarnessSessionSecret(sessionKey, shortSlug, { expiresAt: now + 10_000, now });
      const afterShort = harnessSessionSecrets(sessionKey, now);
      expect(afterShort).toContain(adapterPass);
      expect(afterShort).not.toContain(shortSlug);
      expect(afterShort).toContain("https://arc.example.com/webhooks/rn_EvictSynth0129abcdef12");
    } finally {
      releasePermanent();
      // Expire remaining finite-TTL entries on read for clean test state.
      harnessSessionSecrets(sessionKey, now + 1_000 * 60_000);
    }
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
