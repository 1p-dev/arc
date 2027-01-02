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

  it("masks a split value at the end of a long run of characters, in output kept as it was written", () => {
    const s = session();
    s.asWritten = true;
    const long = "x".repeat(400);
    appendOutput(s, "stdout", `${long}${SECRET.slice(0, 10)}`);
    appendOutput(s, "stdout", `${SECRET.slice(10)}\n`);
    expect(s.aggregated).toBe(`${long}[REDACTED:LLM_PROVIDER_PLAYER_ONE_API_KEY]\n`);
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

  it("holds a plain-looking value until its end is known, then masks or shows the whole of it", () => {
    const secret = session();
    appendOutput(secret, "stdout", "sessionKey=abcdef");
    expect(secret.aggregated).not.toContain("abcdef");
    appendOutput(secret, "stdout", "0123456789\n");
    expect(secret.aggregated).toBe("sessionKey=[REDACTED:sessionKey]\n");

    const plain = session();
    appendOutput(plain, "stdout", "model_key=anthropic/claude");
    appendOutput(plain, "stdout", "-opus-5-6\n");
    expect(plain.aggregated).toBe("model_key=anthropic/claude-opus-5-6\n");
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

  it("keeps a JSX key expression as written wherever the output is split, and still masks a secret in braces", () => {
    const run = (first: string, second: string) => {
      const s = session();
      appendOutput(s, "stdout", first);
      appendOutput(s, "stdout", second);
      flushPendingOutput(s);
      return s.aggregated;
    };
    const plain = "<li key={activeKey ?? null}>one</li>\n";
    const random = ["Zx9Qw7Lm", "2Kp4Rt8V"].join("");
    const secret = `<li key={${random}}>one</li>\n`;
    const quoted = `<Row apiKey={"${random}"} />\n`;
    for (let at = 1; at < plain.length; at += 1) {
      expect(run(plain.slice(0, at), plain.slice(at)), `split at ${at}`).toBe(plain);
    }
    for (let at = 1; at < secret.length; at += 1) {
      expect(run(secret.slice(0, at), secret.slice(at)), `split at ${at}`).not.toContain(random);
    }
    for (let at = 1; at < quoted.length; at += 1) {
      expect(run(quoted.slice(0, at), quoted.slice(at)), `split at ${at}`).toBe(
        '<Row apiKey={"[REDACTED:apiKey]"} />\n',
      );
    }
    const slash = `key={foo}/${random}\n`;
    for (let at = 1; at < slash.length; at += 1) {
      expect(run(slash.slice(0, at), slash.slice(at)), `split at ${at}`).not.toContain(random);
    }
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

    // URL chunk ending right at `@` before first host byte must not leak to poll
    const s8 = session();
    appendOutput(s8, "stdout", "https://oauth2:fake-at-boundary-99@"); // secret-scan-ok -- fixture
    expect(drainSession(s8).stdout).toBe("https://oauth2:");
    appendOutput(s8, "stdout", "github.com/1p-dev/arc.git\n");
    expect(s8.aggregated).toBe("https://oauth2:[REDACTED:URL_PASSWORD]@github.com/1p-dev/arc.git\n");
    expect(drainSession(s8).stdout).toBe("[REDACTED:URL_PASSWORD]@github.com/1p-dev/arc.git\n");

    // URL password exceeding 256-char hold before `@` fails closed without leaking to poll
    const s9 = session();
    const longPw = `pw-${"x".repeat(300)}`;
    appendOutput(s9, "stdout", `https://user:${longPw}`);
    const firstPoll = drainSession(s9).stdout;
    expect(firstPoll).toBe("https://user:[REDACTED:URL_PASSWORD]");
    expect(firstPoll).not.toContain("xxx");
    appendOutput(s9, "stdout", "-tail@github.com/1p-dev/arc.git\n"); // pii-ok -- fixture
    expect(s9.aggregated).toBe("https://user:[REDACTED:URL_PASSWORD]@github.com/1p-dev/arc.git\n");
    expect(drainSession(s9).stdout).toBe("@github.com/1p-dev/arc.git\n");

    // YAML multiword plain scalar split across chunks masks entire passphrase, preserves comment
    const s10 = session();
    appendOutput(s10, "stdout", "password: correct horse"); // secret-scan-ok -- fixture
    appendOutput(s10, "stdout", " battery staple # prod\n");
    expect(s10.aggregated).toBe("password: [REDACTED:password] # prod\n");
    expect(drainSession(s10).stdout).toBe("password: [REDACTED:password] # prod\n");

    // YAML single-quoted doubled-apostrophe split right between the two quotes
    const s11 = session();
    appendOutput(s11, "stdout", "password: 'my'"); // secret-scan-ok -- fixture
    appendOutput(s11, "stdout", "'secret-part-99'\n");
    expect(s11.aggregated).toBe("password: '[REDACTED:password]'\n");
    expect(drainSession(s11).stdout).toBe("password: '[REDACTED:password]'\n");

    // YAML single-quoted value ending at EOF flushes its held closing quote cleanly
    const s12 = session();
    appendOutput(s12, "stdout", "password: 'eof-quoted-99'"); // secret-scan-ok -- fixture
    flushPendingOutput(s12);
    expect(s12.aggregated).toBe("password: '[REDACTED:password]'");
    expect(drainSession(s12).stdout).toBe("password: '[REDACTED:password]'");

    // Genuine env/vault refs split across chunks stay preserved; spoofed prefixes fail closed
    const s13 = session();
    appendOutput(s13, "stdout", '{"password": "${DB_');
    expect(drainSession(s13).stdout).toBe('{"password": "');
    appendOutput(s13, "stdout", 'PASSWORD}"}\n');
    expect(s13.aggregated).toBe('{"password": "${DB_PASSWORD}"}\n');
    expect(drainSession(s13).stdout).toBe('${DB_PASSWORD}"}\n');

    const s14 = session();
    appendOutput(s14, "stdout", "Authorization: Bearer ${API");
    expect(drainSession(s14).stdout).toBe("Authorization: Bearer ");
    appendOutput(s14, "stdout", "_TOKEN}\n");
    expect(s14.aggregated).toBe("Authorization: Bearer ${API_TOKEN}\n");
    expect(drainSession(s14).stdout).toBe("${API_TOKEN}\n");

    const s15 = session();
    appendOutput(s15, "stdout", '{"password": "${x}');
    expect(drainSession(s15).stdout).toBe('{"password": "');
    appendOutput(s15, "stdout", 'fake-spoof-secret-99"}\n'); // secret-scan-ok -- fixture
    expect(s15.aggregated).toBe('{"password": "[REDACTED:password]"}\n');
    expect(drainSession(s15).stdout).toBe('[REDACTED:password]"}\n');
  });

  it("keeps split JSX props and non-secret interpolations while masking chunked passphrases and suffixes", () => {
    const run = (first: string, second: string) => {
      const s = session();
      appendOutput(s, "stdout", first);
      appendOutput(s, "stdout", second);
      flushPendingOutput(s);
      return s.aggregated;
    };
    const jsxLine = "tokenForms={channelForms.map((form) => form.channel)}\n";
    for (let at = 1; at < jsxLine.length; at += 1) {
      expect(run(jsxLine.slice(0, at), jsxLine.slice(at)), `jsx split at ${at}`).toBe(jsxLine);
    }
    const selfProp = "<Row credential={credential} />\n"; // secret-scan-ok -- fixture
    for (let at = 1; at < selfProp.length; at += 1) {
      expect(run(selfProp.slice(0, at), selfProp.slice(at)), `self-prop split at ${at}`).toBe(selfProp);
    }
    const interpLine = '`sessionKey=${params.sessionKey ?? "?"} runId=${runId}`\n';
    for (let at = 1; at < interpLine.length; at += 1) {
      expect(run(interpLine.slice(0, at), interpLine.slice(at)), `interp split at ${at}`).toBe(interpLine);
    }
    const suffixSecret = "fake-suffix-secret-99"; // secret-scan-ok -- fixture
    const spoofed = `TOKEN=\${x}${suffixSecret}\n`; // secret-scan-ok -- fixture
    for (let at = 1; at < spoofed.length; at += 1) {
      expect(run(spoofed.slice(0, at), spoofed.slice(at)), `spoofed split at ${at}`).not.toContain(suffixSecret);
    }
    const envPhrase = 'API_KEY="The quick brown fox jumps over the lazy dog."\n'; // secret-scan-ok -- fixture
    for (let at = 1; at < envPhrase.length; at += 1) {
      expect(run(envPhrase.slice(0, at), envPhrase.slice(at)), `env phrase split at ${at}`).not.toContain(
        "quick brown fox",
      );
    }
    const ghRef = "GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}\n";
    for (let at = 1; at < ghRef.length; at += 1) {
      expect(run(ghRef.slice(0, at), ghRef.slice(at)), `gh ref split at ${at}`).toBe(ghRef);
    }
    const ghSpoof = `GH_TOKEN: \${{ secrets.GITHUB_TOKEN }}${suffixSecret}\n`; // secret-scan-ok -- fixture
    for (let at = 1; at < ghSpoof.length; at += 1) {
      expect(run(ghSpoof.slice(0, at), ghSpoof.slice(at)), `gh spoof split at ${at}`).not.toContain(suffixSecret);
    }
    const bearerFmt = 'Authorization: Bearer %s"\n';
    for (let at = 1; at < bearerFmt.length; at += 1) {
      expect(run(bearerFmt.slice(0, at), bearerFmt.slice(at)), `bearer %s split at ${at}`).toBe(bearerFmt);
    }
    const bearerPctSecret = `Authorization: Bearer %s${suffixSecret}\n`; // secret-scan-ok -- fixture
    for (let at = 1; at < bearerPctSecret.length; at += 1) {
      expect(
        run(bearerPctSecret.slice(0, at), bearerPctSecret.slice(at)),
        `bearer % secret split at ${at}`,
      ).not.toContain(suffixSecret);
    }
    for (const preserved of [
      `${String.raw`printf 'BREVO_API_KEY=%s\n' "$BREVO_API_KEY"`}\n`,
      `${String.raw`printf 'BREVO_API_KEY="%s"\n' "$BREVO_API_KEY"`}\n`,
      `${String.raw`printf "BREVO_API_KEY=\"%s\"\n" "$BREVO_API_KEY"`}\n`,
      'SUDO_NOPASSWD="yes"\n',
      "sudo_nopasswd: 'no'\n",
      "PASS: all five checks are green\n",
    ]) {
      for (let at = 1; at < preserved.length; at += 1) {
        expect(run(preserved.slice(0, at), preserved.slice(at)), `preserved split at ${at}: ${preserved}`).toBe(
          preserved,
        );
      }
    }
    const realPw = ["hunt", "er2"].join("");
    for (const [label, maskedLine, hidden] of [
      ["printf quoted %s spoof", `${String.raw`printf 'BREVO_API_KEY="%s"`}${suffixSecret}'\n`, suffixSecret],
      ["assignment %s spoof", `BREVO_API_KEY=%s${suffixSecret}\n`, suffixSecret], // secret-scan-ok -- fixture
      ["nopasswd suffixed secret", `SUDO_NOPASSWD="yes${suffixSecret}"\n`, suffixSecret], // secret-scan-ok -- fixture
      ["nopasswd real password", `SUDO_NOPASSWD="${realPw}"\n`, realPw],
      ["yaml single-quoted nopasswd spoof", `sudo_nopasswd: 'no''${suffixSecret}'\n`, suffixSecret],
      ["pass check diceware passphrase", "PASS: correct horse battery staple\n", "horse"],
      ["pass check sentence with secret tail", `PASS: all five checks are ${suffixSecret}\n`, suffixSecret], // secret-scan-ok -- fixture
      ["pass check single password", `PASS: ${realPw}\n`, realPw],
      ["prefixed db_pass sentence", "DB_PASS: all five checks are green\n", "checks"],
      ["lowercase pass sentence", "pass: all five checks are green\n", "checks"],
    ] as const) {
      for (let at = 1; at < maskedLine.length; at += 1) {
        expect(run(maskedLine.slice(0, at), maskedLine.slice(at)), `${label} split at ${at}`).not.toContain(hidden);
      }
    }
    // Streaming poll holds back a partial PASS: sentence until EOL resolves sentence vs secret.
    const pollSession = session();
    appendOutput(pollSession, "stdout", "PASS: all five checks are ");
    expect(drainSession(pollSession).stdout).toBe("PASS: ");
    appendOutput(pollSession, "stdout", `${suffixSecret}\n`);
    expect(pollSession.aggregated).toBe("PASS: [REDACTED:PASS]\n");
    expect(drainSession(pollSession).stdout).toBe("[REDACTED:PASS]\n");
  });
});
