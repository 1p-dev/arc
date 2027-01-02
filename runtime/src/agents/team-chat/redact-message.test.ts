import { describe, expect, it } from "vitest";
import { redactSensitiveText } from "../../logging/redact.js";
import { redactTeamChatMessage } from "./runtime-thread.js";

/**
 * Two things. A teammate's message arrives as it was written (`redactTeamChatMessage`: a guess
 * at what is a key broke links and plain words). And the shared rules that logs, exports and readers outside still use
 * (`redactSensitiveText`) hide real keys and leave plain words alone: `hide` below is that function, with whether it
 * changed anything.
 */

function hide(message: string): { text: string; redacted: boolean } {
  const text = redactSensitiveText(message);
  return { text, redacted: text !== message };
}

const PLANTED = "CONTROL-TOKEN sk-shakedown-NOTAREALSECRET-4c1f9d2e-planted-for-scan";

describe("a teammate's message", () => {
  it.each([
    ["the shakedown's planted control", PLANTED],
    ["an openai-shaped key", "here you go: sk-abcd1234efgh5678"],
    ["a bearer header", "Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345"],
    ["an env assignment", 'API_TOKEN="hunter2-hunter2-hunter2"'],
    [
      "a sign-in link",
      `https://claude.ai/oauth/authorize?code=true&state=${"aB3dE5gH7".repeat(5)}&token=${"z9Y8x7".repeat(6)}`,
    ],
    ["plain words after a label", "its key: the one Alice named"],
  ])("arrives as it was written: %s", (_label, message) => {
    expect(redactTeamChatMessage(message)).toEqual({ text: message, redacted: false });
  });
});

