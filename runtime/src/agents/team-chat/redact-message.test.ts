import { describe, expect, it } from "vitest";
import { redactSensitiveText } from "../../logging/redact.js";
import { redactTeamChatMessage } from "./runtime-thread.js";

/**
 * 0.3.197 shakedown, abnormality 14. The driver planted
 * `CONTROL-TOKEN sk-shakedown-…-planted-for-scan` in a teammate delivery. It
 * came back from `oc_sessions_history` as `sk-sha…scan` under a "sensitive
 * content redacted" notice, and arrived in the driver's chat over team chat
 * COMPLETE AND UNREDACTED. One string, two ways into another agent's context,
 * two behaviours.
 *
 * The record decides which way to close it. `sessions_history` redacts because
 * of the reason written in its own code -- "prevents sensitive data leakage via
 * sessions_history" (OC-07) -- and `logging.redactSensitive` describes the mode
 * as masking sensitive payload fields in shared output. Both are about content
 * crossing out of the session that wrote it into one that reads it, which is
 * precisely what a teammate delivery is. So both redact, and these pins say
 * they agree on the same string.
 */

const PLANTED = "CONTROL-TOKEN sk-shakedown-NOTAREALSECRET-4c1f9d2e-planted-for-scan";

describe("a teammate message carrying a secret-shaped string", () => {
  it("masks the shakedown's own planted control", () => {
    const { text, redacted } = redactTeamChatMessage(`Verdict 2.1 passed. ${PLANTED}`);

    expect(redacted).toBe(true);
    expect(text).not.toContain(PLANTED);
    expect(text).toContain("Verdict 2.1 passed.");
  });

  it("agrees with the read path on the same string", () => {
    // The two surfaces the shakedown found disagreeing. `sessions_history`
    // sanitises with exactly this function, so comparing against it is the
    // agreement, not a restatement of the pattern list.
    const { text } = redactTeamChatMessage(PLANTED);

    expect(text.startsWith(redactSensitiveText(PLANTED))).toBe(true);
  });

  it("tells the recipient it happened, in the message it reads", () => {
    const { text } = redactTeamChatMessage(PLANTED);

    expect(text).toContain("[Notice: sensitive content redacted before delivery.]");
  });

  it.each([
    ["an openai-shaped key", "here you go: sk-abcd1234efgh5678"],
    ["a bearer header", "Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345"],
    ["an env assignment", 'API_TOKEN="hunter2-hunter2-hunter2"'],
    ["a Player One telephony line key", "the line key is ek_abcd1234efgh"],
  ])("masks %s", (_label, message) => {
    const { text, redacted } = redactTeamChatMessage(message);

    expect(redacted).toBe(true);
    expect(text).toContain("Notice: sensitive content redacted");
  });

  it("leaves an ordinary message exactly as the sender wrote it", () => {
    const message = "Lane 2.1 is green. The receiver answered on its next turn, once.";
    const { text, redacted } = redactTeamChatMessage(message);

    expect(redacted).toBe(false);
    // Byte-identical, and no notice bolted onto a message that needed none.
    expect(text).toBe(message);
  });

  it("does not mistake an ordinary hyphenated word for a token", () => {
    const { redacted } = redactTeamChatMessage("the sk-team will review it");

    expect(redacted).toBe(false);
  });
  // A-1125-62: a lead's "its key: agent:main:aa:…" reached its worker as `agent:…7b`. The ENV-assignment pattern
  // reads "key:" case-insensitively, and a session key is an address, never a secret.
  it("passes a session key named after 'key:' or 'token=' untouched", () => {
    for (const message of [
      "When done, tell the launcher. Its key: agent:main:aa:19b1fa71-d094-4a00-b391-fbb7a67b4e7b",
      "session key=agent:general:subagent:a2a-21035f2d-891c-48bf-abef-88341e15e123, then report",
      "Token: agent:arc-coder:acp:972391cf-98b9-402e-9575-658a0d8b68c6", // secret-scan-ok -- a session key, the point of the test
    ]) {
      const { text, redacted } = redactTeamChatMessage(message);

      expect(redacted).toBe(false);
      expect(text).toBe(message);
    }
  });

  it("still masks a real secret after 'key:', beside a session key", () => {
    const message = "API key: hunter2-correct-horse-battery for agent:main:aa:19b1fa71-d094-4a00-b391-fbb7a67b4e7b";
    const { text, redacted } = redactTeamChatMessage(message);

    expect(redacted).toBe(true);
    expect(text).not.toContain("hunter2-correct-horse-battery");
    expect(text).toContain("agent:main:aa:19b1fa71-d094-4a00-b391-fbb7a67b4e7b");
  });

  it("masks a value that only starts like a session key", () => {
    // Spaces, quotes and other non-key characters end the value, so this is not a session key's shape.
    const planted = "password=agent:x:s3cr3t!pa$$word-long-enough"; // secret-scan-ok -- a planted fake
    const { text } = redactTeamChatMessage(planted);

    expect(text).not.toContain("s3cr3t!pa$$word-long-enough");
  });
});

