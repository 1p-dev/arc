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
      `a${"0".repeat(65_536)}x=val`,
    ];
    for (const input of inputs) {
      const started = performance.now();
      redactCredentialAssignments(input);
      expect(performance.now() - started).toBeLessThan(100);
    }
  });
});
