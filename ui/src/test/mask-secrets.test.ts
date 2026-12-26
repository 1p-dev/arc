import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { maskSecrets } from "@/components/assistant-ui/thread/utils";

// Synthetic test tokens built dynamically so no literal credential shape appears in source.
const rep = (ch: string, n: number) => ch.repeat(n);
const join = (...parts: string[]) => parts.join("");

describe("maskSecrets", () => {
  it("masks every structured secret pattern at its real length", () => {
    const cases: Array<{ label: string; secret: string; text?: string }> = [
      { label: "OpenAI-style sk- (short 23 chars)", secret: join("sk-", rep("a1", 10)) },
      { label: "OpenAI-style sk- (long 51 chars)", secret: join("sk", "-proj-", rep("Ab3d", 11)) },
      { label: "pk- key (23 chars)", secret: join("pk-", rep("b2", 10)) },
      { label: "Stripe sk_org_live_ key", secret: join("sk", "_org_live_", rep("Z9a1", 6)) },
      { label: "GitHub PAT ghp_ (40 chars)", secret: join("ghp", "_", rep("c3D4", 9)) },
      { label: "GitHub OAuth gho_ (40 chars)", secret: join("gho", "_", rep("e5F6", 9)) },
      { label: "GitHub fine-grained PAT", secret: join("github", "_pat_", rep("g7H8", 6)) },
      { label: "GitLab PAT glpat- (26 chars)", secret: join("glpat", "-", rep("i9J0", 5)) },
      { label: "Slack xoxb- (short 15 chars)", secret: join("xoxb", "-", "1234567890") },
      { label: "Slack xoxb- (real 45 chars)", secret: join("xoxb", "-", "1234567890-1234567890-", rep("k1L2", 4)) },
      { label: "Slack xwfp- token", secret: join("xwfp", "-", rep("m3N4", 5)) },
      { label: "Google AIza key", secret: join("AI", "za", rep("SyA1b", 6)) },
      { label: "Google OAuth client secret", secret: join("GOC", "SPX-", rep("aB3_", 7)) },
      { label: "Google refresh 1//x token", secret: join("1//", "x", rep("Pq9R", 6)) },
      { label: "AWS AWPA key", secret: join("AW", "PA", rep("9X2K", 4)) },
      { label: "Fold API key", secret: join("fold", "_", rep("A1b2", 6)) },
      { label: "Resend API key", secret: join("re", "_", "Ab1cDe2f_", rep("3gHi", 6)) },
      { label: "Player One ek_ key", secret: join("ek", "_", rep("a1B2", 5)) },
      { label: "Player One eh_ key", secret: join("eh", "_", rep("c3D4", 5)) },
      { label: "Player One uat_ key", secret: join("uat", "_", rep("e5F6", 5)) },
      { label: "Player One crk_ key", secret: join("crk", "_", rep("g7H8", 5)) },
      {
        label: "Bearer token (27 chars)",
        secret: join("Bearer ", rep("t1U2", 5)),
        text: join("Authorization: Bearer ", rep("t1U2", 5)),
      },
      { label: "XXXX-XXXX-XXXX-XXXX key (27 chars)", secret: join("ABCD12", "-", "EFGH34", "-", "IJKL56", "-", "MNOP78") },
      { label: "JWT", secret: join("eyJ", rep("aB1c", 4), ".", rep("dE2f", 3), ".", rep("gH3i", 3)) },
      {
        label: "run_notice callback URL",
        secret: join("rn_", rep("q4R5", 5)),
        text: join("https://host.example/webhooks/rn_", rep("q4R5", 5)),
      },
      {
        label: "PEM block",
        secret: join("-----BEGIN ", "TEST KEY-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A\n-----END ", "TEST KEY-----"),
      },
    ];

    for (const { label, secret, text } of cases) {
      const input = text ?? `Value: ${secret} done`;
      const output = maskSecrets(input);
      expect(output, label).not.toContain(secret.replace(/^Bearer\s+/, ""));
      expect(output, label).toContain("******");
      // Idempotent across repeated masking passes.
      expect(maskSecrets(output), `${label} idempotence`).toBe(output);
    }
  });

  it("masks runtime context patterns (env assignments, plain and stringified JSON fields, CLI flags, short Bearer)", () => {
    const envVal = join("hunter2", "hunter2", "hunter2");
    const quotedVal = join("my-unprefixed", "-fixture-val");
    const jsonToken = join("unprefixed", "-token-val");
    const nestedToken = join("nested", "-fixture-val");
    expect(maskSecrets(`OPENAI_API_KEY=${envVal}`)).toBe("OPENAI_API_KEY=******");
    expect(maskSecrets(`API_SECRET="${quotedVal}"`)).toBe('API_SECRET="******"');
    expect(maskSecrets(JSON.stringify({ password: "correct horse battery" }))).toBe('{"password":"******"}');
    expect(maskSecrets(JSON.stringify({ token: jsonToken }))).toBe('{"token":"******"}');
    expect(maskSecrets(JSON.stringify({ payload: JSON.stringify({ token: nestedToken }) }))).toBe(
      '{"payload":"{\\"token\\":\\"******\\"}"}',
    );
    expect(maskSecrets("curl --token abcdefghij https://api.example.test")).toBe(
      "curl --token ****** https://api.example.test",
    );
    expect(maskSecrets("Authorization: Bearer abc.def")).toBe("Authorization: Bearer ******");
    expect(
      maskSecrets(join("RUN_ON_NOTIFY_URL=https://host.example/webhooks/rn_", rep("q4R5", 5), " bash run.sh")),
    ).toBe("RUN_ON_NOTIFY_URL=****** bash run.sh");
  });

  it("keeps vault refs, uppercase and lowercase hex digests, session keys, URLs, and plain canon-prefixed identifiers readable", () => {
    const randomKey = join("k9M2xP7qL4", "vN8wR1tY5z", "B3cF6hJ0dG", "8sA2eU4iO9");
    expect(randomKey).toHaveLength(40);
    expect(maskSecrets(`API key: ${randomKey}`)).toBe("API key: ******");

    // Query parameter values are still masked (not URL path segments).
    expect(maskSecrets(`https://api.example.test/v1?key=${randomKey}`)).toBe("https://api.example.test/v1?key=******");
    expect(maskSecrets(`https://api.example.test/v1?q=${randomKey}`)).toBe("https://api.example.test/v1?q=******");

    // `/__files__` URLs (both 32-hex and mixed-case path tokens) stay untouched.
    const qrHexUrl = "![QR](/__files__/a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4/whatsapp-qr.png)";
    expect(maskSecrets(qrHexUrl)).toBe(qrHexUrl);
    const qrMixedUrl = "![QR](/__files__/A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6/whatsapp-qr.png)";
    expect(maskSecrets(qrMixedUrl)).toBe(qrMixedUrl);
    const httpsPathUrl = "https://cdn.example.test/assets/A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6/img.png";
    expect(maskSecrets(httpsPathUrl)).toBe(httpsPathUrl);

    // Vault references are refs, not secret values, and stay readable standalone and in context fields.
    const vaultRef = "vault:12345678-1234-1234-1234-123456789abc";
    const bracedVaultRef = "vault:{551135d4-2242-404e-a29a-f1f1659c6446}";
    expect(maskSecrets(`Use ${vaultRef} and ${bracedVaultRef}`)).toBe(`Use ${vaultRef} and ${bracedVaultRef}`);
    expect(maskSecrets(`API_KEY=${vaultRef}`)).toBe(`API_KEY=${vaultRef}`);
    expect(maskSecrets(JSON.stringify({ apiKey: vaultRef }))).toBe(JSON.stringify({ apiKey: vaultRef }));

    // Pure lowercase and uppercase hex digests of length 32, 40, and 64 stay untouched.
    const hex32 = "d41d8cd98f00b204e9800998ecf8427e";
    const gitSha = "7816266cf6858868f615e99424fa41586b587344";
    const sha256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    const upperHex32 = hex32.toUpperCase();
    const upperSha1 = gitSha.toUpperCase();
    const upperSha256 = sha256.toUpperCase();
    const upperAccaSha256 = "ACCA0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789AB";
    expect(maskSecrets(`id=${hex32} commit=${gitSha} hash=${sha256}`)).toBe(
      `id=${hex32} commit=${gitSha} hash=${sha256}`,
    );
    expect(maskSecrets(`id=${upperHex32} commit=${upperSha1} hash=${upperSha256} acca=${upperAccaSha256}`)).toBe(
      `id=${upperHex32} commit=${upperSha1} hash=${upperSha256} acca=${upperAccaSha256}`,
    );

    // Plain session keys (`agent:<id>:...`) stay readable standalone, in prose, and in fields.
    const plainSessionKeys = [
      "agent:main:main",
      "agent:main:dashboard:550e8400-e29b-41d4-a716-446655440000",
      "agent:main:subagent:a2a-38f276d5-8795-4816-a97e-56f77c3bd1ab",
      "agent:main:subagent:harness-0123456789abcdef01234567",
      `agent:main:a2a:${hex32}`,
    ];
    for (const sessionKey of plainSessionKeys) {
      expect(maskSecrets(`Chat ${sessionKey} finished`), sessionKey).toBe(`Chat ${sessionKey} finished`);
      expect(maskSecrets(`sessionKey=${sessionKey}`), sessionKey).toBe(`sessionKey=${sessionKey}`);
      expect(maskSecrets(`its key: ${sessionKey}`), sessionKey).toBe(`its key: ${sessionKey}`);
      expect(maskSecrets(JSON.stringify({ sessionKey })), sessionKey).toBe(JSON.stringify({ sessionKey }));
    }

    // Plain identifiers carrying canon prefixes stay readable.
    const readableIdentifiers = [
      "fold_memory_tool",
      "fold_memory_search_tool",
      "fold_oauth_state",
      "fold_oauth_state_cookie",
      "FOLD_TOKEN_G1",
      "FOLD_OAUTH_STATE",
      "re_render_tree()",
      "re_render_component_tree()",
      "def re_compile_patterns_cache",
      join("sk", "-learn-pipeline-example"),
      "pk-example-component-name",
      "xwfp-example-only-alpha",
      "gsk_widget_render_helper",
      "gsk_api_key_placeholder",
      "GSK_TOKEN_V2_PLACEHOLDER",
      "pplx-example-model-description",
      "pplx-70b-online",
      "pplx-llama-3-70b-chat",
      "wrapStreamFnSanitizeMalformedToolCalls",
    ];
    for (const ident of readableIdentifiers) {
      expect(maskSecrets(`See ${ident} for details.`), ident).toBe(`See ${ident} for details.`);
    }
  });

  it("masks real fold_<8>_<32> tokens and gsk_/pplx- tokens with underscores or hyphens while keeping plain words readable", () => {
    const foldReal = join("fold", "_", "aB3dE5fG", "_", rep("hI9jK1lM", 4));
    const foldWithNanoidPunct = join("fold", "_", "aB3d-5fG", "_", "hI9j_1lM", rep("3nO5pQ7r", 3));
    const gskUnderscore = join("gsk", "_", rep("A1b2", 3), "_", rep("C3d4", 3));
    const gskHyphen = join("gsk", "_", rep("A1b2", 3), "-", rep("C3d4", 3));
    const pplxUnderscore = join("pplx", "-", rep("E5f6", 3), "_", rep("G7h8", 3));
    const pplxHyphen = join("pplx", "-", rep("E5f6", 3), "-", rep("G7h8", 3));

    expect(foldReal.slice("fold_".length)).toHaveLength(41);
    expect(foldWithNanoidPunct.slice("fold_".length)).toHaveLength(41);

    for (const [label, secret] of [
      ["Fold token fold_<8>_<32>", foldReal],
      ["Fold token fold_<8>_<32> with nanoid _ and -", foldWithNanoidPunct],
      ["gsk_ token with underscore in body", gskUnderscore],
      ["gsk_ token with hyphen in body", gskHyphen],
      ["pplx- token with underscore in body", pplxUnderscore],
      ["pplx- token with hyphen in body", pplxHyphen],
    ] as const) {
      const output = maskSecrets(`Token: ${secret} done`);
      expect(output, label).toBe("Token: ****** done");
      expect(maskSecrets(output), `${label} idempotence`).toBe(output);
    }

    for (const plain of [
      "fold_oauth_state_cookie",
      "FOLD_OAUTH_STATE_V2",
      "gsk_widget_render_helper",
      "GSK_API_KEY_V2_PLACEHOLDER",
      "pplx-example-model-description",
      "pplx-llama-3-70b-chat",
    ]) {
      expect(maskSecrets(`See ${plain} here`), plain).toBe(`See ${plain} here`);
    }
  });

  it("masks keys glued onto agent session-key prefixes while keeping plain session keys readable", () => {
    const skKey = join("sk", "-proj-", rep("Ab3d", 6));
    const ghpKey = join("ghp", "_", rep("c3D4", 9));
    const mixed32 = join("A1b2C3d4", "E5f6G7h8", "I9j0K1l2", "M3n4O5p6");
    const lowerMixed32 = join("a1b2c3d4", "e5f6g7h8", "i9j0k1l2", "m3n4o5p6");
    expect(maskSecrets(`agent:main:${skKey}`)).toBe("agent:main:******");
    expect(maskSecrets(`agent:x:${ghpKey}`)).toBe("agent:x:******");
    expect(maskSecrets(`agent:x:${mixed32}`)).toBe("agent:x:******");
    expect(maskSecrets(`agent:x:${lowerMixed32}`)).toBe("agent:x:******");
    expect(maskSecrets("agent:main:dashboard:550e8400-e29b-41d4-a716-446655440000")).toBe(
      "agent:main:dashboard:550e8400-e29b-41d4-a716-446655440000",
    );
  });

  it("masks bare Bearer 40-char hex tokens (upper and lower) while keeping hex digests in prose readable", () => {
    const lowerHex40 = "7816266cf6858868f615e99424fa41586b587344";
    const upperHex40 = lowerHex40.toUpperCase();
    expect(maskSecrets(`Bearer ${lowerHex40}`)).toBe("Bearer ******");
    expect(maskSecrets(`Bearer ${upperHex40}`)).toBe("Bearer ******");
    expect(maskSecrets(`commit ${lowerHex40} and ${upperHex40}`)).toBe(`commit ${lowerHex40} and ${upperHex40}`);
  });

  it("masks short values after lower and mixed-case env names while keeping ordinary prose readable", () => {
    const shortVal = join("s3c", "ret", "42");
    const quotedVal = join("tok", "en", "99");

    // Task examples: .env, YAML, and shell export lines with lower or mixed-case names.
    const maskedCases: Array<{ input: string; expected: string }> = [
      { input: join("api_", "key=", shortVal), expected: "api_key=******" },
      { input: join("pass", "word=", shortVal), expected: "password=******" },
      { input: join("openai_api_", "key: ", shortVal), expected: "openai_api_key: ******" },
      { input: join('export api_', 'key="', quotedVal, '"'), expected: 'export api_key="******"' },
      { input: join("export api_", "key='", quotedVal, "'"), expected: "export api_key='******'" },
      { input: join('export pass', 'word="', quotedVal, '"'), expected: 'export password="******"' },
      { input: join("Pass", "word=", shortVal), expected: "Password=******" },
      { input: join("OpenAI_Api_", "Key: ", shortVal), expected: "OpenAI_Api_Key: ******" },
      { input: join("api_", "key = ", shortVal), expected: "api_key = ******" },
      { input: join("Key: api_", "key=", shortVal), expected: "Key: api_key=******" },
      { input: join("Password: pass", "word=", shortVal), expected: "Password: password=******" },
      { input: join("OPENAI_API_", "KEY=", shortVal), expected: "OPENAI_API_KEY=******" },
      { input: join("TOK", "EN: ", shortVal), expected: "TOKEN: ******" },
    ];
    for (const { input, expected } of maskedCases) {
      const output = maskSecrets(input);
      expect(output, input).toBe(expected);
      expect(maskSecrets(output), `${input} idempotence`).toBe(output);
    }

    // Vault refs and session keys stay readable under lower-case env names too.
    const vaultRef = "vault:12345678-1234-1234-1234-123456789abc";
    expect(maskSecrets(`api_key=${vaultRef}`)).toBe(`api_key=${vaultRef}`);
    expect(maskSecrets(`openai_api_key: ${vaultRef}`)).toBe(`openai_api_key: ${vaultRef}`);
    expect(maskSecrets("session_key: agent:main:main")).toBe("session_key: agent:main:main");

    // Glued secrets on a session-key assignment still mask via structured/generic passes.
    const skKey = join("sk", "-proj-", rep("Ab3d", 6));
    expect(maskSecrets(`sessionKey=agent:main:${skKey}`)).toBe("sessionKey=agent:main:******");

    // Ordinary prose (no underscore and no tight `=`) stays unmasked.
    const readableProse = [
      "Primary key: id",
      "The monkey: banana",
      "Password: required for login",
      "token: 512 max",
      "API key: stored in the vault",
      "Secret: keep this out of chat",
      "Credentials: none configured",
      "password = required",
      "key = value",
      "token = 512",
      "foo_bar key: baz",
    ];
    for (const line of readableProse) {
      expect(maskSecrets(line), line).toBe(line);
    }
  });

  it("masks additional credential assignment forms while leaving ordinary settings and code readable", () => {
    const val = join("s3c", "ret", "99");
    const maskedCases: Array<{ input: string; expected: string }> = [
      { input: join("DB_", "PASS=", val), expected: "DB_PASS=******" },
      { input: join("PG", "PASS=", val), expected: "PGPASS=******" },
      { input: join("MYSQL_", "PWD=", val), expected: "MYSQL_PWD=******" },
      { input: join("DB_", "PW=", val), expected: "DB_PW=******" },
      { input: join("SSH_", "PASSPHRASE=", val), expected: "SSH_PASSPHRASE=******" },
      { input: join("AZURE_", "PAT=", val), expected: "AZURE_PAT=******" },
      { input: join("AWS_", "CREDS=", val), expected: "AWS_CREDS=******" },
      { input: join("DB_PASSWORD_", "1=", val), expected: "DB_PASSWORD_1=******" },
      { input: join("API_TOKEN_", "VALUE=", val), expected: "API_TOKEN_VALUE=******" },
      { input: join("OAUTH_TOKEN_", "V2=", val), expected: "OAUTH_TOKEN_V2=******" },
      { input: join("CLIENT_SECRET_", "VALUE=", val), expected: "CLIENT_SECRET_VALUE=******" },
      { input: `PASSWORD=\`${val} extra\``, expected: "PASSWORD=****** extra`" },
      { input: `API_KEY=\`${val} extra\``, expected: "API_KEY=****** extra`" },
      // Non-env context patterns (Authorization headers) must never inherit env non-secret exemptions.
      { input: "Authorization: Bearer test", expected: "Authorization: Bearer ******" },
      { input: "Authorization: Bearer example", expected: "Authorization: Bearer ******" },
      { input: "Authorization: Bearer 12345", expected: "Authorization: Bearer ******" },
      { input: "Authorization: Bearer 95/95", expected: "Authorization: Bearer ******/95" },
      { input: "Authorization: Bearer MyToken123 = foo", expected: "Authorization: Bearer ****** = foo" },
    ];
    for (const { input, expected } of maskedCases) {
      const output = maskSecrets(input);
      expect(output, input).toBe(expected);
      expect(maskSecrets(output), `${input} idempotence`).toBe(output);
    }

    const readable = [
      "PWD=/home/user/work",
      "OLDPWD=/tmp",
      "OLD_PWD=/tmp",
      "BYPASS=custom-mode-1",
      "GIT_ASKPASS=/usr/bin/ssh-askpass",
      "PW_HEADLESS=1",
      "OAUTH=client-v2",
      "NO_AUTH=1",
      "HTTP_AUTH=basic",
      'auth: "plugin"',
      "COMPAT=v2-strict",
      "KEY_ID=kid-1234567890",
      "TOKEN_LIMIT=4096",
      "const cred = store.profiles?.[profileId];",
      "outcome.kind === 'call' ? PASS : FAIL",
      "auth=${authMode}",
      "<AuthBadges auth={auth} />",
      "passphrase={passphrase}",
      "token === expected",
      "PASS: the dashboard-owned job's",
      "PASS: 514 readiness samples",
      "PASS: 95/95",
      "**Live check, all PASS:**",
      "All PASS: (A) realistic test",
      "since_last_pass=no",
      "pass=true",
      "TESTS_PASS=true",
      "BUILD_PASS=1",
      "first_pass: true",
      "use_passphrase: false",
      "has_creds: true",
      "key_active: true",
      "KEY_LOCAL=1",
      "PW=100",
      "player-one-vault env GH_PAT=vault:{my-gh-pat}",
      "player-one-vault env SRV_PASS='vault:{my-srv-pass}'",
      "HOST_PWD=/mnt/c/Users/dev",
      "PROJECT_PWD=/home/user/app",
      "BUILD_PWD=/build",
      "logServer.info(`Browser control listening on http://127.0.0.1:${port}/ (auth=${authMode})`);",
      'export const PASS = "PASS";',
      "const SESSION_KEY_VALUE = /^agent:[A-Za-z0-9_-]+:/u;",
      "weak_passphrase: `That passphrase is too short. Use at least ${MIN_LEN} characters.`,",
      String.raw`const BASIC_AUTH = /^\s*basic\s+([A-Za-z0-9+/=_-]+)\s*$/iu;`,
      "const BEARER_PASS: ValuePassConfig = {",
      'export const EMPTY_PASSPHRASE: PassphraseDraft = { passphrase: "", confirm: "" };',
      "<AuthBadge auth={mode ?? 'basic'} />",
      "<PassField passphrase={isProtected()} />",
      "<Badge pass={count > 0} />",
      "<Row pass={1} fail={0} />",
      "PG_AUTH=scram-sha-256",
      "POSTGRES_AUTH=trust",
      "AUTH=client_credentials",
      "WS_AUTH=device-token",
      "AUTH=passed",
      "FILE_PAT=*.tsx",
      "GLOB_PAT=src/**/*.ts",
      "REGEX_PAT=^[a-z]+$",
      "sed -n 's/pat=foo/bar/g'",
      "const key_value = map.get(k);",
      "const token_next = lexer.peek();",
    ];
    for (const line of readable) {
      expect(maskSecrets(line), line).toBe(line);
    }
  });

  // Timing-safe linear-time regression tests (no wall-clock bounds):
  // 1) Structural guard verifies the quadratic walk-back helper is gone.
  // 2) Functional size test processes 200 KB of dot-joined 33-char mixed runs with no spaces.
  it("contains no quadratic backward walk-back in URL path detection", () => {
    const source = readFileSync(path.resolve(__dirname, "../components/assistant-ui/thread/utils.ts"), "utf8");
    expect(source).not.toContain("while (tokenStart > 0");
    expect(source).not.toContain("function isInsideUrlPathSegment");
  });

  it("masks 200 KB of dot-joined 33-character mixed runs cleanly in linear time", () => {
    const run = `A1${"a".repeat(31)}`;
    expect(run).toHaveLength(33);
    const count = Math.ceil((200 * 1024) / (run.length + 1));
    const input = Array.from({ length: count }, () => run).join(".");
    expect(input.length).toBeGreaterThanOrEqual(200 * 1024);
    const expected = Array.from({ length: count }, () => "******").join(".");
    expect(maskSecrets(input)).toBe(expected);
  });
});
