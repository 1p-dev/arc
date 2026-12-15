import { describe, expect, it } from "vitest";
import { scrubHarnessText } from "./harness-text.js";

/**
 * What a coding harness writes into a chat is masked as an embedded tool's result is: the exact stored values a
 * harness read from its key files, which no shape finds, and the known secret shapes (security review of lane J, H1).
 */

const STORED = "plainStoredSecretNoShape0123456789"; // secret-scan-ok: a fixture, stored nowhere

describe("a harness's text in a chat", () => {
  it("has every exact stored value masked, wherever it stands and however often", () => {
    const text = `export DB_PASSWORD=${STORED}\ncurl -H 'X-Auth: ${STORED}' https://db.example.com`; // secret-scan-ok: the fixture above
    const out = scrubHarnessText(text, [STORED]);
    expect(out).not.toContain(STORED);
    expect(out).toContain("https://db.example.com");
  });

  it("has a stored value cut short at its very end masked, before the cap's mark when it has one", () => {
    expect(scrubHarnessText(`read: ${STORED.slice(0, 14)}`, [STORED])).toBe("read: [masked]");
    expect(scrubHarnessText(`read: ${STORED.slice(0, 14)}\n…(truncated)`, [STORED])).toBe(
      "read: [masked]\n…(truncated)",
    );
    // A shorter start than that is no evidence of the value, and is left.
    expect(scrubHarnessText(`read: ${STORED.slice(0, 5)}`, [STORED])).toBe(`read: ${STORED.slice(0, 5)}`);
  });

  it("has known secret shapes masked with or without stored values, and is otherwise left as it came", () => {
    const eh = `eh_${"Z9y8".repeat(11)}`; // secret-scan-ok: a fixture, minted nowhere
    expect(scrubHarnessText(`token ${eh}`, [])).not.toContain(eh);
    expect(scrubHarnessText(`token ${eh}`, [STORED])).not.toContain(eh);
    expect(scrubHarnessText("Read src/app.ts", [STORED])).toBe("Read src/app.ts");
    expect(scrubHarnessText("", [STORED])).toBe("");
  });

  it("masks a Vault-resolved value after 'key:' while keeping plain words after 'key:' untouched", () => {
    // Built at test time: an unshaped Vault-resolved value has no prefix or digit run,
    // so only exact-value scrubbing catches it; plain words after 'key:' stay readable.
    const vaultResolved = ["unshaped", "vault", "secret", "passphrase"].join(" ");
    const input = `client key: CLIProxyAPI; loaded key: ${vaultResolved}; persist-credentials: false`;
    const out = scrubHarnessText(input, [vaultResolved]);

    expect(out).not.toContain(vaultResolved);
    expect(out).toContain("client key: CLIProxyAPI");
    expect(out).toContain("persist-credentials: false");
    expect(out).toContain("[masked]");
  });
});
