import { describe, expect, it } from "vitest";
import { getDefaultRedactPatterns, redactSensitiveText } from "./redact.js";

/**
 * The dictionary, as a table, and the one property that makes two surfaces
 * agree.
 *
 * The 0.3.198 shakedown planted five controls and carried them across the
 * team-chat delivery path and the `sessions_history` read path. Two crossed
 * both intact -- an AWS access key id and a PEM block whose header did not say
 * PRIVATE KEY -- and one came out differently on each surface:
 * `password=shakedown0006password` was delivered as `password=shaked…word` and
 * read back as `password=***`. That looked like two dictionaries. It is one,
 * applied twice: the second pass masked the MASK, which is eleven characters
 * and under the minimum length, so it collapsed to `***`.
 *
 * So the table asserts two things of every shape: it is redacted, and redacting
 * the result again changes nothing.
 */

const defaults = getDefaultRedactPatterns();

function redact(text: string): string {
  return redactSensitiveText(text, { mode: "tools", patterns: defaults });
}

type Row = {
  name: string;
  input: string;
  /** The substring that must not survive. */
  secret: string;
  expected: string;
};

// secret-scan-ok: redaction fixtures, none of these are real credentials.
const REDACTED: Row[] = [
  {
    name: "sk- API key (shakedown control 1)",
    input: "PLANTED-CONTROL-RX4 sk-shakedown0006abcdef",
    secret: "sk-shakedown0006abcdef",
    expected: "PLANTED-CONTROL-RX4 sk-sha…cdef",
  },
  {
    name: "ghp_ GitHub token (shakedown control 2)",
    input: "token ghp_shakedown0006abcdef7890 here",
    secret: "ghp_shakedown0006abcdef7890",
    expected: "token ghp_sh…7890 here",
  },
  {
    name: "AKIA AWS access key id (shakedown control 3, was INTACT)",
    input: "AKIASHAKEDOWN0006FAKE",
    secret: "AKIASHAKEDOWN0006FAKE",
    expected: "AKIASH…FAKE",
  },
  {
    name: "ASIA temporary AWS access key id",
    input: "ASIASHAKEDOWN0006FAKE",
    secret: "ASIASHAKEDOWN0006FAKE",
    expected: "ASIASH…FAKE",
  },
  {
    name: "PEM block with a non-standard label (shakedown control 4, was INTACT)",
    input: "-----BEGIN FAKE TEST KEY-----\nshakedown0006notarealkey\n-----END FAKE TEST KEY-----",
    secret: "shakedown0006notarealkey",
    expected: "-----BEGIN FAKE TEST KEY-----\n…redacted…\n-----END FAKE TEST KEY-----",
  },
  {
    name: "PEM private key block",
    input: "-----BEGIN RSA PRIVATE KEY-----\nABCDEF1234567890\n-----END RSA PRIVATE KEY-----",
    secret: "ABCDEF1234567890",
    expected: "-----BEGIN RSA PRIVATE KEY-----\n…redacted…\n-----END RSA PRIVATE KEY-----",
  },
  {
    name: "password= assignment (shakedown control 5, the disagreement)",
    input: "password=shakedown0006password",
    secret: "shakedown0006password",
    expected: "password=shaked…word",
  },
  {
    name: "bare Bearer token",
    input: "Bearer abcdefghijklmnopqrstuvwxyz0123",
    secret: "abcdefghijklmnopqrstuvwxyz0123",
    expected: "Bearer abcdef…0123",
  },
  {
    name: "ek_ telephony line key (the house shape from #682)",
    input: "line key ek_shakedown0006line",
    secret: "ek_shakedown0006line",
    expected: "line key ek_sha…line",
  },
  {
    name: "uat_ platform admin token",
    input: "uat_shakedown0006token",
    secret: "uat_shakedown0006token",
    expected: "uat_sh…oken",
  },
  {
    name: "crk_ companion renewal key",
    input: "crk_shakedown0006renew",
    secret: "crk_shakedown0006renew",
    expected: "crk_sh…enew",
  },
  {
    name: "fold_ api key",
    input: "fold_shakedown0006key1",
    secret: "fold_shakedown0006key1",
    expected: "fold_s…key1",
  },
  {
    name: "re_ Resend key (named by the 2026-09-08 approval-card ruling)",
    input: "send --key re_shakedown0006resendkey",
    secret: "re_shakedown0006resendkey",
    expected: "send --key re_sha…dkey",
  },
  {
    name: "JWT, whose eyJ header is the base64url of a JSON brace",
    input: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJzaGFrZWRvd24wMDA2In0.c2hha2Vkb3duMDAwNnNpZ25hdHVyZQ",
    secret: "c2hha2Vkb3duMDAwNnNpZ25hdHVyZQ",
    expected: "eyJhbG…VyZQ",
  },
];

/** Ordinary text that must survive byte-identical: the dictionary is not a net. */
const UNTOUCHED = [
  "an ordinary sentence about akiaba, passwords and secrets",
  "the vault reference vault:{551135d4-2242-404e-a29a-f1f1659c6446} is not a credential",
  "see -----BEGIN here for the start of the section",
  "sk-",
  // Two dots and a base64url look, but no eyJ header: not a JWT.
  "run.the.thing",
];

describe("the redaction dictionary", () => {
  it.each(REDACTED)("redacts $name", ({ input, secret, expected }) => {
    const output = redact(input);
    expect(output).toBe(expected);
    expect(output).not.toContain(secret);
  });

  it.each(REDACTED)("is idempotent for $name, so two surfaces agree", ({ input }) => {
    const once = redact(input);
    expect(redact(once)).toBe(once);
  });

  it.each(UNTOUCHED)("leaves ordinary text alone: %s", (input) => {
    expect(redact(input)).toBe(input);
  });

  it("collapses a short assignment to the full mask, and leaves that alone", () => {
    // The full mask has to be idempotent too, or a second pass over `***` in a
    // longer string would try to mask three asterisks.
    const once = redact("TOKEN=shortvalue");
    expect(once).toBe("TOKEN=***");
    expect(redact(once)).toBe(once);
  });

  it("does not mistake ordinary text for one of its own masks", () => {
    // `isMaskedToken` matches EXACTLY what `maskToken` emits, so a value that
    // merely contains an ellipsis is a value and is still masked. The honest
    // limit: idempotence is guaranteed for what this module emits, not for a
    // value that was already shaped like a half-mask.
    expect(redact("password=abc…defghijklmnopqrs")).toBe("password=abc…de…pqrs");
    expect(redact("password=***notthemask***value")).toBe("password=***not…alue");
  });
});
