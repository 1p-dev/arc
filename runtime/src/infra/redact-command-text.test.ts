import { describe, expect, it } from "vitest";
import { findVaultReferenceOccurrences } from "../vault/agent-exec-use.js";
import {
  COMMAND_HASH_LENGTH,
  formatRedactedCommand,
  hashCommandText,
  maskSecretShapes,
  redactCommandText,
} from "./redact-command-text.js";

// The shape of the command from the 2026-09-03 incident (#682), with a token
// that is not a real credential but matches the live `ek_` line-key shape.
const LINE_KEY = "ek_live_9f31c4a7b2e84d5f8c1a6b3d";
const WEBHOOK_SECRET = "wh_s3cr3t_value_that_must_never_appear_at_all";
const INCIDENT_COMMAND = `printf '%s' '${WEBHOOK_SECRET}' | /usr/local/bin/easy-vault import --name line-webhook`;

describe("redactCommandText", () => {
  it("removes a quoted secret and keeps the shape of the command", () => {
    const { text } = redactCommandText(INCIDENT_COMMAND);
    expect(text).not.toContain(WEBHOOK_SECRET);
    expect(text).toBe(
      `printf '<redacted 2 chars>' '<redacted ${WEBHOOK_SECRET.length} chars>' | /usr/local/bin/easy-vault import --name line-webhook`,
    );
  });

  it("masks a token shape that is not quoted", () => {
    const { text } = redactCommandText(`easy-vault import --value ${LINE_KEY}`);
    expect(text).not.toContain(LINE_KEY);
    expect(text).toContain("ek_liv");
    expect(text).toContain("…");
  });

  it("redacts double-quoted literals too", () => {
    const { text } = redactCommandText(`curl -H "Authorization: Bearer ${LINE_KEY}" https://api.test`);
    expect(text).not.toContain(LINE_KEY);
    expect(text).toBe('curl -H "<redacted 54 chars>" https://api.test');
  });

  it("keeps an empty literal, which can hide nothing", () => {
    expect(redactCommandText("sed -i '' s/a/b/ file").text).toBe("sed -i '' s/a/b/ file");
  });

  it("keeps a quoted program visible as the first token", () => {
    const { text } = redactCommandText(`'/opt/my tools/deploy' 'staging'`);
    expect(text).toBe(`'/opt/my tools/deploy' '<redacted 7 chars>'`);
  });

  it("does not let an unterminated quote escape redaction", () => {
    const { text } = redactCommandText(`echo 'oops ${LINE_KEY}`);
    expect(text).not.toContain(LINE_KEY);
    expect(text).toBe(`echo '<redacted ${`oops ${LINE_KEY}`.length} chars>`);
  });

  it("treats an escaped quote inside a double-quoted literal as content", () => {
    // The count is of the literal's SOURCE characters (`a\\"b`), so the escape
    // is counted as written rather than as the shell would resolve it. The
    // number is a size hint, and counting the source keeps it deterministic.
    const { text } = redactCommandText('run "a\\"b" tail');
    expect(text).toBe('run "<redacted 4 chars>" tail');
  });

  it("does not treat a backslash-escaped quote outside quotes as a literal opener", () => {
    const { text } = redactCommandText("echo \\'plain tail");
    expect(text).toBe("echo \\'plain tail");
  });

  it("redacts every literal, so a short secret has no exemption", () => {
    const { text } = redactCommandText("login --pass 'hunter2'");
    expect(text).not.toContain("hunter2");
    expect(text).toBe("login --pass '<redacted 7 chars>'");
  });
});

describe("hashCommandText", () => {
  it("is stable for one command and distinct between commands", () => {
    expect(hashCommandText(INCIDENT_COMMAND)).toBe(hashCommandText(INCIDENT_COMMAND));
    expect(hashCommandText(INCIDENT_COMMAND)).not.toBe(hashCommandText(`${INCIDENT_COMMAND} `));
    expect(hashCommandText(INCIDENT_COMMAND)).toHaveLength(COMMAND_HASH_LENGTH);
  });

  it("never reveals the command it names", () => {
    const hash = hashCommandText(INCIDENT_COMMAND);
    expect(hash).toMatch(/^[0-9a-f]{8}$/u);
    expect(INCIDENT_COMMAND).not.toContain(hash);
  });
});

describe("formatRedactedCommand", () => {
  it("appends the hash so a request and its completion name the same command", () => {
    const rendered = formatRedactedCommand(INCIDENT_COMMAND);
    expect(rendered).toContain(`[#${hashCommandText(INCIDENT_COMMAND)}]`);
    expect(rendered).not.toContain(WEBHOOK_SECRET);
  });
});

describe("maskSecretShapes", () => {
  it("masks the Easy prefixes that #682 leaked", () => {
    for (const token of [LINE_KEY, "uat_9f31c4a7b2e84d5f8c1a6b3d", "fold_9f31c4a7b2e84d5f8c1a6b3d"]) {
      const masked = maskSecretShapes(`value ${token} end`);
      expect(masked, token).not.toContain(token);
      expect(masked, token).toContain("…");
    }
  });

  it("masks bearer tokens and credential assignments", () => {
    expect(maskSecretShapes("Authorization: Bearer abcdef1234567890ghij")).not.toContain("abcdef1234567890ghij");
    expect(maskSecretShapes("credential=abcdef1234567890ghij")).not.toContain("abcdef1234567890ghij");
  });

  it("leaves a Vault reference legible, because a reference is not a secret", () => {
    const ref = "vault:{01234567-89ab-cdef-0123-456789abcdef}";
    expect(maskSecretShapes(`{"ref":"${ref}"}`)).toContain(ref);
    expect(maskSecretShapes(`EASY_API_KEY=${ref}`)).toContain(ref);
  });

  it("agrees with the Vault module about what a reference looks like", () => {
    // Parity control for the pattern copied into redact-command-text.ts: this
    // fails if either side's shape drifts.
    const corpus = [
      "vault:{01234567-89ab-cdef-0123-456789abcdef}",
      "vault:{my-item-name}",
      "vault:01234567-89ab-cdef-0123-456789abcdef",
    ];
    for (const ref of corpus) {
      expect(findVaultReferenceOccurrences(ref), ref).toHaveLength(1);
      expect(maskSecretShapes(`TOKEN=${ref}`), ref).toContain(ref);
    }
  });

  it("still masks a secret sitting next to a reference", () => {
    const masked = maskSecretShapes(`ref vault:{item-a} key ${LINE_KEY} end`);
    expect(masked).toContain("vault:{item-a}");
    expect(masked).not.toContain(LINE_KEY);
  });

  it("keeps structured output readable while masking the token inside it", () => {
    const output = `{"ref":"vault:{item-a}","token":"${LINE_KEY}"}`;
    const masked = maskSecretShapes(output);
    expect(masked).not.toContain(LINE_KEY);
    expect(masked).toContain('"ref":"vault:{item-a}"');
  });
});
