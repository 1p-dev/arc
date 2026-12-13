import { describe, expect, it } from "vitest";
import { maskSecrets } from "@/components/assistant-ui/thread/utils";

// Synthetic test tokens built dynamically so no literal credential shape appears in source.
const rep = (ch: string, n: number) => ch.repeat(n);
const join = (...parts: string[]) => parts.join("");

describe("maskSecrets", () => {
  it("masks every structured secret pattern at its real length", () => {
    const cases: Array<{ label: string; secret: string; text?: string }> = [
      { label: "OpenAI-style sk- (short 23 chars)", secret: join("sk-", rep("a1", 10)) },
      { label: "OpenAI-style sk- (long 51 chars)", secret: join("sk", "-proj-", rep("Ab3d", 11)) },
      { label: "pk- key (23 chars)", secret: join("pk-", rep("b2", 10)) },
      { label: "Stripe sk_org_live_ key", secret: join("sk", "_org_live_", rep("Z9a1", 6)) },
      { label: "GitHub PAT ghp_ (40 chars)", secret: join("ghp", "_", rep("c3D4", 9)) },
      { label: "GitHub OAuth gho_ (40 chars)", secret: join("gho", "_", rep("e5F6", 9)) },
      { label: "GitHub fine-grained PAT", secret: join("github", "_pat_", rep("g7H8", 6)) },
      { label: "GitLab PAT glpat- (26 chars)", secret: join("glpat", "-", rep("i9J0", 5)) },
      { label: "Slack xoxb- (short 15 chars)", secret: join("xoxb", "-", "1234567890") },
      { label: "Slack xoxb- (real 45 chars)", secret: join("xoxb", "-", "1234567890-1234567890-", rep("k1L2", 4)) },
      { label: "Slack xwfp- token", secret: join("xwfp", "-", rep("m3N4", 5)) },
      { label: "Google AIza key", secret: join("AI", "za", rep("SyA1b", 6)) },
      { label: "Google refresh 1//x token", secret: join("1//", "x", rep("Pq9R", 6)) },
      { label: "AWS AWPA key", secret: join("AW", "PA", rep("9X2K", 4)) },
      { label: "Bearer token (27 chars)", secret: join("Bearer ", rep("t1U2", 5)), text: join("Authorization: Bearer ", rep("t1U2", 5)) },
      { label: "Vault token (42 chars)", secret: join("vault", ":", "12345678-1234-1234-1234-123456789abc") },
      { label: "XXXX-XXXX-XXXX-XXXX key (27 chars)", secret: join("ABCD12", "-", "EFGH34", "-", "IJKL56", "-", "MNOP78") },
      { label: "JWT", secret: join("eyJ", rep("aB1c", 4), ".", rep("dE2f", 3), ".", rep("gH3i", 3)) },
      { label: "run_notice callback URL", secret: join("rn_", rep("q4R5", 5)), text: join("https://host.example/webhooks/rn_", rep("q4R5", 5)) },
      {
        label: "PEM block",
        secret: join("-----BEGIN ", "TEST KEY-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A\n-----END ", "TEST KEY-----"),
      },
    ];

    for (const { label, secret, text } of cases) {
      const input = text ?? `Value: ${secret} done`;
      const output = maskSecrets(input);
      expect(output, label).not.toContain(secret.replace(/^Bearer\s+/, ""));
      expect(output, label).toContain("******");
    }
  });

  it("masks a random 40-character mixed alphanumeric key while leaving URLs, hex digests, and camelCase identifiers intact", () => {
    const randomKey = join("k9M2xP7qL4", "vN8wR1tY5z", "B3cF6hJ0dG", "8sA2eU4iO9");
    expect(randomKey).toHaveLength(40);
    expect(maskSecrets(`API key: ${randomKey}`)).toBe("API key: ******");

    // Query parameter values are still masked (not URL path segments).
    expect(maskSecrets(`https://api.example.test/v1?key=${randomKey}`)).toBe("https://api.example.test/v1?key=******");

    // `/__files__` URLs (both 32-hex and mixed-case path tokens) stay untouched.
    const qrHexUrl = "![QR](/__files__/a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4/whatsapp-qr.png)";
    expect(maskSecrets(qrHexUrl)).toBe(qrHexUrl);
    const qrMixedUrl = "![QR](/__files__/A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6/whatsapp-qr.png)";
    expect(maskSecrets(qrMixedUrl)).toBe(qrMixedUrl);
    const httpsPathUrl = "https://cdn.example.test/assets/A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6/img.png";
    expect(maskSecrets(httpsPathUrl)).toBe(httpsPathUrl);

    // Pure lowercase hex digests of length 32 (id/md5), 40 (git SHA), and 64 (SHA-256) stay untouched.
    const hex32 = "d41d8cd98f00b204e9800998ecf8427e";
    const gitSha = "7816266cf6858868f615e99424fa41586b587344";
    const sha256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    expect(maskSecrets(`id=${hex32} commit=${gitSha} hash=${sha256}`)).toBe(
      `id=${hex32} commit=${gitSha} hash=${sha256}`,
    );

    // Long camelCase identifiers (pure letters) stay untouched.
    const camelId = "wrapStreamFnSanitizeMalformedToolCalls";
    expect(camelId.length).toBeGreaterThanOrEqual(32);
    expect(maskSecrets(`See ${camelId} for details.`)).toBe(`See ${camelId} for details.`);
  });
});