describe("the shared rules on a message carrying a secret-shaped string", () => {
  it("masks the shakedown's own planted control", () => {
    const { text, redacted } = hide(`Verdict 2.1 passed. ${PLANTED}`);

    expect(redacted).toBe(true);
    expect(text).not.toContain(PLANTED);
    expect(text).toContain("Verdict 2.1 passed.");
  });

  it.each([
    ["an openai-shaped key", "here you go: sk-abcd1234efgh5678"],
    ["a bearer header", "Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345"],
    ["an env assignment", 'API_TOKEN="hunter2-hunter2-hunter2"'],
    ["a Player One telephony line key", "the line key is ek_abcd1234efgh"],
  ])("masks %s", (_label, message) => {
    const { text, redacted } = hide(message);

    expect(redacted).toBe(true);
    expect(text).not.toBe(message);
  });

  it("leaves an ordinary message exactly as the sender wrote it", () => {
    const message = "Lane 2.1 is green. The receiver answered on its next turn, once.";
    const { text, redacted } = hide(message);

    expect(redacted).toBe(false);
    // Byte-identical, and no notice bolted onto a message that needed none.
    expect(text).toBe(message);
  });

  it("does not mistake an ordinary hyphenated word for a token", () => {
    const { redacted } = hide("the sk-team will review it");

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
      const { text, redacted } = hide(message);

      expect(redacted).toBe(false);
      expect(text).toBe(message);
    }
  });

  it("still masks a real secret after 'key:', beside a session key", () => {
    const message = "API key: hunter2-correct-horse-battery for agent:main:aa:19b1fa71-d094-4a00-b391-fbb7a67b4e7b";
    const { text, redacted } = hide(message);

    expect(redacted).toBe(true);
    expect(text).not.toContain("hunter2-correct-horse-battery");
    expect(text).toContain("agent:main:aa:19b1fa71-d094-4a00-b391-fbb7a67b4e7b");
  });

  it("masks a value that only starts like a session key", () => {
    // Spaces, quotes and other non-key characters end the value, so this is not a session key's shape.
    const planted = "password=agent:x:s3cr3t!pa$$word-long-enough"; // secret-scan-ok -- a planted fake
    const { text } = hide(planted);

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
      const { text, redacted } = hide(message);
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
      const { text, redacted } = hide(message);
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
      const { text, redacted } = hide(message);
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
      const { text, redacted } = hide(message);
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
      const { text, redacted } = hide(message);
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
      const { text, redacted } = hide(message);
      expect(redacted, label).toBe(true);
      expect(text, label).not.toContain(secret);
      expect(redactSensitiveText(text), `${label} idempotence`).toBe(text);
    }

    // URL query param masking keeps sibling non-secret params readable.
    const urlResult = hide(`https://example.test/cb?${["token", highEntropy].join("=")}&state=ok`);
    expect(urlResult.text).toContain("&state=ok");
  });

  it("masks trust-review regression cases F1-F5 and real underscore-delimited fold_ tokens", () => {
    // All secret fixtures built dynamically at test time (no literals).
    const join = (...parts: string[]) => parts.join("");
    const hunter = join("hunt", "er2");
    const letmein = join("let", "me", "in");
    const pin8 = join("1234", "5678");
    const pin6 = join("654", "321");
    const digits32 = join("91827364", "55647382", "19283746", "55647382");
    const alnum12 = join("ab3d", "ef7g", "hi9j");
    const hex15 = join("9f31c", "4a7b2", "e84d5");
    const hex14 = join("8a42b", "9c3d1", "e5f6");
    const letters32 = join("AbCdEfGh", "IjKlMnOp", "QrStUvWx", "YzAbCdEf");
    const lower40 = join("abcdefgh", "ijklmnop", "qrstuvwx", "yzabcdef", "ghijklmn");
    const passphrase = ["cobalt", "harbor", "velvet", "lantern"].join("-");
    const shortPassphrase = ["cobalt", "harbor"].join("-");
    const versionSecret = join("1.2.3-", "Ab3dEf7g", "Hi9jKl1m", "No3pQr5s");
    const awsPathy = [join("AbCdEfGh", "IjKlM"), join("A1B2", "C3D"), join("MnOpQrSt", "UvWxYzAb", "Cd")].join("/");
    const awsB64 = [join("wJalrX", "UtnFEMI"), join("K7MDENG", "bPxRfiCY"), join("zEXAMPLE", "KEY1234+a")].join("/");
    const fakeDotKey = `${join("Ab3dEf7g", "Hi9jKl1m", "No3p")}.key`;
    const tildeToken = `~/${join("Ab3dEf7g", "Hi9jKl1m", "No3pQr5s", "Tu7vWx")}`;
    const dotSlashToken = `./${join("Ab3dEf7g", "Hi9jKl1m", "No3pQr5s", "Tu7vWx")}`;
    const slackTail = join("x9Y8z7W6", "v5U4t3S2", "r1Q0p9O8");
    const slackUrl = `https://hooks.slack.com/services/${join("T0A1", "B2C3D")}/${join("B0E5", "F6G7H")}/${slackTail}`;
    const discordTail = join("Ab3dEf7gHi9jKl1mNo3pQr5sTu7vWx9y", "Za1bCd3eFg5hIj7kLm9nOp1qRs3tUv5wXy7z");
    const discordUrl = `https://discord.com/api/webhooks/${join("123456789", "012345678")}/${discordTail}`;
    const sigHex64 = join("c2fd0f8a9b1e3d4c", "5a6b7c8d9e0f1a2b", "3c4d5e6f7a8b9c0d", "1e2f3a4b5c6d431a");
    const accessTok = join("cfyOEh1a", "2b3c4d5e", "6f7g8h9i", "0jKlzcvQ");
    const refreshTok = join("zhwroyab", "cdefghij", "klmnopqr", "stuvbnxx");
    const foldRealWithUnderscore = [
      "fold",
      join("aB3d", "E5fG"),
      join("hI9jK1lM", "3nO5pQ7r", "S9tU1vW3", "xY5zA7bC"),
    ].join("_");

    const cases: Array<[string, string, string[]]> = [
      // F1: passwords with either separator, quoted/unquoted, letter-only, or numeric.
      ["F1 yaml password colon", `password: ${hunter}`, [hunter]],
      ["F1 yaml password quoted", `password: "${hunter}"`, [hunter]],
      ["F1 quoted short password", `password='${join("p@", "ss")}'`, [join("p@", "ss")]],
      ["F1 letter-only password=", `password=${letmein}`, [letmein]],
      ["F1 numeric db_password=", `db_password=${pin8}`, [pin8]],
      ["F1 ALL-CAPS numeric PASSWORD=", `PASSWORD=${pin8}`, [pin8]],
      // F2: short, digit-free, passphrase, numeric (>5 digits), and long-suffix version keys.
      ["F2 12-char lower+digit api_key:", `api_key: ${alnum12}`, [alnum12]],
      ["F2 15-char hex api_key=", `api_key=${hex15}`, [hex15]],
      ["F2 12-char lower+digit x_api_key=", `x_api_key=${alnum12}`, [alnum12]],
      ["F2 14-char hex X_API_KEY:", `X_API_KEY: ${hex14}`, [hex14]],
      ["F2 32 letters no digit api_key:", `api_key: ${letters32}`, [letters32]],
      ["F2 40 lowercase secret:", `secret: ${lower40}`, [lower40]],
      ["F2 hyphenated passphrase secret:", `secret: ${passphrase}`, [passphrase]],
      ["F2 hyphenated passphrase CLIENT_SECRET:", `CLIENT_SECRET: ${shortPassphrase}`, [shortPassphrase]],
      ["F2 6-digit PIN pin_secret:", `pin_secret: ${pin6}`, [pin6]],
      ["F2 32-digit numeric secret:", `secret: ${digits32}`, [digits32]],
      ["F2 version-ish long suffix key:", `key: ${versionSecret}`, [versionSecret]],
      // F3: webhook URLs whose path is the credential.
      ["F3 SLACK_WEBHOOK_SECRET=", `SLACK_WEBHOOK_SECRET=${slackUrl}`, [slackTail]],
      ["F3 slack_token: hooks URL", `slack_token: ${slackUrl}`, [slackTail]],
      ["F3 webhook_secret: Discord URL", `webhook_secret: ${discordUrl}`, [discordTail]],
      // F4: slash-bearing base64 / path-baited secrets.
      ["F4 aws_secret_access_key pathy b64", `aws_secret_access_key = ${awsPathy}`, [awsPathy]],
      ["F4 AWS_SECRET_ACCESS_KEY= 40-char b64", `AWS_SECRET_ACCESS_KEY=${awsB64}`, [awsB64]],
      ["F4 random alnum ending in .key", `secret: ${fakeDotKey}`, [fakeDotKey]],
      ["F4 tilde-prefixed random alnum", `secret: ${tildeToken}`, [tildeToken]],
      ["F4 dot-slash-prefixed random alnum", `secret: ${dotSlashToken}`, [dotSlashToken]],
      // F5: URL query tail params (signature + secondary token).
      [
        "F5 URL token query param with hex64 sig",
        `https://example.test/cb?${["token", "state"].join("=")}&${["sig", sigHex64].join("=")}`,
        [sigHex64],
      ],
      [
        "F5 URL access and refresh query params",
        `https://example.test/?${["access_token", accessTok].join("=")}&${["refresh_token", refreshTok].join("=")}`,
        [accessTok, refreshTok],
      ],
      // F6: real Fold token (`fold_<nanoid(8)>_<nanoid(32)>`) with underscore in body.
      ["F6 real fold_ token with underscore", `Fold token ${foldRealWithUnderscore} active`, [foldRealWithUnderscore]],
    ];

    for (const [label, message, secrets] of cases) {
      const { text, redacted } = hide(message);
      expect(redacted, label).toBe(true);
      for (const secret of secrets) {
        expect(text, label).not.toContain(secret);
      }
      expect(redactSensitiveText(text), `${label} idempotence`).toBe(text);
    }

    // F5(a) keeps the plain `token=state` param readable while masking `sig`.
    const sigResult = hide(`https://example.test/cb?${["token", "state"].join("=")}&${["sig", sigHex64].join("=")}`);
    expect(sigResult.text).toContain(`?${["token", "state"].join("=")}&sig=`);
  });

  it("masks review delta cases G1 (weak literal passwords) and G2 (hyphenated query param names)", () => {
    const join = (...parts: string[]) => parts.join("");
    const pwTest = join("te", "st");
    const pwDefault = join("defa", "ult");
    const pwDummy = join("dum", "my");
    const pwNone = join("no", "ne");
    const tok14 = join("ab3d", "ef7g", "hi9j", "12");
    const key15 = join("cd4e", "fg8h", "jk0m", "345");

    const cases: Array<[string, string, string]> = [
      ["G1 password=test", `${join("pass", "word")}=${pwTest}`, pwTest],
      ["G1 DB_PASSWORD=default", `${join("DB_", "PASSWORD")}=${pwDefault}`, pwDefault],
      ["G1 password: dummy", `${join("pass", "word")}: ${pwDummy}`, pwDummy],
      ["G1 password=none", `${join("pass", "word")}=${pwNone}`, pwNone],
      [
        "G2 hyphenated access-token in query tail",
        `https://example.test/cb?${["token", "state"].join("=")}&${["access-token", tok14].join("=")}`,
        tok14,
      ],
      [
        "G2 hyphenated X-Api-Key in query tail",
        `https://example.test/cb?${["token", "state"].join("=")}&${["X-Api-Key", key15].join("=")}`,
        key15,
      ],
    ];

    for (const [label, message, secret] of cases) {
      const { text, redacted } = hide(message);
      expect(redacted, label).toBe(true);
      expect(text, label).not.toContain(secret);
      expect(redactSensitiveText(text), `${label} idempotence`).toBe(text);
    }

    // G2 keeps the plain `token=state` prefix intact while masking hyphenated tail params.
    const g2Out = hide(`https://example.test/cb?${["token", "state"].join("=")}&${["access-token", tok14].join("=")}`);
    expect(g2Out.text).toContain(`?${["token", "state"].join("=")}&access-token=***`);
  });

  it("masks additional credential env assignments while keeping ordinary settings and code readable", () => {
    const join = (...parts: string[]) => parts.join("");
    const val = join("s3cr", "3tVal", "99");
    const alphaVal = join("let", "me", "in");

    const maskedInputs = [
      `env ${join("DB_", "PASS")}=${val}`,
      `env ${join("MYSQL_", "PWD")}=${val}`,
      `env ${join("DB_", "PW")}=${val}`,
      `env ${join("SSH_", "PASSPHRASE")}=${alphaVal}`,
      `env ${join("AZURE_", "PAT")}=${val}`,
      `env ${join("AWS_", "CREDS")}=${val}`,
      `env ${join("DB_PASSWORD_", "1")}=${val}`,
      `env ${join("API_TOKEN_", "VALUE")}=${val}`,
      `env ${join("OAUTH_TOKEN_", "V2")}=${val}`,
      `env ${join("CLIENT_SECRET_", "VALUE")}=${val}`,
      `db_pass=${alphaVal}`,
      `mysql_pwd=${alphaVal}`,
      `db_pw=${alphaVal}`,
      `PASSWORD=\`${val} extra\``,
      `s/password=${val}!`,
    ];
    for (const msg of maskedInputs) {
      const { text, redacted } = hide(msg);
      expect(redacted, msg).toBe(true);
      expect(text, msg).not.toContain(val);
      expect(text, msg).not.toContain(alphaVal);
    }

    const readableInputs = [
      "PWD=/home/user/work and OLDPWD=/tmp",
      "BYPASS=custom-mode-1 and GIT_ASKPASS=/usr/bin/ssh-askpass",
      'OAUTH=client-v2, NO_AUTH=1, HTTP_AUTH=basic, and auth: "plugin"',
      "COMPAT=v2-strict and KEY_ID=kid-1234567890",
      "const cred = store.profiles?.[profileId];",
      "outcome.kind === 'call' ? PASS : FAIL",
      "const pw = await getPlaywright();",
      "passphrase: string;",
      "PASS: 514 readiness samples and PASS: 95/95",
      "**Live check, all PASS:**",
      "PG_AUTH=scram-sha-256 and AUTH=passed",
      "HOST_PWD=/mnt/c/Users/dev and FILE_PAT=*.tsx",
      "const key_value = map.get(k); const token_next = lexer.peek();",
      "<AuthBadge auth={mode ?? 'basic'} />",
    ];
    for (const msg of readableInputs) {
      const { text, redacted } = hide(msg);
      expect(redacted, msg).toBe(false);
      expect(text, msg).toBe(msg);
    }
  });

  it("leaves bold labels, emphasized plain words, and prose intact while masking real keys behind marks", () => {
    const opaqueShort = ["k9M2", "xP7q", "L4vN"].join("");
    const opaqueLong = ["k9M2xP7q", "L4vN8wR1", "tY5zB3cF"].join("");
    const realPw = ["hunt", "er2"].join("");

    for (const message of [
      "omitted sessionKey: expected 200 to be 403",
      "Keep the password: the installer asks for it when it sets up Docker",
      "**Stripe key:** the test was not run, so the check stayed pending.",
      "- **Only a router without 5.6, no paid key:** nothing saved, or a 5.5 picked",
      "**DB password:** the installer asks for it when it sets up Docker",
      "*API key:* not configured on this host",
      "__Stripe key:__ not configured on this host",
      "you get a key: **Opus 5.6**",
      "you get a key: **Opus**.",
      "New password: The user enters a new password",
      "**New password:** The user enters a new password",
      "New password: (optional)",
      "**New password:** (optional)",
      "**New password:** [required]",
    ]) {
      const { text, redacted } = hide(message);
      expect(redacted, message).toBe(false);
      expect(text, message).toBe(message);
    }

    for (const [label, message, secret] of [
      ["opaque key straight after bold label", `**Stripe key:** ${opaqueShort}`, opaqueShort],
      ["long key straight after bold label", `**Stripe key:** ${opaqueLong}`, opaqueLong],
      ["password straight after bold label", `**DB password:** ${realPw}`, realPw],
      ["short password after New password:", `New password: ${realPw}`, realPw],
      ["short password after bold New password:", `**New password:** ${realPw}`, realPw],
      ["standalone capitalized function word after bold label", "**New password:** The", "The"],
      ["capitalized function word followed by parenthetical note", "New password: The (rotate tomorrow)", "The"],
      ["capitalized function word followed by dash note", "New password: The — change soon", "The"],
      [
        "capitalized function word after bold label followed by parenthetical",
        "**New password:** Use (temporary)",
        "Use",
      ],
      [
        "non-function word after bold New password:",
        "**Then the new password:** made in the Vault, never shown",
        "made",
      ],
      ["bracketed password after New password:", `New password: (${realPw})`, realPw],
      ["bracketed password after bold New password:", `**New password:** (${realPw})`, realPw],
      ["italic label followed by secret", `*API key:* ${opaqueShort}`, opaqueShort],
      ["underscore label followed by secret", `__Stripe key:__ ${opaqueShort}`, opaqueShort],
      ["bold label followed by bold secret", `**Stripe key:** **${opaqueShort}**`, opaqueShort],
      ["opening bold wrapping a real secret", `you get a key: **${opaqueShort}**`, opaqueShort],
      ["opening bold wrapping a secret before version", `you get a key: **${opaqueShort} 5.6**`, opaqueShort],
    ] as const) {
      const { text, redacted } = hide(message);
      expect(redacted, label).toBe(true);
      expect(text, label).not.toContain(secret);
      expect(redactSensitiveText(text), `${label} idempotence`).toBe(text);
    }
  });

  it("leaves exact %s placeholders and no-password yes/no flags intact while masking real keys", () => {
    const secretVal = ["k9M2", "xP7q", "L4vN"].join("");
    const realPw = ["hunt", "er2"].join("");

    for (const message of [
      "Run `printf 'BREVO_API_KEY=%s\\n' \"$BREVO_API_KEY\"` to write the env file.",
      'Run `printf \'BREVO_API_KEY="%s"\\n\' "$BREVO_API_KEY"` to quote it.',
      'BREVO_API_KEY=%s and DB_PASSWORD="%s"',
      'Set SUDO_NOPASSWD="yes" or SUDO_NOPASSWD="no" before running the script.',
      'Options: SUDO_NOPASSWD=\'yes\', NO_PASSWORD="true", SUDO_NO_PASSWORD="0", sudo_nopasswd: "1".',
      "PASS: all five checks are green",
    ]) {
      const { text, redacted } = hide(message);
      expect(redacted, message).toBe(false);
      expect(text, message).toBe(message);
    }

    for (const [label, message, hidden] of [
      ["placeholder with trailing secret", `BREVO_API_KEY=%s${secretVal}`, secretVal], // secret-scan-ok -- fixture
      ["quoted placeholder with trailing secret", `BREVO_API_KEY="%s${secretVal}"`, secretVal], // secret-scan-ok -- fixture
      ["secret with trailing placeholder", `BREVO_API_KEY=${secretVal}%s`, secretVal], // secret-scan-ok -- fixture
      ["placeholder followed by escaped backslash secret", `BREVO_API_KEY=%s\\n${secretVal}`, "%s"], // secret-scan-ok -- fixture
      ["nopasswd holding a real password", `SUDO_NOPASSWD="${realPw}"`, realPw],
      ["nopasswd with secret suffix", `SUDO_NOPASSWD="yes-${secretVal}"`, secretVal], // secret-scan-ok -- fixture
      ["nopasswd with non-flag value", 'SUDO_NOPASSWD="enabled"', "enabled"],
      ["real password set to yes", 'SUDO_PASSWORD="yes"', "yes"],
      ["real password set to 1", 'DB_PASSWORD="1"', "1"],
      ["unrelated key ending in password", 'PIANO_PASSWORD="yes"', "yes"],
      ["nopasswd secret key", 'NOPASSWD_SECRET="yes"', "yes"],
      ["pass sentence containing an api key", `PASS: all five checks are green, API_KEY=${secretVal}`, secretVal], // secret-scan-ok -- fixture
      [
        "pass sentence containing a prefixed token",
        `PASS: all five checks are green ${["sk", "proj", "aB3dE5fG7hI9jK1lM3nO5pQ7rS9tU1vW"].join("-")}`,
        "aB3dE5fG7hI9jK1lM3nO5pQ7rS9tU1vW",
      ],
      ["prefixed DB_PASS with password", `DB_PASS: ${realPw}`, realPw],
    ] as const) {
      const { text, redacted } = hide(message);
      expect(redacted, label).toBe(true);
      expect(text, label).not.toContain(hidden);
      expect(redactSensitiveText(text), `${label} idempotence`).toBe(text);
    }
  });
});