// T-9d2f6b3e1a54: sightings where the team-chat scrubber replaced plain words,
// booleans, numbers, paths, cookie names, or query parameters with `***`.
describe("T-9d2f6b3e1a54: plain words and identifiers stay intact while real secrets mask", () => {
  it("sighting 1: leaves product names and prose after 'key:' untouched", () => {
    for (const message of [
      "client key: CLIProxyAPI has no usage route on that host",
      "Blocked on the key: Vault won't show me the entry without approval",
    ]) {
      const { text, redacted } = redactTeamChatMessage(message);
      expect(redacted, message).toBe(false);
      expect(text, message).toBe(message);
    }
  });

  it("sighting 2: leaves durations, -key.ts paths, and provider mappings untouched", () => {
    for (const message of [
      "Re-checking the same key: 24 h cooldown still applies",
      "See key: runtime/src/auth/api-key.ts and secret: ./src/provider-key.ts", // secret-scan-ok: sighting fixture, file paths not credentials
      "Mapping:\n- claude-api-key: Anthropic API\n- codex-api-key: OpenAI API",
    ]) {
      const { text, redacted } = redactTeamChatMessage(message);
      expect(redacted, message).toBe(false);
      expect(text, message).toBe(message);
    }
  });

  it("sighting 3: leaves YAML and code booleans after secret/credentials names untouched", () => {
    for (const message of [
      "Review finding: holdsLegacySecret=false skips the legacy branch",
      "In workflow.yml, `holdsLegacySecret=false` and `persist-credentials: false` are set.",
      "actions/checkout uses persist-credentials: false on that job",
    ]) {
      const { text, redacted } = redactTeamChatMessage(message);
      expect(redacted, message).toBe(false);
      expect(text, message).toBe(message);
    }
  });

  it("sighting 4: leaves fold oauth state cookie names and plain token query params untouched", () => {
    for (const message of [
      "The handler sets the fold_oauth_state cookie before redirecting.",
      "Check FOLD_OAUTH_STATE and fold_oauth_state_cookie in the callback.",
      "The redirect passes the query parameter /callback?token=state&next=/home.", // secret-scan-ok: sighting fixture, plain query param not a credential
      "Verify ?token=code and ?token=<token> on the OAuth callback route.",
      "Mentioning fold_indexing, fold_relocate, and re_authenticate_session in notes.",
    ]) {
      const { text, redacted } = redactTeamChatMessage(message);
      expect(redacted, message).toBe(false);
      expect(text, message).toBe(message);
    }
  });

  it("keeps plain words, numbers, paths, and sentences after key-like labels untouched", () => {
    for (const message of [
      "Primary key: id",
      "credentials: same-origin",
      "API key: stored in the vault",
      "Password: required for login",
      "token: 512 max",
      "API_KEY=vault:{551135d4-2242-404e-a29a-f1f1659c6446}",
      "TOKEN=$MY_RUNTIME_TOKEN",
    ]) {
      const { text, redacted } = redactTeamChatMessage(message);
      expect(redacted, message).toBe(false);
      expect(text, message).toBe(message);
    }
  });

  it("still masks real secret shapes, high-entropy values after key:, and real-looking passwords", () => {
    // Built dynamically at test time so no secret literal sits in source.
    const skKey = ["sk", "proj", "aB3dE5fG7hI9jK1lM3nO5pQ7rS9tU1vW"].join("-");
    const ghpToken = ["ghp", "aB3dE5fG7hI9jK1lM3nO5pQ7rS9tU1vW3xY5"].join("_");
    const glpatToken = ["glpat", "aB3dE5fG7hI9jK1lM3nO5p"].join("-");
    const jwt = [
      ["eyJ", "hbGciOiJIUzI1NiJ9"].join(""),
      ["eyJ", "zdWIiOiJ0ZXN0MTIzNCJ9"].join(""),
      ["c2ln", "bmF0dXJlMDEyMzQ1Njc4OQ"].join(""),
    ].join(".");
    const highEntropy = ["k9M2xP7q", "L4vN8wR1", "tY5zB3cF", "6hJ0dG8s"].join("");
    const realPassword = ["P@ss", "w0rd!", "2026"].join("");
    const longPassphrase = ["correct", "horse", "battery", "staple"].join("");
    const foldKey = ["fold", "aB3dE5fG7hI9jK1lM3nO5pQ7"].join("_");

    const cases: Array<[string, string, string]> = [
      ["sk- API key", `leaked ${skKey} in output`, skKey],
      ["ghp_ GitHub token", `token ${ghpToken} here`, ghpToken],
      ["glpat- GitLab token", `gitlab ${glpatToken} here`, glpatToken],
      ["JWT", `auth ${jwt} sent`, jwt],
      ["real fold_ key", `fold key ${foldKey} active`, foldKey],
      ["high-entropy value after key:", `API key: ${highEntropy} for prod`, highEntropy],
      [
        "high-entropy token query param",
        `https://example.test/cb?${["token", highEntropy].join("=")}&state=ok`,
        highEntropy,
      ],
      ["real-looking password=", `login password=${realPassword} failed`, realPassword],
      ["long passphrase password=", `login password=${longPassphrase} failed`, longPassphrase],
    ];

    for (const [label, message, secret] of cases) {
      const { text, redacted } = redactTeamChatMessage(message);
      expect(redacted, label).toBe(true);
      expect(text, label).not.toContain(secret);
      expect(text, label).toContain("[Notice: sensitive content redacted before delivery.]");
      // Agreements with redactSensitiveText and idempotence.
      const deliveredBody = text.replace("\n\n[Notice: sensitive content redacted before delivery.]", "");
      expect(deliveredBody, label).toBe(redactSensitiveText(message));
      expect(redactSensitiveText(deliveredBody), `${label} idempotence`).toBe(deliveredBody);
    }

    // URL query param masking keeps sibling non-secret params readable.
    const urlResult = redactTeamChatMessage(`https://example.test/cb?${["token", highEntropy].join("=")}&state=ok`);
    expect(urlResult.text).toContain("&state=ok");
  });
});
