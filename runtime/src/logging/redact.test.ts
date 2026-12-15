import { describe, expect, it } from "vitest";
import { getDefaultRedactPatterns, redactSensitiveText, TOKEN_SHAPE_PATTERNS } from "./redact.js";

const defaults = getDefaultRedactPatterns();

describe("redactSensitiveText", () => {
  it("masks a secret in full, keeping none of it, when asked to", () => {
    const input =
      "OPENAI_API_KEY=sk-1234567890abcdef and a PEM:\n-----BEGIN PRIVATE KEY-----\nabc\ndef\n-----END PRIVATE KEY-----"; // secret-scan-ok: test fixture
    const output = redactSensitiveText(input, { mode: "tools", patterns: defaults, fullMask: true });
    expect(output).toContain("OPENAI_API_KEY=***");
    expect(output).not.toContain("sk-123");
    expect(output).not.toContain("cdef");
    expect(output).not.toContain("BEGIN PRIVATE KEY");
    // Idempotent: a second pass leaves the masks alone.
    expect(redactSensitiveText(output, { mode: "tools", patterns: defaults, fullMask: true })).toBe(output);
  });

  it("masks env assignments while keeping the key", () => {
    const input = "OPENAI_API_KEY=sk-1234567890abcdef";
    const output = redactSensitiveText(input, {
      mode: "tools",
      patterns: defaults,
    });
    expect(output).toBe("OPENAI_API_KEY=sk-123…cdef");
  });

  it("masks CLI flags", () => {
    const input = "curl --token abcdef1234567890ghij https://api.test";
    const output = redactSensitiveText(input, {
      mode: "tools",
      patterns: defaults,
    });
    expect(output).toBe("curl --token abcdef…ghij https://api.test");
  });

  it("masks JSON fields", () => {
    const input = '{"token":"abcdef1234567890ghij"}';
    const output = redactSensitiveText(input, {
      mode: "tools",
      patterns: defaults,
    });
    expect(output).toBe('{"token":"abcdef…ghij"}');
  });

  it("masks escaped stringified JSON fields", () => {
    const val = ["abcdef", "1234567890", "ghij"].join("");
    const input = JSON.stringify({ payload: JSON.stringify({ token: val }) });
    const output = redactSensitiveText(input, {
      mode: "tools",
      patterns: defaults,
    });
    expect(output).toBe('{"payload":"{\\"token\\":\\"abcdef…ghij\\"}"}');
  });

  it("masks bearer tokens", () => {
    const input = "Authorization: Bearer abcdef1234567890ghij";
    const output = redactSensitiveText(input, {
      mode: "tools",
      patterns: defaults,
    });
    expect(output).toBe("Authorization: Bearer abcdef…ghij");
  });

  it("masks Telegram-style tokens", () => {
    const input = "123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef";
    const output = redactSensitiveText(input, {
      mode: "tools",
      patterns: defaults,
    });
    expect(output).toBe("123456…cdef");
  });

  it("masks Telegram Bot API URL tokens", () => {
    const input = "GET https://api.telegram.org/bot123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef/getMe HTTP/1.1";
    const output = redactSensitiveText(input, {
      mode: "tools",
      patterns: defaults,
    });
    expect(output).toBe("GET https://api.telegram.org/bot123456…cdef/getMe HTTP/1.1");
  });

  it("masks an Amazon Bedrock API key in free text", () => {
    // A made-up value in the documented shape, never a real key.
    const key = "ABSKQmVkcm9ja0FQSUtleS1maXh0dXJlLWZha2UtdmFsdWU="; // secret-scan-ok: fake fixture
    const output = redactSensitiveText(`the key is ${key} for us-east-1`, {
      mode: "tools",
      patterns: defaults,
    });
    expect(output).not.toContain(key);
    expect(output).toContain("for us-east-1");
  });

  it("redacts short tokens fully", () => {
    const input = "TOKEN=shortvalue";
    const output = redactSensitiveText(input, {
      mode: "tools",
      patterns: defaults,
    });
    expect(output).toBe("TOKEN=***");
  });

  it("redacts private key blocks", () => {
    const input = [
      "-----BEGIN PRIVATE KEY-----",
      "ABCDEF1234567890",
      "ZYXWVUT987654321",
      "-----END PRIVATE KEY-----",
    ].join("\n");
    const output = redactSensitiveText(input, {
      mode: "tools",
      patterns: defaults,
    });
    expect(output).toBe(["-----BEGIN PRIVATE KEY-----", "…redacted…", "-----END PRIVATE KEY-----"].join("\n"));
  });

  it("masks a harness session's eh_ credential, which its shell can read from its file", () => {
    const token = `eh_${"A1b2".repeat(11)}`; // secret-scan-ok: a fixture, minted nowhere
    const output = redactSensitiveText(`cat "$P1_ARC_MCP_AUTH_FILE"\n${token}`, { mode: "tools", patterns: defaults });
    expect(output).not.toContain(token);
    expect(output).not.toContain(token.slice(6, -4));
  });

  it("reads text full of PEM BEGINs that never end in one pass, and still masks each block of a chain", () => {
    const pem = new RegExp(TOKEN_SHAPE_PATTERNS.find((pattern) => pattern.startsWith("-----BEGIN")) ?? "", "g");
    // One pass per BEGIN over this would take minutes and fail the test's time limit.
    const hostile = "-----BEGIN A-----".repeat(50_000);
    const started = performance.now();
    expect(hostile.replace(pem, "x")).toBe(hostile);
    expect(performance.now() - started).toBeLessThan(1_000);
    const chain = [
      "-----BEGIN CERTIFICATE-----",
      "AAAA",
      "-----END CERTIFICATE-----",
      "-----BEGIN CERTIFICATE-----",
      "BBBB",
      "-----END CERTIFICATE-----",
    ].join("\n");
    expect(chain.replace(pem, "x")).toBe("x\nx");
  });

  it("honors custom patterns with flags", () => {
    const input = "token=abcdef1234567890ghij";
    const output = redactSensitiveText(input, {
      mode: "tools",
      patterns: ["/token=([A-Za-z0-9]+)/i"],
    });
    expect(output).toBe("token=abcdef…ghij");
  });

  it("ignores unsafe nested-repetition custom patterns", () => {
    const input = `${"a".repeat(28)}!`;
    const output = redactSensitiveText(input, {
      mode: "tools",
      patterns: ["(a+)+$"],
    });
    expect(output).toBe(input);
  });

  it("redacts large payloads with bounded regex passes", () => {
    const input = `${"x".repeat(40_000)} OPENAI_API_KEY=sk-1234567890abcdef ${"y".repeat(40_000)}`;
    const output = redactSensitiveText(input, {
      mode: "tools",
      patterns: defaults,
    });
    expect(output).toContain("OPENAI_API_KEY=sk-123…cdef");
  });

  it("skips redaction when mode is off", () => {
    const input = "OPENAI_API_KEY=sk-1234567890abcdef";
    const output = redactSensitiveText(input, {
      mode: "off",
      patterns: defaults,
    });
    expect(output).toBe(input);
  });
});
