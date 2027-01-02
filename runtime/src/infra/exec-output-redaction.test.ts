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
      "AZURE_STORAGE_KEY",
      "SESSION_KEY",
      "S3_BUCKET_KEY",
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
      "MAX_TOKEN",
      "MAX_TOKENS",
      "PROMPT_TOKENS",
      "NEXT_PAGE_TOKEN",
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
      "PRIMARY_KEY",
      "SORT_KEY",
      "PUBLIC_KEY",
      "USER.SIGNINGKEY",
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
      "GIT_ASKPASS",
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

  it("redacts git diff lines, PowerShell vars, CLI flags, leading underscores, query params, and escaped quotes", () => {
    const output = [
      "+TOKEN=fake-diff-add-99", // secret-scan-ok -- fixture
      "-PASSWORD=fake-diff-del-99", // secret-scan-ok -- fixture
      '$env:API_TOKEN="fake-ps-token-99"', // secret-scan-ok -- fixture
      "--password=fake-cli-pass-99", // secret-scan-ok -- fixture
      "_DB_PASSWORD=fake-leading-under-99", // secret-scan-ok -- fixture
      "__SECRET=fake-double-leading-99", // secret-scan-ok -- fixture
      "https://example.test/cb?token=fake-query-tok-99&api_key=fake-amp-key-99", // secret-scan-ok -- fixture
      'DB_PASSWORD="fake\\"quoted-secret-99"', // secret-scan-ok -- fixture
      "DB_PASSWORD=fake-semi-pw-99;echo ok", // secret-scan-ok -- fixture
      "AZURE_STORAGE_KEY=fake-az-storage-key-99", // secret-scan-ok -- fixture
      "SESSION_KEY=fake-signing-session-key-99", // secret-scan-ok -- fixture
      "SECRET=/xY3ab/cd45/ef67base64", // secret-scan-ok -- fixture
      "TOKEN=${x}fake-suffix-secret-99", // secret-scan-ok -- fixture
      "TOKEN=$ABCDEF99", // secret-scan-ok -- fixture
    ].join("\n");

    const redacted = redactCredentialAssignments(output).text;
    for (const secret of [
      "fake-diff-add-99",
      "fake-diff-del-99",
      "fake-ps-token-99",
      "fake-cli-pass-99",
      "fake-leading-under-99",
      "fake-double-leading-99",
      "fake-query-tok-99",
      "fake-amp-key-99",
      "quoted-secret-99",
      "fake-semi-pw-99",
      "fake-az-storage-key-99",
      "fake-signing-session-key-99",
      "xY3ab/cd45/ef67base64",
      "fake-suffix-secret-99",
      "ABCDEF99",
    ]) {
      expect(redacted, secret).not.toContain(secret);
    }
    expect(redacted).toContain("+TOKEN=[REDACTED:TOKEN]");
    expect(redacted).toContain("-PASSWORD=[REDACTED:PASSWORD]");
    expect(redacted).toContain('$env:API_TOKEN="[REDACTED:API_TOKEN]"');
    expect(redacted).toContain("--password=[REDACTED:password]");
    expect(redacted).toContain("_DB_PASSWORD=[REDACTED:_DB_PASSWORD]");
    expect(redacted).toContain("__SECRET=[REDACTED:__SECRET]");
    expect(redacted).toContain("?token=[REDACTED:token]&api_key=[REDACTED:api_key]");
    expect(redacted).toContain('DB_PASSWORD="[REDACTED:DB_PASSWORD]"');
    expect(redacted).toContain("DB_PASSWORD=[REDACTED:DB_PASSWORD];echo ok");
    expect(redacted).toContain("AZURE_STORAGE_KEY=[REDACTED:AZURE_STORAGE_KEY]");
    expect(redacted).toContain("SESSION_KEY=[REDACTED:SESSION_KEY]");
    expect(redacted).toContain("SECRET=[REDACTED:SECRET]");
    expect(redacted).toContain("TOKEN=[REDACTED:TOKEN]");
  });

  it("leaves source code, kwargs, test labels, shell expansions, and file paths readable", () => {
    const lines = [
      "conn = connect(user=u, password=pw, host=h)",
      "fn(token=token, retries=3)",
      "const apiKey=process.env.API_KEY;",
      'it("redacts TOKEN=abc in output", () => {',
      'TOKEN="${GITHUB_TOKEN:-}"', // secret-scan-ok -- fixture
      "TOKEN=$(cat /run/secrets/tok)",
      "DB_PASSWORD=x;echo ok",
      "primary_key=id sort_key=created_at",
      "KEY=value",
      "next_page_token=eyJhbGciOi12345678", // secret-scan-ok -- fixture
      "user.signingkey=ABCDEF0123456789",
      "GIT_ASKPASS=/usr/lib/git-core/git-askpass",
      "SSL_KEY=/etc/ssl/private/key.pem",
      "PUBLIC_KEY=ssh-ed25519-pub-12345",
      "MAX_TOKEN=4096",
      'TOKEN="***"',
    ];
    for (const line of lines) {
      expect(redactCredentialAssignments(line).text, line).toBe(line);
    }
  });

  it("leaves session keys, map keys, model names and script variables readable", () => {
    for (const line of [
      "<ChatPoolChip sessionKey={activeKey ?? null} />",
      "    sessionKey: item.sessionKey,",
      'key="theme-dark"',
      'key="$1"',
      'ENV_OVERRIDE_KEY="$bad_key"',
      "model_key=anthropic/claude-opus-5-6",
      "model_key=openai/gpt-4o-mini",
      "model_key=mistral/mixtral-8x7b-instruct",
      '{"sessionKey": "main-chat-2"}',
    ]) {
      expect(redactCredentialAssignments(line).text, line).toBe(line);
    }
  });

  it("leaves the key expressions of JSX readable", () => {
    const lines = [
      "<li key={row.id}>{row.name}</li>",
      '<div key={runId} className="relative">',
      "<TableRow key={code!} onClick={go}>",
      "<Card key={`${id}-back`} />",
      "<Row locationKey={location.key} />",
      "<Row locationKey={activeKey ?? null} />",
      "<Chat sessionKey={SESSION_KEY} />",
      "key={state}",
    ];
    for (const line of lines) {
      expect(redactCredentialAssignments(line, { flush: true }).text, line).toBe(line);
      expect(redactCredentialAssignments(`${line}\nnext\n`).text, line).toBe(`${line}\nnext\n`);
    }
  });

  it("judges every assignment form by its name", () => {
    const random = ["Zx9Qw7Lm", "2Kp4Rt8V"].join("");
    for (const name of ["apiKey", "api_key", "DB_PASSWORD", "accessToken", "clientSecret"]) {
      for (const quote of ['"', "'"]) {
        const line = `<Row ${name}={${quote}${random}${quote}} />`;
        expect(redactCredentialAssignments(line, { flush: true }).text, name).toBe(
          `<Row ${name}={${quote}[REDACTED:${name}]${quote}} />`,
        );
      }
    }
    for (const line of ['<Row key={"first"} />', '<Row pageToken={"next"} />', 'credentials={"user": "sam"}']) {
      expect(redactCredentialAssignments(line, { flush: true }).text, line).toBe(line);
    }
  });

  it("still masks a secret in braces, and braces after a name that says credential", () => {
    const random = ["Zx9Qw7Lm", "2Kp4Rt8V"].join("");
    const lines = [
      `<Row key={${random}} />`,
      `<Row locationKey={${random}} />`,
      `<Row key={row.id}${random} />`,
      `key={${random}`,
      `--key={${random}}`,
      `?key={${random}}`,
    ];
    for (const line of lines) {
      expect(redactCredentialAssignments(line, { flush: true }).text, line).not.toContain(random);
    }
    for (const line of [
      "<Row apiKey={correcthorse} />", // secret-scan-ok -- fixture
      "<Row clientSecretKey={correct.horse} />", // secret-scan-ok -- fixture
      "--key={correct}",
      "<Row recoveryKey={correct.horse} />", // secret-scan-ok -- fixture
      "<Row stripeKey={correct} />", // secret-scan-ok -- fixture
    ]) {
      expect(redactCredentialAssignments(line, { flush: true }).text, line).toContain("[REDACTED:");
    }
  });

  it("takes only code for a list key: not grouped codes, long capitals or text after the brace", () => {
    const values = ["ABCD-1234-EFGH-5678", "ABCD-EFGH-IJKL-MNOP", "correct-horse-battery", "MYSECRETKEY"];
    for (const value of values) {
      for (const line of [`<Row key={${value}} />`, `key={${value}}`]) {
        expect(redactCredentialAssignments(line, { flush: true }).text, line).toContain("[REDACTED:key]");
      }
    }
    expect(redactCredentialAssignments("key={foo}/", { flush: true }).text).toContain("[REDACTED:key]");
    // A slash at the end of a chunk is held back with the braces before it.
    expect(redactCredentialAssignments("key={foo}/", { deferKnownPrefixes: [] })).toMatchObject({
      text: "key=",
      deferredTail: "{foo}/",
    });
  });

  it("takes groups of capitals or of one length for a code, not for words", () => {
    for (const groups of [
      ["ABCD", "EFGH", "IJKL", "MNOP"],
      ["ABCD", "1234", "EFGH", "5678", "IJKL"],
      ["abcd", "efgh", "ijkl"],
    ]) {
      const value = groups.join("-");
      for (const line of [`key=${value}`, `key="${value}"`, `sessionKey=${value}`, `model_key=${value}`]) {
        expect(redactCredentialAssignments(line, { flush: true }).text, line).not.toContain(value);
      }
    }
  });

  it("still masks secret-shaped values under those names", () => {
    for (const [name, line, secret] of [
      ["sessionKey", "sessionKey=9f86d081884c7d65", "9f86d081884c7d65"], // secret-scan-ok -- fixture
      ["key", 'key="x7Kq92LmPz04Rt"', "x7Kq92LmPz04Rt"], // secret-scan-ok -- fixture
      ["key", "GET /v1?key=correct-horse", "correct-horse"], // secret-scan-ok -- fixture
      ["model_key", "model_key=a8f3k2j9d7s6g5h4", "a8f3k2j9d7s6g5h4"], // secret-scan-ok -- fixture
      ["key", "tool --key=correct-horse", "correct-horse"], // secret-scan-ok -- fixture
      ["key", "/v1?a=1&amp;key=correct-horse", "correct-horse"], // secret-scan-ok -- fixture
      ["key", 'key="correct horse battery staple"', "correct horse"], // secret-scan-ok -- fixture
      ["key", "key=qwjxkzvbnmpl", "qwjxkzvbnmpl"], // secret-scan-ok -- fixture
      ["sessionKey", "sessionKey=1234-6789-1357", "1234-6789-1357"], // secret-scan-ok -- fixture
      ["sessionKey", '{"sessionKey": "12345-67890-13579"}', "12345-67890-13579"], // secret-scan-ok -- fixture
      ["model_key", "model_key=prod-ab12cd3-ef45gh6", "ab12cd3"], // secret-scan-ok -- fixture
      ["DB_PASSWORD", 'DB_PASSWORD="$hunter2x"', "$hunter2x"], // secret-scan-ok -- fixture
      ["MY_KEY", "MY_KEY='$bad_key'", "$bad_key"], // secret-scan-ok -- fixture
      ["key", "key='$bad_key'", "$bad_key"], // secret-scan-ok -- fixture
      ["key", 'key="$my$secret"', "$my$secret"], // secret-scan-ok -- fixture
      ["key", 'key="pass/word?secret|key"', "pass/word"], // secret-scan-ok -- fixture
      ["sessionKey", "sessionKey='$hunter'", "$hunter"], // secret-scan-ok -- fixture
    ] as const) {
      const { text } = redactCredentialAssignments(line);
      expect(text, line).not.toContain(secret);
      expect(text, line).toContain(`[REDACTED:${name}]`);
    }
  });

  it("scans long identifier runs without '=' in linear time (no quadratic backtracking)", () => {
    const longRun = "a".repeat(65_536);
    const started = performance.now();
    const result = redactCredentialAssignments(longRun);
    const elapsedMs = performance.now() - started;
    expect(result.text).toBe(longRun);
    expect(elapsedMs).toBeLessThan(100);
  });

  it("redacts Bearer headers, URL credentials, JSON secret fields, and YAML secret fields", () => {
    const output = [
      "> Authorization: Bearer fake-curl-bearer-token-99", // secret-scan-ok -- fixture
      "authorization: bearer fake-lower-bearer-99", // secret-scan-ok -- fixture
      "Authorization: Bearer abc", // short Bearer token must still be redacted
      "Authorization: Bearer true", // literal keyword as Bearer token must be redacted
      "Proxy-Authorization: BEARER fake-proxy-bearer-99", // secret-scan-ok -- fixture
      '{"Authorization": "Bearer fake-json-bearer-99"}', // secret-scan-ok -- fixture
      "origin\thttps://oauth2:fake-git-token-99@github.com/1p-dev/arc.git (fetch)", // secret-scan-ok -- fixture
      "Cloning into 'repo'... https://alice:fake-clone-pw-99@gitlab.example/org/repo.git", // secret-scan-ok -- fixture
      "DATABASE_URL=postgres://admin:fake-db-url-pw-99@db.internal:5432/app", // secret-scan-ok -- fixture
      "redis://:fake-redis-pw-99@cache.internal:6379/0", // secret-scan-ok -- fixture
      "https://user:password=fake-eq-pw-99@git.example/org/repo.git", // secret-scan-ok -- fixture
      "https://user:pa,ss;1)2'3@git.example/org/repo.git", // secret-scan-ok -- fixture
      "https://u1:fake-adj-1@a.example,https://u2:fake-adj-2@b.example", // secret-scan-ok -- fixture
      "https://user:true@git.example/org/repo.git", // pii-ok -- fixture
      '{"password": "fake-json-pw-99", "apiKey": "fake-json-apikey-99", "api_key": "fake-json-snake-99", "token": "fake-json-tok-99", "secret": "fake-json-sec-99"}', // secret-scan-ok -- fixture
      '{"password": "fake\\"escaped-json-pw-99", "accessToken": "fake-access-tok-99"}', // secret-scan-ok -- fixture
      '{"password": "true", "token": "null", "secret": "example", "apiKey": "/etc/secret-literal"}', // secret-scan-ok -- fixture
      "password: fake-yaml-pw-99", // secret-scan-ok -- fixture
      "password: correct horse battery staple", // secret-scan-ok -- fixture
      "password: multi word secret # prod comment", // secret-scan-ok -- fixture
      "password: 'my''doubled-apostrophe-pw-99'", // secret-scan-ok -- fixture
      "password: 'trailing-backslash-pw-99\\'", // secret-scan-ok -- fixture
      'password: "true"', // quoted literal keyword YAML password
      "  api_key: fake-yaml-apikey-99 # inline comment", // secret-scan-ok -- fixture
      '  token: "fake-yaml-quoted-tok-99"', // secret-scan-ok -- fixture
      "  - secret: 'fake-yaml-single-sec-99'", // secret-scan-ok -- fixture
      "+password: fake-yaml-diff-add-99", // secret-scan-ok -- fixture
      "-api_key: fake-yaml-diff-del-99", // secret-scan-ok -- fixture
      'curl -v -H "Authorization: Bearer fake-mix-bearer-99" https://bob:fake-mix-url-pw-99@api.example/v1?token=fake-mix-query-99', // secret-scan-ok -- fixture
    ].join("\n");

    const redacted = redactCredentialAssignments(output).text;
    for (const secret of [
      "fake-curl-bearer-token-99",
      "fake-lower-bearer-99",
      "Bearer abc",
      "Bearer true",
      "fake-proxy-bearer-99",
      "fake-json-bearer-99",
      "fake-git-token-99",
      "fake-clone-pw-99",
      "fake-db-url-pw-99",
      "fake-redis-pw-99",
      "fake-eq-pw-99",
      "pa,ss;1)2'3",
      "fake-adj-1",
      "fake-adj-2",
      "user:true@",
      "fake-json-pw-99",
      "fake-json-apikey-99",
      "fake-json-snake-99",
      "fake-json-tok-99",
      "fake-json-sec-99",
      "escaped-json-pw-99",
      "fake-access-tok-99",
      '"true"',
      '"null"',
      '"example"',
      "/etc/secret-literal",
      "fake-yaml-pw-99",
      "correct horse",
      "battery staple",
      "multi word secret",
      "doubled-apostrophe-pw-99",
      "trailing-backslash-pw-99",
      "fake-yaml-apikey-99",
      "fake-yaml-quoted-tok-99",
      "fake-yaml-single-sec-99",
      "fake-yaml-diff-add-99",
      "fake-yaml-diff-del-99",
      "fake-mix-bearer-99",
      "fake-mix-url-pw-99",
      "fake-mix-query-99",
    ]) {
      expect(redacted, secret).not.toContain(secret);
    }

    expect(redacted).toContain("> Authorization: Bearer [REDACTED:BEARER]");
    expect(redacted).toContain("authorization: bearer [REDACTED:BEARER]");
    expect(redacted).toContain("Proxy-Authorization: BEARER [REDACTED:BEARER]");
    expect(redacted).toContain('{"Authorization": "Bearer [REDACTED:BEARER]"}');
    expect(redacted).toContain("origin\thttps://oauth2:[REDACTED:URL_PASSWORD]@github.com/1p-dev/arc.git (fetch)");
    expect(redacted).toContain("DATABASE_URL=postgres://admin:[REDACTED:URL_PASSWORD]@db.internal:5432/app");
    expect(redacted).toContain("redis://:[REDACTED:URL_PASSWORD]@cache.internal:6379/0");
    expect(redacted).toContain("https://user:[REDACTED:URL_PASSWORD]@git.example/org/repo.git");
    expect(redacted).toContain(
      "https://u1:[REDACTED:URL_PASSWORD]@a.example,https://u2:[REDACTED:URL_PASSWORD]@b.example",
    );
    expect(redacted).toContain(
      '{"password": "[REDACTED:password]", "apiKey": "[REDACTED:apiKey]", "api_key": "[REDACTED:api_key]", "token": "[REDACTED:token]", "secret": "[REDACTED:secret]"}',
    );
    expect(redacted).toContain('{"password": "[REDACTED:password]", "accessToken": "[REDACTED:accessToken]"}');
    expect(redacted).toContain(
      '{"password": "[REDACTED:password]", "token": "[REDACTED:token]", "secret": "[REDACTED:secret]", "apiKey": "[REDACTED:apiKey]"}',
    );
    expect(redacted).toContain("password: [REDACTED:password]");
    expect(redacted).toContain("password: [REDACTED:password] # prod comment");
    expect(redacted).toContain("password: '[REDACTED:password]'");
    expect(redacted).toContain('password: "[REDACTED:password]"');
    expect(redacted).toContain("  api_key: [REDACTED:api_key] # inline comment");
    expect(redacted).toContain('  token: "[REDACTED:token]"');
    expect(redacted).toContain("  - secret: '[REDACTED:secret]'");
    expect(redacted).toContain("+password: [REDACTED:password]");
    expect(redacted).toContain("-api_key: [REDACTED:api_key]");
    expect(redacted).toContain(
      'curl -v -H "Authorization: Bearer [REDACTED:BEARER]" https://bob:[REDACTED:URL_PASSWORD]@api.example/v1?token=[REDACTED:token]',
    );
    // Idempotent on a second pass.
    expect(redactCredentialAssignments(redacted).text).toBe(redacted);
  });

  it("keeps ordinary URLs, JSON/YAML placeholders/literals, code, and prose readable", () => {
    const lines = [
      // URLs without passwords
      "https://user@github.com/1p-dev/arc.git", // pii-ok -- fixture
      "https://github.com/1p-dev/arc.git",
      "http://localhost:8080",
      "https://example.com:8443/path/user@example.com",
      "https://example.com/path?email=alice:bob@example.com",
      "ssh://git@github.com/1p-dev/arc.git", // pii-ok -- fixture
      "git@github.com:1p-dev/arc.git", // pii-ok -- fixture
      "https://user:@github.com/1p-dev/arc.git",
      "https://user:${GIT_TOKEN}@github.com/1p-dev/arc.git",
      "https://user:vault:{git/pass}@github.com/1p-dev/arc.git",
      "https://user:<password>@github.com/1p-dev/arc.git",
      // Bearer placeholders
      "Authorization: Bearer <token>",
      "Authorization: Bearer ${API_TOKEN}",
      "Authorization: Bearer $API_TOKEN",
      "Authorization: Bearer vault:{api/token}",
      "Authorization: Bearer ***",
      // JSON references, placeholders, empties, non-strings, and non-secret keys
      '{"password": "${DB_PASSWORD}", "apiKey": "$API_KEY", "token": "vault:github/token", "secret": "<your-secret>"}',
      '{"password": "", "token": null, "secret": true, "api_key": false, "apiKey": 4096}',
      '{"key": "theme-dark", "nextPageToken": "CAEQAR123456", "publicKey": "ssh-ed25519-pub-1234", "primaryKey": "user_id"}',
      // YAML references, placeholders, empties, booleans, numbers, null, structural tokens
      "password: ${DB_PASSWORD}",
      "api_key: $API_KEY",
      "token: vault:{github/token}",
      "secret: vault:app/secret", // secret-scan-ok -- fixture
      "token: <token>",
      'password: ""',
      "secret: true",
      "password: false",
      "token: null",
      "api_key: ~",
      "token: 0",
      "token: 4096",
      "secret: |-",
      "password: { ref: vault }",
      "key: primary-record-value",
      // TypeScript/JS code & prose mentioning field names
      "  password: string;",
      "  apiKey: string | null;",
      "  token: string[];",
      "  secret: boolean;",
      "  password: hashedPassword,",
      "  apiKey: config.apiKey,",
      "  token: getToken(),",
      "Error: invalid password: expected at least 8 characters",
      "Note: configure api_key: see docs/auth.md before running",
    ];
    for (const line of lines) {
      expect(redactCredentialAssignments(line).text, line).toBe(line);
    }
  });

  it("leaves narrow source-code shapes and JS object UI sentences readable", () => {
    const lines = [
      // Modifier-prefixed non-credential camelCase JSX props and exact self-binding
      "tokenForms={channelForms.map((form) => form.channel)}",
      "credentialType={modelChange.credentialType}",
      "tokenUsage={chip.tokenUsage}",
      "<Row credential={credential} />", // secret-scan-ok -- fixture
      // Capitalized English sentence UI copy on non-passphrase JS/TS object properties
      '  apiKey: "Fast answers sooner and costs twice the price.",',
      // Strict JS/TS property expressions, types, and non-credential *Key templates
      '  sessionKey: params.sessionKey ?? "",',
      '  sessionKey: typeof params.sessionKey === "string" ? params.sessionKey : undefined,',
      "  dedupeKey: `vault-access:${requestId}`,",
      "  dedupeKey: params.dedupeKey ?? null,",
      "  dedupeKey: (row.dedupeKey as string) ?? null,",
      '  dedupeKey: typeof params.dedupeKey === "string" ? params.dedupeKey : null,',
      "  persistKey: `scope:${params.id}`,",
      "  persistKey: params.persistKey ?? null,",
      "  credential: AccountPlanCredentialLike | undefined;",
      "  credentials: readonly KnownCredential[],",
      "  credential: store.profiles[id],",
      "  credential: candidate as AuthProfileCredential,",
      "  apiKey: ProxyUsageKey | undefined;",
      // Narrow template interpolations on non-secret keys
      '`runId=${runId} sessionKey=${params.sessionKey ?? "?"}`',
      '`teammate(action="send", sessionKey=${JSON.stringify(partner.sessionKey)})`',
      // GitHub Actions expression references (names and dots only)
      "GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}",
      "+        GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}",
      "token: ${{ env.MY_TOKEN }}",
      "password: ${{ vars.DB_PASS_NAME }}",
      "API_KEY: ${{ github.token }}",
      "API_KEY: ${{ inputs.api-token }}",
      "API_KEY: ${{ steps.auth-step.outputs.token }}",
      'GH_TOKEN: "${{ secrets.GITHUB_TOKEN }}"',
      '{"token": "${{ secrets.GITHUB_TOKEN }}"}',
      // Printf format placeholder after Bearer and NAME=
      `printf 'header = "Authorization: Bearer %s"\\n' "$ADMIN_TOKEN"`,
      `printf 'header = "Authorization: Bearer %s\\n"' "$ADMIN_TOKEN"`,
      String.raw`Authorization: Bearer %s\r\n`,
      "BREVO_API_KEY=%s",
      'BREVO_API_KEY="%s"',
      "BREVO_API_KEY='%s'",
      String.raw`printf 'BREVO_API_KEY=%s\n' "$BREVO_API_KEY"`,
      String.raw`printf 'BREVO_API_KEY="%s"\n' "$BREVO_API_KEY"`,
      String.raw`printf "BREVO_API_KEY='%s'\n" "$BREVO_API_KEY"`,
      String.raw`printf "BREVO_API_KEY=\"%s\"\n" "$BREVO_API_KEY"`,
      String.raw`printf 'DB_PASSWORD=%s\r\n' "$DB_PASSWORD"`,
      '{"apiKey": "%s"}',
      'api_key: "%s"',
      // Quoted yes/no/true/false/0/1 values under "no password" flag names
      'SUDO_NOPASSWD="yes"',
      'SUDO_NOPASSWD="no"',
      "SUDO_NOPASSWD='yes'",
      "SUDO_NOPASSWD='no'",
      'SUDO_NOPASSWD="true"',
      'SUDO_NOPASSWD="false"',
      'SUDO_NOPASSWD="0"',
      'SUDO_NOPASSWD="1"',
      'SUDO_NOPASSWD="YES"',
      'NO_PASSWORD="yes"',
      'SUDO_NO_PASSWORD="1"',
      'Environment="SUDO_NOPASSWD=yes"',
      '{"sudoNoPassword": "yes"}',
      'sudo_nopasswd: "no"',
      "sudo_nopasswd: 'yes'",
      // Bare ALL-CAPS PASS: check-result sentences stay readable
      "PASS: all five checks are green",
      "PASS: All five checks are green.",
      "PASS: A check is green",
      "PASS: the service is healthy",
      "  PASS: backup verified on host",
      "- PASS: checks are green",
      "PASS all five checks are green",
      "FAIL: one check is red",
      "RESULT: all five checks are green",
    ];
    for (const line of lines) {
      expect(redactCredentialAssignments(line, { flush: true }).text, line).toBe(line);
      expect(redactCredentialAssignments(`${line}\nnext\n`).text, line).toBe(`${line}\nnext\n`);
    }
  });

  it("masks secrets in pipes, comparisons, punctuation, comments, passphrases, suffixes, templates, and braces", () => {
    for (const [line, secret] of [
      // Pipe-delimited quoted values stay masked
      ['  apiKey: "sk-proj-abc123XYZ7890abcdef1234" | "backup";', "sk-proj-abc123"], // secret-scan-ok -- fixture
      ['  token: "ghp_1234567890abcdefghijklmnopQRSTUV" | "";', "ghp_1234567890"], // secret-scan-ok -- fixture
      ['  api_key: "AIzaSyDaGmWKa4JsXZ-HjGw7ISLn_3namBGqe30" | "none"', "AIzaSyDaGmWKa4"], // secret-scan-ok -- fixture
      ['  password: "MyProdPassword123" | "MyStagingPassword456"', "MyProdPassword123"], // secret-scan-ok -- fixture
      ["  secret: 'SuperSecret_9f8e7d6c5b4a' | 'notes'", "SuperSecret_9f8e7d6c5b4a"], // secret-scan-ok -- fixture
      // Comparisons with `<` and quoted bracket indexing stay masked
      ['  apiKey: count < 1 ? "mySecret99" : "prodKey42",', "mySecret99"], // secret-scan-ok -- fixture
      ['  password: x < y ? "CorrectHorse" : "SecretPass99",', "CorrectHorse"], // secret-scan-ok -- fixture
      ['  secret: a < b && "hunter2",', "hunter2"], // secret-scan-ok -- fixture
      ['  apiKey: map["hunter2"],', "hunter2"], // secret-scan-ok -- fixture
      // Unquoted YAML passwords with digits, punctuation, dots, pipes, or multiline openings stay masked
      ["  password: hunter2!;", "hunter2"], // secret-scan-ok -- fixture
      ["  password: MyPass99!Secret42;", "MyPass99"], // secret-scan-ok -- fixture
      ["  password: Summer*2026!;", "Summer*2026"], // secret-scan-ok -- fixture
      ["  password: Correct Horse Battery Staple!;", "Correct Horse"], // secret-scan-ok -- fixture
      ["  password: correct.horse.battery.staple,", "correct.horse"], // secret-scan-ok -- fixture
      ["  api_key: prod.secret99.key42,", "secret99"], // secret-scan-ok -- fixture
      ["  password: hunter2--secret99;", "hunter2"], // secret-scan-ok -- fixture
      ["  password: my$pass99$word!;", "pass99"], // secret-scan-ok -- fixture
      ["  password: hunter2({", "hunter2"], // secret-scan-ok -- fixture
      ["  password: hunter2 => {", "hunter2"], // secret-scan-ok -- fixture
      ["  password: CorrectHorse | BatteryStaple;", "CorrectHorse"], // secret-scan-ok -- fixture
      // Trailing/leading JS comments on YAML lines and inline JSX comments stay masked
      ["  password: /* sk-live-1234567890abcdef */ string;", "sk-live-1234567890"], // secret-scan-ok -- fixture
      ["  password: myVar, // fallback hunter2-prod-99", "hunter2-prod-99"], // secret-scan-ok -- fixture
      ["  apiKey: string; // prod key sk-live-abc123def4567890", "sk-live-abc123"], // secret-scan-ok -- fixture
      ["  password: abc, //real_secret_part_9999", "real_secret_part_9999"], // secret-scan-ok -- fixture
      ["password={password/*sk-live-real-secret-9999*/}", "sk-live-real-secret-9999"], // secret-scan-ok -- fixture
      ["apiKey={cfg.apiKey/*ghp_RealSecretToken123456*/}", "ghp_RealSecretToken"], // secret-scan-ok -- fixture
      // Passphrase/numbered keys, JSON, plain YAML without comma, and short/mixed passphrases stay masked
      ['  password1: "The quick brown fox jumps over the lazy dog.",', "quick brown fox"], // secret-scan-ok -- fixture
      ['{"secret2": "The quick brown fox jumps over the lazy dog."}', "quick brown fox"], // secret-scan-ok -- fixture
      ['  passcode: "The quick brown fox jumps over the lazy dog.",', "quick brown fox"], // secret-scan-ok -- fixture
      ['  credential: "The quick brown fox jumps over the lazy dog.",', "quick brown fox"], // secret-scan-ok -- fixture
      ['  recoveryKey: "correct in horse battery on",', "horse battery"], // secret-scan-ok -- fixture
      ['  encryptionKey: "my secret key is at home",', "secret key"], // secret-scan-ok -- fixture
      ['  apiKey: "The quick brown fox jumps over the lazy dog."', "quick brown fox"], // secret-scan-ok -- fixture
      ['{"apiKey": "this is QWER-TYUI!"}', "QWER-TYUI"], // secret-scan-ok -- fixture
      ['{"apiKey": "my key is AbcdEfghIjkl."}', "AbcdEfghIjkl"], // secret-scan-ok -- fixture
      ['{"vaultKey": "can have not only that"}', "not only that"], // secret-scan-ok -- fixture
      ['API_KEY="The quick brown fox jumps over the lazy dog."', "quick brown fox"], // secret-scan-ok -- fixture
      // CamelCase suffixed assignments and JSX props stay masked
      ["apiTokenProd=fake-secret-99", "fake-secret-99"], // secret-scan-ok -- fixture
      ["dbPasswordPrimary=fake-secret-99", "fake-secret-99"], // secret-scan-ok -- fixture
      ["clientSecretBackup=fake-secret-99", "fake-secret-99"], // secret-scan-ok -- fixture
      ["oauthCredentialsJson=fake-secret-99", "fake-secret-99"], // secret-scan-ok -- fixture
      ["tokenV2Value=fake-secret-99", "fake-secret-99"], // secret-scan-ok -- fixture
      ["--dbPasswordProd=fake-secret-99", "fake-secret-99"], // secret-scan-ok -- fixture
      ["https://example.test/?apiTokenProd=fake-secret-99", "fake-secret-99"], // secret-scan-ok -- fixture
      ["<Row apiTokenProd={mySecret} />", "mySecret"], // secret-scan-ok -- fixture
      // Ternary else-arm secrets and `?` before JSON stay masked
      ['const v = cond ? "token" : "sk-live-real-secret-999999";', "sk-live-real-secret"], // secret-scan-ok -- fixture
      ['Ready? "password": "SuperSecretPassword123"', "SuperSecretPassword123"], // secret-scan-ok -- fixture
      ['GET /auth? "token": "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig12"', "eyJhbGciOiJIUzI1NiJ9"], // secret-scan-ok -- fixture
      // Credential-key template literals, prefixed templates, and punctuated chunks stay masked
      ["  apiKey: `glpat-mySecret-${id}`,", "glpat-mySecret"], // secret-scan-ok -- fixture
      ["  apiKey: `whsec_superSecret_${id}`,", "whsec_superSecret"], // secret-scan-ok -- fixture
      ["  token: `elrc_test_${id}`,", "elrc_test_"], // secret-scan-ok -- fixture
      ["  password: `myPass!42@home#${x}`,", "myPass!42"], // secret-scan-ok -- fixture
      ["  dedupeKey: `sk-live-${id}`,", "sk-live-"], // secret-scan-ok -- fixture
      // No-space JSX operators, `data-*` secret props, and shell-default/semicolon interpolations stay masked
      ["password={hunter2??admin99}", "hunter2"], // secret-scan-ok -- fixture
      ["password={MyPass99=>Secret42}", "MyPass99"], // secret-scan-ok -- fixture
      ["data-password={CorrectHorse}", "CorrectHorse"], // secret-scan-ok -- fixture
      ["data-api-key={mySecret}", "mySecret"], // secret-scan-ok -- fixture
      ["data-auth-token={superSecret}", "superSecret"], // secret-scan-ok -- fixture
      ["API_KEY=${API_KEY:-my secret password}", "my secret"], // secret-scan-ok -- fixture
      ["TOKEN=${hunter2;admin99}", "hunter2"], // secret-scan-ok -- fixture
      // Compound unsplit secret/passphrase/key names stay masked in prose and templates
      ['  SIDECAR__SEEDPASSWORD: "The red fox is in the yard.",', "red fox"], // secret-scan-ok -- fixture
      ['  SIDECAR__INTERNALSECRET: "The red fox is in the yard.",', "red fox"], // secret-scan-ok -- fixture
      ['  dbpassword: "The red fox is in the yard.",', "red fox"], // secret-scan-ok -- fixture
      ["  dbpassword: 'The red fox is in the yard.',", "red fox"], // secret-scan-ok -- fixture
      ['  CLIENTSECRET: "The red fox is in the yard.",', "red fox"], // secret-scan-ok -- fixture
      ['  mypassphrase: "The red fox is in the yard.",', "red fox"], // secret-scan-ok -- fixture
      ['  PGPASS: "The red fox is in the yard.",', "red fox"], // secret-scan-ok -- fixture
      ['  masterkey: "The red fox is in the yard.",', "red fox"], // secret-scan-ok -- fixture
      ['  recoverykey: "The red fox is in the yard.",', "red fox"], // secret-scan-ok -- fixture
      ['  privatekey: "The red fox is in the yard.",', "red fox"], // secret-scan-ok -- fixture
      ['  oauthcredential: "The red fox is in the yard.",', "red fox"], // secret-scan-ok -- fixture
      ['  GOOGLE_API_KEY: "The red fox is in the yard.",', "red fox"], // secret-scan-ok -- fixture
      ["  myrecoveryKey: `vault:${id}`,", "vault:"], // secret-scan-ok -- fixture
      ["  myseedKey: `vault:${id}`,", "vault:"], // secret-scan-ok -- fixture
      ["  myhmacKey: `vault:${id}`,", "vault:"], // secret-scan-ok -- fixture
      ["  mycipherKey: `vault:${id}`,", "vault:"], // secret-scan-ok -- fixture
      ["  tokenKey: `vault:${id}`,", "vault:"], // secret-scan-ok -- fixture
      ['`x tokenKey=${params.tokenKey ?? "?"}`', "params.tokenKey"], // secret-scan-ok -- fixture
      ['`x myrecoveryKey=${params.myrecoveryKey ?? "?"}`', "params.myrecoveryKey"], // secret-scan-ok -- fixture
      // Space-separated bare words in JSX expressions and default/initial/override/input prop suffixes stay masked
      ["<Input passwordDefault={CorrectHorse} />", "CorrectHorse"], // secret-scan-ok -- fixture
      ["<Input passwordDefault={correct horse battery staple} />", "correct horse"], // secret-scan-ok -- fixture
      ["<Input secretDefault={MySecret} />", "MySecret"], // secret-scan-ok -- fixture
      ["<Input passwordInitial={MySecret} />", "MySecret"], // secret-scan-ok -- fixture
      ["<Input secretOverride={MySecret} />", "MySecret"], // secret-scan-ok -- fixture
      ["<Input passwordInput={MySecret} />", "MySecret"], // secret-scan-ok -- fixture
      ["<Input tokenDefault={MySecret} />", "MySecret"], // secret-scan-ok -- fixture
      ["<Input tokenForms={correct horse battery staple} />", "correct horse"], // secret-scan-ok -- fixture
      ["<Input tokenForms={(alpha) beta} />", "alpha"], // secret-scan-ok -- fixture
      ["<Input tokenForms={(alpha) (beta)} />", "alpha"], // secret-scan-ok -- fixture
      // Real secrets of the same shapes as GitHub expressions, Bearer %s, and *Key JSX/template forms
      ["GH_TOKEN: ${{ secrets.GITHUB_TOKEN || 'real-secret-99' }}", "real-secret-99"], // secret-scan-ok -- fixture
      ["GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}real-secret-99", "real-secret-99"], // secret-scan-ok -- fixture
      ["GH_TOKEN: ${{ secrets.GITHUB_TOKEN }} extra-secret-99", "extra-secret-99"], // secret-scan-ok -- fixture
      ["GH_TOKEN: ${{ secrets['real-secret-99'] }}", "real-secret-99"], // secret-scan-ok -- fixture
      ["API_KEY: ${{ custom.real_secret_99 }}", "real_secret_99"], // secret-scan-ok -- fixture
      ["password: ${{ secrets }}", "secrets"], // secret-scan-ok -- fixture
      ["Authorization: Bearer %20realToken123", "realToken123"], // secret-scan-ok -- fixture
      ["Authorization: Bearer %sRealToken123", "RealToken123"], // secret-scan-ok -- fixture
      ["Authorization: Bearer %2Fsecret99", "secret99"], // secret-scan-ok -- fixture
      [String.raw`Authorization: Bearer %s\nrealSecret99`, "realSecret99"], // secret-scan-ok -- fixture
      ["Authorization: Bearer %", "Bearer %"], // secret-scan-ok -- fixture
      ["<Row stripeKey={correct(horse,battery,staple)} />", "correct(horse"], // secret-scan-ok -- fixture
      ["<Row stripeKey={correct?.horse} />", "correct?.horse"], // secret-scan-ok -- fixture
      ["<Row openaiKey={correct => horse} />", "{correct"], // secret-scan-ok -- fixture
      ["<Row adminKey={correct ?? horse ?? battery} />", "{correct"], // secret-scan-ok -- fixture
      ["<Row clientKey={correct ? horse ? battery} />", "{correct"], // secret-scan-ok -- fixture
      ["<Row stripeKey={correct()} />", "correct("], // secret-scan-ok -- fixture
      ["<Row stripeKey={key} />", "{key}"], // secret-scan-ok -- fixture
      ["  stripeKey: `${correct(horse, battery, staple)}`,", "correct(horse, battery, staple)"], // secret-scan-ok -- fixture
      ["  openaiKey: `${correct ? horse ? battery}`,", "correct ? horse ? battery"], // secret-scan-ok -- fixture
      // Values that merely contain %s, non-flag values under NOPASSWD, and flag values under real password keys stay masked
      ["BREVO_API_KEY=%sRealSecret99", "RealSecret99"], // secret-scan-ok -- fixture
      ['BREVO_API_KEY="%sRealSecret99"', "RealSecret99"], // secret-scan-ok -- fixture
      ["BREVO_API_KEY=RealSecret%s", "RealSecret"], // secret-scan-ok -- fixture
      ["BREVO_API_KEY=%20realSecret99", "realSecret99"], // secret-scan-ok -- fixture
      [String.raw`printf 'BREVO_API_KEY=%s\nRealSecret99'`, "RealSecret99"], // secret-scan-ok -- fixture
      [String.raw`printf 'BREVO_API_KEY="%s"RealSecret99'`, "RealSecret99"], // secret-scan-ok -- fixture
      [String.raw`printf 'BREVO_API_KEY=%s\nAPI_KEY=RealSecret99\n'`, "RealSecret99"], // secret-scan-ok -- fixture
      ['DB_PASSWORD="%s!"', "%s!"], // secret-scan-ok -- fixture
      ['{"apiKey": "%sRealSecret99"}', "RealSecret99"], // secret-scan-ok -- fixture
      ['SUDO_NOPASSWD="hunter2"', "hunter2"], // secret-scan-ok -- fixture
      ["SUDO_NOPASSWD=hunter2", "hunter2"], // secret-scan-ok -- fixture
      ['SUDO_NOPASSWD="yes-secret99"', "yes-secret99"], // secret-scan-ok -- fixture
      ['SUDO_NOPASSWD="yes mySecret"', "mySecret"], // secret-scan-ok -- fixture
      ['SUDO_NOPASSWD="2"', '"2"'], // secret-scan-ok -- fixture
      ['SUDO_NOPASSWD="enabled"', "enabled"], // secret-scan-ok -- fixture
      ['Environment="SUDO_NOPASSWD=yes mySecret"', "mySecret"], // secret-scan-ok -- fixture
      ['DB_PASSWORD="yes"', '"yes"'], // secret-scan-ok -- fixture
      ['SUDO_PASSWORD="yes"', '"yes"'], // secret-scan-ok -- fixture
      ['SUDO_PASSWORD="no"', '"no"'], // secret-scan-ok -- fixture
      ['PASSWORD="1"', '"1"'], // secret-scan-ok -- fixture
      ['PASSWD="0"', '"0"'], // secret-scan-ok -- fixture
      ['PIANO_PASSWORD="yes"', '"yes"'], // secret-scan-ok -- fixture
      ['NOPASSWD_SECRET="yes"', '"yes"'], // secret-scan-ok -- fixture
      ['{"sudoNoPassword": "hunter2"}', "hunter2"], // secret-scan-ok -- fixture
      ['{"password": "yes"}', '"yes"'], // secret-scan-ok -- fixture
      ['sudo_nopasswd: "hunter2"', "hunter2"], // secret-scan-ok -- fixture
      ['password: "yes"', '"yes"'], // secret-scan-ok -- fixture
      // Non-sentence values after PASS:, sentences containing keys, and other pass/PASS forms stay masked
      ["PASS: hunter2", "hunter2"], // secret-scan-ok -- fixture
      ["PASS: supersecret", "supersecret"], // secret-scan-ok -- fixture
      ["PASS: two words", "two words"], // secret-scan-ok -- fixture
      ["PASS: correct horse battery staple", "horse battery"], // secret-scan-ok -- fixture
      ["PASS: Correct Horse Battery Staple", "Horse Battery"], // secret-scan-ok -- fixture
      ["PASS: the is a", "the is a"], // secret-scan-ok -- fixture
      ["PASS: all five checks are MySecret", "MySecret"], // secret-scan-ok -- fixture
      ["PASS: all five checks are xkcdqwrtplmn", "xkcdqwrtplmn"], // secret-scan-ok -- fixture
      ["PASS: my pin is 1234", "1234"], // secret-scan-ok -- fixture
      ["PASS: all five checks are green, API_KEY=fake-secret-99", "fake-secret-99"], // secret-scan-ok -- fixture
      ["PASS: all five checks are sk-proj-abc123XYZ7890abcdef1234", "sk-proj-abc123"], // secret-scan-ok -- fixture
      ['PASS="all five checks are green"', "all five"], // secret-scan-ok -- fixture
      ['Environment="PASS=all five checks are green"', "all five"], // secret-scan-ok -- fixture
      ["PASS=five checks are green", "five"], // secret-scan-ok -- fixture
      ["PASS=hunter2", "hunter2"], // secret-scan-ok -- fixture
      ["pass: all five checks are green", "all five"], // secret-scan-ok -- fixture
      ["Pass: all five checks are green", "all five"], // secret-scan-ok -- fixture
      ["DB_PASS: all five checks are green", "all five"], // secret-scan-ok -- fixture
      ["DB_PASS: hunter2", "hunter2"], // secret-scan-ok -- fixture
      ['"pass": "all five checks are green"', "all five"], // secret-scan-ok -- fixture
      ['"PASS": "all five checks are green"', "all five"], // secret-scan-ok -- fixture
      ['PASS: "all five checks are green"', "all five"], // secret-scan-ok -- fixture
      ["PASS: 'all five checks are green'", "all five"], // secret-scan-ok -- fixture
    ] as const) {
      const { text } = redactCredentialAssignments(line, { flush: true });
      expect(text, line).not.toContain(secret);
      expect(text, line).toContain("[REDACTED:");
    }
  });

  it("handles adversarial long lines across Bearer, URL, JSON, and YAML matchers in linear time", () => {
    const inputs = [
      `https://${"a".repeat(65_536)}`,
      "https://".repeat(8_192),
      `Authorization:${" ".repeat(65_536)}`,
      "Authorization: ".repeat(4_096),
      `"${"a".repeat(65_536)}": "val"`,
      '"a":'.repeat(16_384),
      `password:${" ".repeat(65_536)}`,
      " ".repeat(65_536) + "password: val",
      `credential: ${"a".repeat(65_536)},`,
      `a${"0".repeat(65_536)}x=val`,
    ];
    for (const input of inputs) {
      const started = performance.now();
      redactCredentialAssignments(input);
      expect(performance.now() - started).toBeLessThan(100);
    }
  });
});
