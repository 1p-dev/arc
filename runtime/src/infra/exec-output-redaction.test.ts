import { describe, expect, it } from "vitest";
import { isCredentialEnvironmentKey, isCredentialShapedEnvironmentKey } from "../vault/platform-credential-env.js";
import {
  collectKnownCredentials,
  longestKnownCredentialLength,
  redactCredentialAssignments,
  redactKnownCredentials,
} from "./exec-output-redaction.js";

/**
 * local-ai #7. An environment listing's name-based mask knew TOKEN, PASSWORD
 * and SECRET, and a platform API key under another name went into a transcript.
 */
describe("credential-shaped environment names", () => {
  it("recognises the platform's provider keys and the common credential spellings", () => {
    for (const name of [
      "LLM_PROVIDER_PLAYER_ONE_API_KEY",
      "OPENAI_API_KEY",
      "ANTHROPIC_APIKEY",
      "GITHUB_TOKEN",
      "DB_PASSWORD",
      "SMTP_PASSWD",
      "AWS_SECRET_ACCESS_KEY",
      "STRIPE_CLIENT_SECRET",
      "DEPLOY_PRIVATE_KEY",
      "GOOGLE_CREDENTIALS",
      "SOME_SERVICE_CREDENTIAL",
      "GOG_KEYRING_PASSWORD",
      "GROQ_API_KEY",
      "FOLD_TOKEN",
      "secret",
      "token",
    ]) {
      expect(isCredentialEnvironmentKey(name), name).toBe(true);
    }
  });

  it("recognises compound and alternate-separator secret names by shape", () => {
    for (const name of [
      "SIDECAR__SEEDPASSWORD",
      "SIDECAR__ADMININSTANCETOKEN",
      "SIDECAR__INTERNALSECRET",
      "FOO__SEEDPASSWORD",
      "A__B__TOKEN",
      "A__B__PASSWORD",
      "A__B__PASS",
      "A__B__SECRET",
      "A__B__KEY",
      "A__B__CREDENTIAL",
      "x.y.password",
      "x.y.pass",
      "x.y.secret",
      "x.y.token",
      "x.y.key",
      "x.y.credential",
      "service-db-password",
      "service-db-pass",
      "service-secret",
      "service-token",
      "service-signing-key",
      "service-credential",
      "DBPASS",
      "SEEDPASS",
      "APPSECRET",
      "AUTHTOKEN",
      "SIGNINGKEY",
      "MASTERKEY",
      "CLIENTCREDENTIAL",
      "MY_PASSPHRASE",
      "PIN_PASSCODE",
    ]) {
      expect(isCredentialShapedEnvironmentKey(name), name).toBe(true);
    }
  });

  it("leaves ordinary variables and plain words alone", () => {
    for (const name of [
      "PATH",
      "HOME",
      "SSH_AUTH_SOCK",
      "TOKENIZER",
      "TOKENIZER_MODEL",
      "MAX_TOKENS",
      "PROMPT_TOKENS",
      "PLAYER_ONE_PUBLIC_URL",
      "SECRETARY",
      "SECRETARY_NAME",
      "KEYBOARD",
      "KEYBOARD_LAYOUT",
      "MY_KEYBOARD",
      "KEYNOTE",
      "KEYMAP",
      "KEYWORD",
      "KEY_ID",
      "KEY_PATH",
      "MONKEY",
      "CHAOS_MONKEY",
      "DONKEY",
      "TURKEY",
      "HOCKEY",
      "TURNKEY",
      "PASSIVE",
      "FTP_PASSIVE",
      "PASSENGER",
      "BYPASS",
      "AUTH_BYPASS",
      "COMPASS",
      "TESTS_PASSED",
      "NODE_ENV",
    ]) {
      expect(isCredentialShapedEnvironmentKey(name), name).toBe(false);
    }
  });
});

