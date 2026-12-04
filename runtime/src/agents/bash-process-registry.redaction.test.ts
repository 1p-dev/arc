import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetKnownCredentialsForTests } from "../infra/exec-output-redaction.js";
import {
  appendOutput,
  drainSession,
  flushPendingOutput,
  markExited,
  type ProcessSession,
} from "./bash-process-registry.js";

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
    appendOutput(s2, "stdout", "Environment=SIDECAR__SEED");
    appendOutput(s2, "stdout", "PASSWORD=fake-mid-key-99\n"); // secret-scan-ok -- fixture
    expect(s2.aggregated).toBe("Environment=SIDECAR__SEEDPASSWORD=[REDACTED:SIDECAR__SEEDPASSWORD]\n");
    expect(drainSession(s2).stdout).toBe("Environment=SIDECAR__SEEDPASSWORD=[REDACTED:SIDECAR__SEEDPASSWORD]\n");
  });

  it("redacts split keys and deferred known-prefix values in both aggregated and poll (drainSession) output", () => {
    const s1 = session();
    appendOutput(s1, "stdout", "TOK");
    appendOutput(s1, "stdout", "EN=xxsecret1\n");
    expect(s1.aggregated).toBe("TOKEN=[REDACTED:TOKEN]\n");
    expect(drainSession(s1).stdout).toBe("TOKEN=[REDACTED:TOKEN]\n");

    const s2 = session();
    appendOutput(s2, "stdout", "TOKEN");
    appendOutput(s2, "stdout", "=xxsecret2\n");
    expect(s2.aggregated).toBe("TOKEN=[REDACTED:TOKEN]\n");
    expect(drainSession(s2).stdout).toBe("TOKEN=[REDACTED:TOKEN]\n");

    // Known credential prefix deferred on chunk 1, turns out not to be the known credential on chunk 2.
    const s3 = session();
    appendOutput(s3, "stdout", "API_TOKEN=sk-"); // secret-scan-ok -- fixture
    expect(drainSession(s3).stdout).toBe("API_TOKEN=");
    appendOutput(s3, "stdout", "xxsecretunknown\n");
    expect(s3.aggregated).toBe("API_TOKEN=[REDACTED:API_TOKEN]\n");
    expect(drainSession(s3).stdout).toBe("[REDACTED:API_TOKEN]\n");

    // Deferred prefix flushed cleanly on process exit if no second chunk arrives.
    const s4 = session();
    appendOutput(s4, "stdout", "API_TOKEN=sk-plat"); // secret-scan-ok -- fixture
    expect(drainSession(s4).stdout).toBe("API_TOKEN=");
    markExited(s4, 0, null, "completed");
    expect(s4.aggregated).toBe("API_TOKEN=[REDACTED:API_TOKEN]");
    expect(drainSession(s4).stdout).toBe("[REDACTED:API_TOKEN]");

    // Polling between split chunks never leaks the secret on the second poll.
    const s5 = session();
    appendOutput(s5, "stdout", "TOK");
    expect(drainSession(s5).stdout).toBe("TOK");
    appendOutput(s5, "stdout", "EN=xxsecret3\n");
    expect(drainSession(s5).stdout).toBe("EN=[REDACTED:TOKEN]\n");
  });

  it("keeps stdout and stderr redaction streams isolated when interleaved", () => {
    const s = session();
    appendOutput(s, "stdout", "TOKEN=fake-first-half"); // secret-scan-ok -- fixture
    appendOutput(s, "stderr", "warning: disk full\n");
    appendOutput(s, "stdout", "-second-half\n");
    const drained = drainSession(s);
    expect(drained.stdout).toBe("TOKEN=[REDACTED:TOKEN]\n");
    expect(drained.stderr).toBe("warning: disk full\n");
    expect(s.aggregated).not.toContain("fake-first-half");
    expect(s.aggregated).not.toContain("-second-half");
    expect(s.aggregated).toContain("warning: disk full\n");
  });

  it("handles long hex-like chunks without blocking the event loop", () => {
    const s = session();
    const chunk = "a".repeat(65_536);
    const started = performance.now();
    appendOutput(s, "stdout", chunk);
    appendOutput(s, "stdout", chunk);
    expect(performance.now() - started).toBeLessThan(100);
  });

  it("flushes short held output before outcome read and never slices a non-secret key like COMPASS into PASS", () => {
    const s1 = session();
    appendOutput(s1, "stdout", "x TOKEN=abc");
    flushPendingOutput(s1);
    expect(s1.aggregated).toBe("x TOKEN=abc");
    expect(drainSession(s1).stdout).toBe("x TOKEN=abc");

    const s2 = session();
    const prefix = `${"x".repeat(253)} COMPASS`;
    appendOutput(s2, "stdout", prefix);
    appendOutput(s2, "stdout", "=north-direction\n");
    expect(s2.aggregated).toBe(`${prefix}=north-direction\n`);
    expect(drainSession(s2).stdout).toBe(`${prefix}=north-direction\n`);
  });

  it("redacts Bearer, URL credentials, JSON, and YAML secrets split across chunks in aggregated and poll output", () => {
    // Bearer split in header and mid-token
    const s1 = session();
    appendOutput(s1, "stdout", "> Authorization: Bea");
    appendOutput(s1, "stdout", "rer fake-split-bearer"); // secret-scan-ok -- fixture
    appendOutput(s1, "stdout", "-tail-99\n");
    expect(s1.aggregated).toBe("> Authorization: Bearer [REDACTED:BEARER]\n");
    expect(drainSession(s1).stdout).toBe("> Authorization: Bearer [REDACTED:BEARER]\n");

    // URL credentials split mid-password with an intervening poll
    const s2 = session();
    appendOutput(s2, "stdout", "origin\thttps://oauth2:fake-url-first"); // secret-scan-ok -- fixture
    expect(drainSession(s2).stdout).toBe("origin\thttps://oauth2:");
    appendOutput(s2, "stdout", "-second-99@github.com/1p-dev/arc.git (fetch)\n"); // pii-ok -- fixture
    expect(s2.aggregated).toBe("origin\thttps://oauth2:[REDACTED:URL_PASSWORD]@github.com/1p-dev/arc.git (fetch)\n");
    expect(drainSession(s2).stdout).toBe("[REDACTED:URL_PASSWORD]@github.com/1p-dev/arc.git (fetch)\n");

    // URL with port only at EOF flushes intact on exit
    const s3 = session();
    appendOutput(s3, "stdout", "http://localhost:8080");
    flushPendingOutput(s3);
    expect(s3.aggregated).toBe("http://localhost:8080");
    expect(drainSession(s3).stdout).toBe("http://localhost:8080");

    // JSON secret field split mid-key, at quote, and mid-value
    const s4 = session();
    appendOutput(s4, "stdout", '{"pass');
    appendOutput(s4, "stdout", 'word": "fake-json-first'); // secret-scan-ok -- fixture
    appendOutput(s4, "stdout", '-second-99"}\n');
    expect(s4.aggregated).toBe('{"password": "[REDACTED:password]"}\n');
    expect(drainSession(s4).stdout).toBe('{"password": "[REDACTED:password]"}\n');

    // YAML secret field split mid-key, after colon before quote, and mid-value
    const s5 = session();
    appendOutput(s5, "stdout", "api_");
    appendOutput(s5, "stdout", "key: ");
    appendOutput(s5, "stdout", '"fake-yaml-first'); // secret-scan-ok -- fixture
    appendOutput(s5, "stdout", '-second-99"\n');
    expect(s5.aggregated).toBe('api_key: "[REDACTED:api_key]"\n');
    expect(drainSession(s5).stdout).toBe('api_key: "[REDACTED:api_key]"\n');

    // Long line truncated mid-line must not make trailing prose match line-start YAML
    const s6 = session();
    const longLine = `${"x".repeat(260)} `;
    appendOutput(s6, "stdout", longLine);
    appendOutput(s6, "stdout", "password: expected at least 8 characters\n");
    expect(s6.aggregated).toBe(`${longLine}password: expected at least 8 characters\n`);
    expect(drainSession(s6).stdout).toBe(`${longLine}password: expected at least 8 characters\n`);

    // URL credential nested inside a JSON secret field split mid-URL never leaks
    const s7 = session();
    appendOutput(s7, "stdout", '{"apiKey": "https://user:fake-nested'); // secret-scan-ok -- fixture
    expect(drainSession(s7).stdout).toBe('{"apiKey": "https://user:');
    appendOutput(s7, "stdout", '-secret@example.test"}\n'); // pii-ok -- fixture
    expect(s7.aggregated).toBe('{"apiKey": "[REDACTED:apiKey]"}\n');
    expect(drainSession(s7).stdout).toBe('[REDACTED:apiKey]"}\n');
  });
});
