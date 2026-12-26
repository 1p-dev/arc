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
      const { text, redacted } = redactTeamChatMessage(message);
      expect(redacted, label).toBe(true);
      for (const secret of secrets) {
        expect(text, label).not.toContain(secret);
      }
      const deliveredBody = text.replace("\n\n[Notice: sensitive content redacted before delivery.]", "");
      expect(deliveredBody, label).toBe(redactSensitiveText(message));
      expect(redactSensitiveText(deliveredBody), `${label} idempotence`).toBe(deliveredBody);
    }

    // F5(a) keeps the plain `token=state` param readable while masking `sig`.
    const sigResult = redactTeamChatMessage(
      `https://example.test/cb?${["token", "state"].join("=")}&${["sig", sigHex64].join("=")}`,
    );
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
      const { text, redacted } = redactTeamChatMessage(message);
      expect(redacted, label).toBe(true);
      expect(text, label).not.toContain(secret);
      const deliveredBody = text.replace("\n\n[Notice: sensitive content redacted before delivery.]", "");
      expect(deliveredBody, label).toBe(redactSensitiveText(message));
      expect(redactSensitiveText(deliveredBody), `${label} idempotence`).toBe(deliveredBody);
    }

    // G2 keeps the plain `token=state` prefix intact while masking hyphenated tail params.
    const g2Out = redactTeamChatMessage(
      `https://example.test/cb?${["token", "state"].join("=")}&${["access-token", tok14].join("=")}`,
    );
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
      const { text, redacted } = redactTeamChatMessage(msg);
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
      const { text, redacted } = redactTeamChatMessage(msg);
      expect(redacted, msg).toBe(false);
      expect(text, msg).toBe(msg);
    }
  });
});