describe("redacting known credential values from a command's output", () => {
  const env = {
    LLM_PROVIDER_PLAYER_ONE_API_KEY: "sk-platform-0123456789abcdef", // secret-scan-ok -- fixture
    GITHUB_TOKEN: "ghp_abcdefghijklmnop", // secret-scan-ok -- fixture
    SHORT_TOKEN: "abc", // too short to be a secret: never masked
    PLAYER_ONE_PUBLIC_URL: "https://tenant.example",
  };

  it("collects the credential-named values long enough to be secrets, longest first", () => {
    expect(collectKnownCredentials(env)).toEqual([
      { name: "LLM_PROVIDER_PLAYER_ONE_API_KEY", value: "sk-platform-0123456789abcdef" },
      { name: "GITHUB_TOKEN", value: "ghp_abcdefghijklmnop" },
    ]);
    expect(longestKnownCredentialLength(collectKnownCredentials(env))).toBe("sk-platform-0123456789abcdef".length);
  });

  it("replaces every occurrence with a marker naming the variable, never the value", () => {
    const credentials = collectKnownCredentials(env);
    const listing = [
      "PATH=/usr/bin",
      "LLM_PROVIDER_PLAYER_ONE_API_KEY=sk-platform-0123456789abcdef",
      "GITHUB_TOKEN=ghp_abcdefghijklmnop",
      'curl -H "Authorization: Bearer sk-platform-0123456789abcdef"',
      "SHORT_TOKEN=abc",
    ].join("\n");
    const redacted = redactKnownCredentials(listing, credentials);
    expect(redacted).not.toContain("sk-platform-0123456789abcdef");
    expect(redacted).not.toContain("ghp_abcdefghijklmnop");
    expect(redacted).toContain("LLM_PROVIDER_PLAYER_ONE_API_KEY=[REDACTED:LLM_PROVIDER_PLAYER_ONE_API_KEY]");
    expect(redacted).toContain("Bearer [REDACTED:LLM_PROVIDER_PLAYER_ONE_API_KEY]");
    expect(redacted).toContain("GITHUB_TOKEN=[REDACTED:GITHUB_TOKEN]");
    expect(redacted).toContain("SHORT_TOKEN=abc");
    expect(redacted).toContain("PATH=/usr/bin");
  });

  it("returns the text untouched when nothing is known or nothing matches", () => {
    expect(redactKnownCredentials("plain output", [])).toBe("plain output");
    expect(redactKnownCredentials("plain output", collectKnownCredentials(env))).toBe("plain output");
    expect(redactKnownCredentials("", collectKnownCredentials(env))).toBe("");
  });
});

describe("redacting secret-named KEY=value assignments in command output", () => {
  it("redacts systemd Environment= and plain KEY=value lines across separator styles", () => {
    const output = [
      'Environment="FOO=bar" "SIDECAR__SEEDPASSWORD=fake seed secret" "KEYBOARD=us"', // secret-scan-ok -- fixture
      "Environment=SIDECAR__SEEDPASSWORD=fake-seed-pw-1234", // secret-scan-ok -- fixture
      "A__B__TOKEN=fake-ab-token-1234", // secret-scan-ok -- fixture
      "x.y.password=fake-dot-pw-1234", // secret-scan-ok -- fixture
      "my-app-pass='fake-dash-pass-1234'", // secret-scan-ok -- fixture
      "MONKEY=banana",
      "PASSIVE=1",
      "TOKENIZER_MODEL=o200k_base",
      "SESSION_KEY=agent:main:aa:12345",
      "OPENAI_API_KEY=vault:{ref-1}",
      "DB_PASSWORD=${DB_PASSWORD}",
      "ALREADY=[REDACTED:ALREADY]",
    ].join("\n");

    const redacted = redactCredentialAssignments(output).text;
    expect(redacted).not.toContain("fake seed secret");
    expect(redacted).not.toContain("fake-seed-pw-1234");
    expect(redacted).not.toContain("fake-ab-token-1234");
    expect(redacted).not.toContain("fake-dot-pw-1234");
    expect(redacted).not.toContain("fake-dash-pass-1234");
    expect(redacted).toContain(
      'Environment="FOO=bar" "SIDECAR__SEEDPASSWORD=[REDACTED:SIDECAR__SEEDPASSWORD]" "KEYBOARD=us"',
    );
    expect(redacted).toContain("Environment=SIDECAR__SEEDPASSWORD=[REDACTED:SIDECAR__SEEDPASSWORD]");
    expect(redacted).toContain("A__B__TOKEN=[REDACTED:A__B__TOKEN]");
    expect(redacted).toContain("x.y.password=[REDACTED:x.y.password]");
    expect(redacted).toContain("my-app-pass='[REDACTED:my-app-pass]'");
    expect(redacted).toContain("MONKEY=banana");
    expect(redacted).toContain("PASSIVE=1");
    expect(redacted).toContain("TOKENIZER_MODEL=o200k_base");
    expect(redacted).toContain("SESSION_KEY=agent:main:aa:12345");
    expect(redacted).toContain("OPENAI_API_KEY=vault:{ref-1}");
    expect(redacted).toContain("DB_PASSWORD=${DB_PASSWORD}");
    expect(redacted).toContain("ALREADY=[REDACTED:ALREADY]");
    // Idempotent on a second pass.
    expect(redactCredentialAssignments(redacted).text).toBe(redacted);
  });
});
