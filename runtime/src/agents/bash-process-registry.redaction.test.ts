import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetKnownCredentialsForTests } from "../infra/exec-output-redaction.js";
import { appendOutput, drainSession, type ProcessSession } from "./bash-process-registry.js";

/**
 * local-ai #7: a credential the gateway holds never reaches a transcript
 * through a command's output, in whole chunks or split across two.
 */
const SECRET = "sk-platform-0123456789abcdef"; // secret-scan-ok -- fixture

function session(): ProcessSession {
  return {
    maxOutputChars: 100_000,
    aggregated: "",
    tail: "",
    totalOutputChars: 0,
    truncated: false,
    pendingStdout: [],
    pendingStderr: [],
  } as unknown as ProcessSession;
}

describe("exec output redaction in the process registry", () => {
  const saved = process.env.LLM_PROVIDER_PLAYER_ONE_API_KEY;
  beforeEach(() => {
    process.env.LLM_PROVIDER_PLAYER_ONE_API_KEY = SECRET;
    resetKnownCredentialsForTests();
  });
  afterEach(() => {
    if (saved === undefined) {
      delete process.env.LLM_PROVIDER_PLAYER_ONE_API_KEY;
    } else {
      process.env.LLM_PROVIDER_PLAYER_ONE_API_KEY = saved;
    }
    resetKnownCredentialsForTests();
  });

  it("masks the value in a chunk before any buffer takes it", () => {
    const s = session();
    appendOutput(s, "stdout", `LLM_PROVIDER_PLAYER_ONE_API_KEY=${SECRET}\nPATH=/usr/bin\n`);
    expect(s.aggregated).toBe(
      "LLM_PROVIDER_PLAYER_ONE_API_KEY=[REDACTED:LLM_PROVIDER_PLAYER_ONE_API_KEY]\nPATH=/usr/bin\n",
    );
    expect(s.tail).not.toContain(SECRET);
    expect(drainSession(s).stdout).not.toContain(SECRET);
  });

  it("masks a value split across two chunks in the joined output", () => {
    const s = session();
    const cut = 10;
    appendOutput(s, "stdout", `KEY=${SECRET.slice(0, cut)}`);
    appendOutput(s, "stdout", `${SECRET.slice(cut)}\n`);
    expect(s.aggregated).toBe("KEY=[REDACTED:LLM_PROVIDER_PLAYER_ONE_API_KEY]\n");
    expect(s.tail).not.toContain(SECRET);
  });

  it("masks stderr too", () => {
    const s = session();
    appendOutput(s, "stderr", `error: bad key ${SECRET}`);
    expect(s.aggregated).toBe("error: bad key [REDACTED:LLM_PROVIDER_PLAYER_ONE_API_KEY]");
    expect(drainSession(s).stderr).toBe("error: bad key [REDACTED:LLM_PROVIDER_PLAYER_ONE_API_KEY]");
  });

  it("redacts secret-named Environment= and KEY=value lines even when not in process.env", () => {
    const s = session();
    const lines = [
      "[Service]",
      "Environment=SIDECAR__SEEDPASSWORD=fake-seed-pw-value-99", // secret-scan-ok -- fixture
      'Environment="A__B__TOKEN=fake-double-under-tok-99"', // secret-scan-ok -- fixture
      "Environment=x.y.password=fake-dot-pw-value-99", // secret-scan-ok -- fixture
      "Environment=my-app-pass=fake-dash-pass-value-99", // secret-scan-ok -- fixture
      "Environment=GOG_KEYRING_PASSWORD=fake-gog-pw-value-99", // secret-scan-ok -- fixture
      "Environment=KEYBOARD=us",
      "Environment=MONKEY=banana",
      "Environment=PASSIVE=true",
      "Environment=TOKENIZER_MODEL=cl100k_base",
      "export APP_SECRET=fake-export-secret-99", // secret-scan-ok -- fixture
      "OPENAI_API_KEY=vault:{item-123}",
      "DB_PASSWORD=${DB_PASSWORD}",
      "EMPTY_PASSWORD=",
    ].join("\n");
    appendOutput(s, "stdout", `${lines}\n`);
    expect(s.aggregated).not.toContain("fake-seed-pw-value-99");
    expect(s.aggregated).not.toContain("fake-double-under-tok-99");
    expect(s.aggregated).not.toContain("fake-dot-pw-value-99");
    expect(s.aggregated).not.toContain("fake-dash-pass-value-99");
    expect(s.aggregated).not.toContain("fake-gog-pw-value-99");
    expect(s.aggregated).not.toContain("fake-export-secret-99");
    expect(s.aggregated).toContain("Environment=SIDECAR__SEEDPASSWORD=[REDACTED:SIDECAR__SEEDPASSWORD]");
    expect(s.aggregated).toContain('Environment="A__B__TOKEN=[REDACTED:A__B__TOKEN]"');
    expect(s.aggregated).toContain("Environment=x.y.password=[REDACTED:x.y.password]");
    expect(s.aggregated).toContain("Environment=my-app-pass=[REDACTED:my-app-pass]");
    expect(s.aggregated).toContain("Environment=GOG_KEYRING_PASSWORD=[REDACTED:GOG_KEYRING_PASSWORD]");
    expect(s.aggregated).toContain("export APP_SECRET=[REDACTED:APP_SECRET]");
    expect(s.aggregated).toContain("Environment=KEYBOARD=us");
    expect(s.aggregated).toContain("Environment=MONKEY=banana");
    expect(s.aggregated).toContain("Environment=PASSIVE=true");
    expect(s.aggregated).toContain("Environment=TOKENIZER_MODEL=cl100k_base");
    expect(s.aggregated).toContain("OPENAI_API_KEY=vault:{item-123}");
    expect(s.aggregated).toContain("DB_PASSWORD=${DB_PASSWORD}");
    expect(s.aggregated).toContain("EMPTY_PASSWORD=");
    expect(drainSession(s).stdout).not.toContain("fake-seed-pw-value-99");
  });

  it("redacts a secret-named assignment value split across two chunks", () => {
    const s = session();
    appendOutput(s, "stdout", "Environment=SIDECAR__SEEDPASSWORD=fake-split-first"); // secret-scan-ok -- fixture
    appendOutput(s, "stdout", "-second-half-99\nEnvironment=KEYBOARD=us\n");
    expect(s.aggregated).not.toContain("fake-split-first");
    expect(s.aggregated).not.toContain("-second-half-99");
    expect(s.aggregated).toContain("Environment=SIDECAR__SEEDPASSWORD=[REDACTED:SIDECAR__SEEDPASSWORD]\n");
    expect(s.aggregated).toContain("Environment=KEYBOARD=us\n");
  });

  it("redacts a secret-named assignment split at '=' or inside the key", () => {
    const s1 = session();
    appendOutput(s1, "stdout", "Environment=SIDECAR__SEEDPASSWORD=");
    appendOutput(s1, "stdout", "fake-after-eq-99\n");
    expect(s1.aggregated).toBe("Environment=SIDECAR__SEEDPASSWORD=[REDACTED:SIDECAR__SEEDPASSWORD]\n");
    expect(drainSession(s1).stdout).toBe("Environment=SIDECAR__SEEDPASSWORD=[REDACTED:SIDECAR__SEEDPASSWORD]\n");

    const s2 = session();
    appendOutput(s2, "stdout", "Environment=SIDECAR__SEEDPASS");
    appendOutput(s2, "stdout", "WORD=fake-mid-key-99\n"); // secret-scan-ok -- fixture
    expect(s2.aggregated).toBe("Environment=SIDECAR__SEEDPASSWORD=[REDACTED:SIDECAR__SEEDPASSWORD]\n");
  });
});
