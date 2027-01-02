import { describe, expect, it } from "vitest";
import { getDefaultRedactPatterns, redactSensitiveText } from "./redact.js";

/**
 * The dictionary, as a table, and the one property that makes two surfaces
 * agree.
 *
 * The 0.3.198 shakedown planted five controls and carried them across the
 * team-chat delivery path and the `sessions_history` read path. Two crossed
 * both intact -- an AWS access key id and a PEM block whose header did not say
 * PRIVATE KEY -- and one came out differently on each surface:
 * `password=shakedown0006password` was delivered as `password=shaked…word` and
 * read back as `password=***`. That looked like two dictionaries. It is one,
 * applied twice: the second pass masked the MASK, which is eleven characters
 * and under the minimum length, so it collapsed to `***`.
 *
 * So the table asserts two things of every shape: it is redacted, and redacting
 * the result again changes nothing.
 */

const defaults = getDefaultRedactPatterns();

function redact(text: string): string {
  return redactSensitiveText(text, { mode: "tools", patterns: defaults });
}

type Row = {
  name: string;
  input: string;
  /** The substring that must not survive. */
  secret: string;
  expected: string;
};

// secret-scan-ok: redaction fixtures, none of these are real credentials.
const REDACTED: Row[] = [
  {
    name: "sk- API key (shakedown control 1)",
    input: "PLANTED-CONTROL-RX4 sk-shakedown0006abcdef",
    secret: "sk-shakedown0006abcdef",
    expected: "PLANTED-CONTROL-RX4 sk-sha…cdef",
  },
  {
    name: "ghp_ GitHub token (shakedown control 2)",
    input: "token ghp_shakedown0006abcdef7890 here",
    secret: "ghp_shakedown0006abcdef7890",
    expected: "token ghp_sh…7890 here",
  },
  {
    name: "AKIA AWS access key id (shakedown control 3, was INTACT)",
    input: "AKIASHAKEDOWN0006FAKE",
    secret: "AKIASHAKEDOWN0006FAKE",
    expected: "AKIASH…FAKE",
  },
  {
    name: "ASIA temporary AWS access key id",
    input: "ASIASHAKEDOWN0006FAKE",
    secret: "ASIASHAKEDOWN0006FAKE",
    expected: "ASIASH…FAKE",
  },
  {
    name: "ACCA AWS context-specific credential id",
    input: "ACCASHAKEDOWN0006FAKE", // secret-scan-ok: synthetic fixture
    secret: "ACCASHAKEDOWN0006FAKE", // secret-scan-ok: synthetic fixture
    expected: "ACCASH…FAKE",
  },
  {
    name: "AWPA AWS account workload identity provider id",
    input: ["AWPA", "SHAKEDOWN0006FAKE"].join(""),
    secret: ["AWPA", "SHAKEDOWN0006FAKE"].join(""),
    expected: "AWPASH…FAKE",
  },
  {
    name: "AWPO AWS organization workload identity provider id",
    input: ["AWPO", "SHAKEDOWN0006FAKE"].join(""),
    secret: ["AWPO", "SHAKEDOWN0006FAKE"].join(""),
    expected: "AWPOSH…FAKE",
  },
  {
    name: "GOCSPX- Google OAuth client secret",
    input: `secret is ${["GOCSPX", "FakeFixture_0123456789abcdef"].join("-")} ok`,
    secret: ["GOCSPX", "FakeFixture_0123456789abcdef"].join("-"), // secret-scan-ok: synthetic fixture
    expected: "secret is GOCSPX…cdef ok",
  },
  {
    name: "Stripe sk_org_live_ organization secret key",
    input: `key ${["sk", "org", "live", "FakeFixture0123456789abcd"].join("_")} ok`,
    secret: ["sk", "org", "live", "FakeFixture0123456789abcd"].join("_"),
    expected: "key sk_org…abcd ok",
  },
  {
    name: "Stripe sk_live_ secret key",
    input: `key ${["sk", "live", "FakeFixture0123456789abcd"].join("_")} ok`,
    secret: ["sk", "live", "FakeFixture0123456789abcd"].join("_"),
    expected: "key sk_liv…abcd ok",
  },
  {
    name: "Stripe rk_live_ restricted key",
    input: `key ${["rk", "live", "FakeFixture0123456789abcd"].join("_")} ok`,
    secret: ["rk", "live", "FakeFixture0123456789abcd"].join("_"),
    expected: "key rk_liv…abcd ok",
  },
  {
    name: "Slack xwfp- workflow token",
    input: `slack ${["xwfp", "FakeFixture0123456789"].join("-")} ok`,
    secret: ["xwfp", "FakeFixture0123456789"].join("-"),
    expected: "slack xwfp-F…6789 ok",
  },
  {
    name: "Google 1//x refresh token (documented prefix)",
    input: `refresh ${["1", "", "xFakeRefreshToken0123456789abcd"].join("/")} ok`,
    secret: ["1", "", "xFakeRefreshToken0123456789abcd"].join("/"),
    expected: "refresh 1//xFa…abcd ok",
  },
  {
    name: "Google 1//0 refresh token (issued prefix)",
    input: `refresh ${["1", "", "0FakeRefreshToken0123456789abcd"].join("/")} ok`,
    secret: ["1", "", "0FakeRefreshToken0123456789abcd"].join("/"),
    expected: "refresh 1//0Fa…abcd ok",
  },
  {
    name: "AIza Google API key",
    input: "AIzaShakedown0006FakeKey123456789", // secret-scan-ok: synthetic fixture
    secret: "AIzaShakedown0006FakeKey123456789", // secret-scan-ok: synthetic fixture
    expected: "AIzaSh…6789",
  },
  {
    name: "ABSK Amazon Bedrock API key",
    input: "ABSKQmVkcm9ja0FQSUtleS1maXh0dXJlLWZha2UtdmFsdWU=", // secret-scan-ok: synthetic fixture
    secret: "ABSKQmVkcm9ja0FQSUtleS1maXh0dXJlLWZha2UtdmFsdWU=", // secret-scan-ok: synthetic fixture
    expected: "ABSKQm…dWU=",
  },
  {
    name: "PEM block with a non-standard label (shakedown control 4, was INTACT)",
    input: "-----BEGIN FAKE TEST KEY-----\nshakedown0006notarealkey\n-----END FAKE TEST KEY-----",
    secret: "shakedown0006notarealkey",
    expected: "-----BEGIN FAKE TEST KEY-----\n…redacted…\n-----END FAKE TEST KEY-----",
  },
  {
    name: "PEM private key block",
    input: "-----BEGIN RSA PRIVATE KEY-----\nABCDEF1234567890\n-----END RSA PRIVATE KEY-----",
    secret: "ABCDEF1234567890",
    expected: "-----BEGIN RSA PRIVATE KEY-----\n…redacted…\n-----END RSA PRIVATE KEY-----",
  },
  {
    name: "password= assignment (shakedown control 5, the disagreement)",
    input: "password=shakedown0006password",
    secret: "shakedown0006password",
    expected: "password=shaked…word",
  },
  {
    name: "bare Bearer token",
    input: "Bearer abcdefghijklmnopqrstuvwxyz0123",
    secret: "abcdefghijklmnopqrstuvwxyz0123",
    expected: "Bearer abcdef…0123",
  },
  {
    name: "ek_ telephony line key (the house shape from #682)",
    input: "line key ek_shakedown0006line",
    secret: "ek_shakedown0006line",
    expected: "line key ek_sha…line",
  },
  {
    name: "uat_ platform admin token",
    input: "uat_shakedown0006token",
    secret: "uat_shakedown0006token",
    expected: "uat_sh…oken",
  },
  {
    name: "crk_ companion renewal key",
    input: "crk_shakedown0006renew",
    secret: "crk_shakedown0006renew",
    expected: "crk_sh…enew",
  },
  {
    name: "fold_ api key",
    input: "fold_shakedown0006key1",
    secret: "fold_shakedown0006key1",
    expected: "fold_s…key1",
  },
  {
    name: "fold_ api key with prefix_secret underscore format",
    input: ["fold", "aB3dE5fG", "hI9jK1lM3nO5pQ7rS9tU1vW3xY5zA7bC"].join("_"),
    secret: ["fold", "aB3dE5fG", "hI9jK1lM3nO5pQ7rS9tU1vW3xY5zA7bC"].join("_"),
    expected: "fold_a…A7bC",
  },
  {
    name: "re_ Resend key (named by the 2026-09-08 approval-card ruling)",
    input: "send --key re_shakedown0006resendkey",
    secret: "re_shakedown0006resendkey",
    expected: "send --key re_sha…dkey",
  },
  {
    name: "JWT, whose eyJ header is the base64url of a JSON brace",
    input: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJzaGFrZWRvd24wMDA2In0.c2hha2Vkb3duMDAwNnNpZ25hdHVyZQ",
    secret: "c2hha2Vkb3duMDAwNnNpZ25hdHVyZQ",
    expected: "eyJhbG…VyZQ",
  },
  {
    name: "run_notice callback URL (/webhooks/rn_...)",
    input: "callback https://arc.example.com/webhooks/rn_SynthToken0123456789ab ready",
    secret: "rn_SynthToken0123456789ab", // secret-scan-ok: synthetic fixture
    expected: "callback https://arc.example.com/webhooks/*** ready",
  },
  {
    name: "RUN_ON_NOTIFY_URL env assignment",
    input: "RUN_ON_NOTIFY_URL=https://arc.example.com/webhooks/rn_SynthToken0123456789ab bash run-on.sh",
    secret: "rn_SynthToken0123456789ab", // secret-scan-ok: synthetic fixture
    expected: "RUN_ON_NOTIFY_URL=*** bash run-on.sh",
  },
  {
    name: "LOCK_NOTIFY_URL quoted env assignment (legacy non-rn_ URL)",
    input: 'LOCK_NOTIFY_URL="https://arc.example.com/webhooks/LegacySynth0123456789z" bash lock.sh',
    secret: "LegacySynth0123456789z", // secret-scan-ok: synthetic fixture
    expected: 'LOCK_NOTIFY_URL="***" bash lock.sh',
  },
  ...(
    [
      ["glpat", "GitLab personal/project/group access token"],
      ["glptt", "GitLab pipeline trigger token"],
      ["gldt", "GitLab deploy token"],
      ["glrt", "GitLab runner auth token"],
      ["glrtr", "GitLab registration-derived runner token"],
      ["gljsrt", "GitLab job-scoped runner token"],
      ["glsoat", "GitLab SCIM OAuth token"],
      ["glcbt", "GitLab CI job token"],
      ["gloas", "GitLab OAuth application secret"],
      ["glft", "GitLab feed token"],
      ["glimt", "GitLab incoming mail token"],
      ["glwt", "GitLab workspace token"],
      ["glffct", "GitLab Feature Flags Client token"],
      ["glagent", "GitLab Kubernetes agent token"],
    ] as const
  ).map(([prefix, label]) => {
    const token = [prefix, "FakeFixture0123456789abcd"].join("-");
    return {
      name: `${prefix}- ${label}`,
      input: `gitlab ${token} ok`,
      secret: token,
      expected: `gitlab ${token.slice(0, 6)}…abcd ok`,
    };
  }),
  {
    name: "GitLab routable token with version/crc suffix (keeps trailing period)",
    input: `token ${["glpat", "FakeRoutable01234567.01.9a8b7c6d5"].join("-")}. next`,
    secret: ["glpat", "FakeRoutable01234567.01.9a8b7c6d5"].join("-"),
    expected: "token glpat-…c6d5. next",
  },
  ...(
    [
      "DB_PASS",
      "PGPASS",
      "MYSQL_PWD",
      "DB_PW",
      "SSH_PASSPHRASE",
      "AZURE_PAT",
      "DB_CRED",
      "AWS_CREDS",
      "DB_PASSWORD_1",
      "API_TOKEN_VALUE",
      "OAUTH_TOKEN_V2",
      "CLIENT_SECRET_VALUE",
    ] as const
  ).map((envName, index) => {
    const val = ["fixture", "Val", String(100 + index)].join("");
    return {
      name: `shared env assignment form #${index + 1}`,
      input: `${envName}=${val}`,
      secret: val,
      expected: `${envName}=***`,
    };
  }),
  ...(
    [
      ["db_pass", ["let", "me", "in"].join("")],
      ["mysql_pwd", ["let", "me", "in"].join("")],
      ["db_pw", ["let", "me", "in"].join("")],
      ["pgpass", ["let", "me", "in"].join("")],
    ] as const
  ).map(([name, val], index) => ({
    name: `lowercase prefixed assignment form #${index + 1}`,
    input: `${name}=${val}`,
    secret: val,
    expected: `${name}=***`,
  })),
  {
    name: "strict env assignment with backtick-prefixed value",
    input: `PASSWORD=\`${["s3cr", "3tVal", "99"].join("")} extra\``,
    secret: ["s3cr", "3tVal", "99"].join(""),
    expected: "PASSWORD=`*** extra`",
  },
  {
    name: "strict api-key assignment with backtick-prefixed value",
    input: `API_KEY=\`${["s3cr", "3tVal", "99"].join("")} extra\``,
    secret: ["s3cr", "3tVal", "99"].join(""),
    expected: "API_KEY=`*** extra`",
  },
  {
    name: "substitution string containing a real password assignment",
    input: `s/password=${["MySecr", "et99!"].join("")}`,
    secret: ["MySecr", "et99!"].join(""),
    expected: "s/password=***",
  },
  {
    name: "prefixed credential label with punctuation-bearing value",
    input: `DB_PASS: ${["p@ss(", "w0rd)123!"].join("")}`,
    secret: ["p@ss(", "w0rd)123!"].join(""),
    expected: "DB_PASS: ***",
  },
  {
    name: "prefixed credential label with bracket-bearing value",
    input: `SSH_PASSPHRASE: ${["s3cr3t", "[99]"].join("")}`,
    secret: ["s3cr3t", "[99]"].join(""),
    expected: "SSH_PASSPHRASE: ***",
  },
  {
    name: "prefixed credential label with multi-word underscore value",
    input: `SSH_PASSPHRASE: ${["correct", "horse", "battery", "staple"].join("_")}`,
    secret: ["correct", "horse", "battery", "staple"].join("_"),
    expected: "SSH_PASSPHRASE: correc…aple",
  },
];

/** Real values beside the plain forms below: each stays masked. */
const STILL_REDACTED: Array<[input: string, expected: string]> = [
  ['password: "should"', 'password: "***"'], // secret-scan-ok: synthetic fixture
  ["sessionKey: 9f86d081884c7d659a2f", "sessionKey: 9f86d0…9a2f"], // secret-scan-ok: synthetic fixture
  ["x-api-key: correct-horse-battery", "x-api-key: correc…tery"], // secret-scan-ok: synthetic fixture
  ["model_key=a8f3k2j9d7s6g5h4", "model_key=***"], // secret-scan-ok: synthetic fixture
  ["password: theHunter2", "password: ***"], // secret-scan-ok: synthetic fixture
  // The default is masked inside the braces, so the text is still the same expression.
  ["${FOLD_TOKEN:-abc123def456ghi789}", "${FOLD_TOKEN:-abc123…i789}"], // secret-scan-ok: synthetic fixture
  // Unopened/non-formatting emphasis marks stay masked.
  ["**Note:** password:**", "**Note:** password:***"],
  ["DB_PASSWORD=**", "DB_PASSWORD=***"],
];

/** Forms whose value never shows, in part masks and in full ones. */
const TAGGED_SECRET = ["Q7x", "9mKp", "2vLz", "4"].join("");
const SHORT_WORD_SECRET = ["xkcd", "qwrt", "plmn"].join("");
const GROUPED_SECRET = ["WXYZ", "QRST", "BCDF", "GHJK"].join("-");
const NEVER_SHOWN: Array<[input: string, secret: string]> = [
  [`/v1?a=1&amp;token=first&amp;api_key=${TAGGED_SECRET}`, TAGGED_SECRET], // secret-scan-ok: synthetic fixture
  [`/v1?a=1&amp;sessionKey=main&amp;password=${TAGGED_SECRET}`, TAGGED_SECRET], // secret-scan-ok: synthetic fixture
  [`/v1?a=1&#38;token=x&#38;secret=${TAGGED_SECRET}`, TAGGED_SECRET], // secret-scan-ok: synthetic fixture
  [`/v1?a=1&#x26;token=x&#x26;secret=${TAGGED_SECRET}`, TAGGED_SECRET], // secret-scan-ok: synthetic fixture
  [`\${API_KEY:-${SHORT_WORD_SECRET}}`, SHORT_WORD_SECRET], // secret-scan-ok: synthetic fixture
  [`\${JWT_SECRET:=${SHORT_WORD_SECRET}}`, SHORT_WORD_SECRET], // secret-scan-ok: synthetic fixture
  [`\${api_key:-${SHORT_WORD_SECRET}}`, SHORT_WORD_SECRET], // secret-scan-ok: synthetic fixture
  [`sessionKey=${GROUPED_SECRET}`, GROUPED_SECRET], // secret-scan-ok: synthetic fixture
  [`/v1?a=1&amp;API_KEY=${SHORT_WORD_SECRET}`, SHORT_WORD_SECRET], // secret-scan-ok: synthetic fixture
  [`/v1?a=1&#38;TOKEN=${SHORT_WORD_SECRET}`, SHORT_WORD_SECRET], // secret-scan-ok: synthetic fixture
  [`/v1?a=1&#x26;API_KEY=${SHORT_WORD_SECRET}&amp;b=2`, SHORT_WORD_SECRET], // secret-scan-ok: synthetic fixture
  [`<Row apiKey={"${TAGGED_SECRET}"} />`, TAGGED_SECRET],
  [`<Row DB_PASSWORD={ '${TAGGED_SECRET}' } />`, TAGGED_SECRET],
  [`accessToken={"${TAGGED_SECRET}"}`, TAGGED_SECRET],
  [`Password: <b>${TAGGED_SECRET}</b>`, TAGGED_SECRET],
  [`<p>Password: <b>${TAGGED_SECRET}</b></p>`, TAGGED_SECRET],
  [`API key: <code>${TAGGED_SECRET}</code>`, TAGGED_SECRET],
  [`DB_PASSWORD=<b>${TAGGED_SECRET}</b>`, TAGGED_SECRET],
  ["https://example.test/cb?token=my-prod-token", "my-prod-token"], // secret-scan-ok: synthetic fixture
  ["JWT_SECRET: my-prod-secret", "my-prod-secret"], // secret-scan-ok: synthetic fixture
  ["  secret: my-prod-secret", "my-prod-secret"], // secret-scan-ok: synthetic fixture
  ["use the secret: my-prod-secret", "my-prod-secret"], // secret-scan-ok: synthetic fixture
  ["x-api-key: my-prod-key", "my-prod-key"], // secret-scan-ok: synthetic fixture
  ["tool --sessionKey=correct-horse", "correct-horse"], // secret-scan-ok: synthetic fixture
  ["/v1?a=1&amp;sessionKey=correct-horse", "correct-horse"], // secret-scan-ok: synthetic fixture
  ['sessionKey="foo(bar)"', "foo(bar)"], // secret-scan-ok: synthetic fixture
  ['sessionKey="$my$secret"', "$my$secret"], // secret-scan-ok: synthetic fixture
  ['sessionKey="pass/word?secret|key"', "pass/word"], // secret-scan-ok: synthetic fixture
  // Real keys straight after Markdown formatting marks or wrapped in emphasis stay masked.
  [`**Stripe key:** ${TAGGED_SECRET}`, TAGGED_SECRET],
  [`**Stripe key:** ${TAGGED_SECRET}${TAGGED_SECRET}`, TAGGED_SECRET],
  [`*API key:* ${TAGGED_SECRET}`, TAGGED_SECRET],
  [`__Stripe key:__ ${TAGGED_SECRET}`, TAGGED_SECRET],
  [`_API token:_ ${TAGGED_SECRET}`, TAGGED_SECRET],
  [`**DB password:** ${["hunt", "er2"].join("")}`, ["hunt", "er2"].join("")],
  [`**Stripe key:** "${TAGGED_SECRET}"`, TAGGED_SECRET],
  [`**Stripe key:** \`${TAGGED_SECRET}\``, TAGGED_SECRET],
  [`**Stripe key:** **${TAGGED_SECRET}**`, TAGGED_SECRET],
  [`you get a key: **${TAGGED_SECRET}**`, TAGGED_SECRET],
  [`you get a key: **${TAGGED_SECRET} 5.6**`, TAGGED_SECRET],
  [`password: **${["hunt", "er2"].join("")}**`, ["hunt", "er2"].join("")],
  ["password: **the**", "the"],
  // GitHub expression spoofs and secrets starting with `$(` stay masked.
  [`GH_TOKEN: \${{secrets.GITHUB_TOKEN}}${TAGGED_SECRET}`, TAGGED_SECRET], // secret-scan-ok: synthetic fixture
  [`GH_TOKEN: \${{secrets.GITHUB_TOKEN||${TAGGED_SECRET}}}`, TAGGED_SECRET], // secret-scan-ok: synthetic fixture
  [`GH_TOKEN: \${{ secrets.GITHUB_TOKEN || '${TAGGED_SECRET}' }}`, "${{"], // secret-scan-ok: synthetic fixture
  [`ADMIN_TOKEN=$(${["hunt", "er2"].join("")})`, ["hunt", "er2"].join("")],
  [`DB_PASSWORD=$(${["hunt", "er2"].join("")} (note)`, ["hunt", "er2"].join("")],
  [`DB_PASSWORD=$(${["secret", "pass"].join("")} (note)`, ["secret", "pass"].join("")],
  [
    `DB_PASSWORD=$(${["correct", "horse", "battery", "staple"].join("-")} (from vault)`,
    ["correct", "horse", "battery", "staple"].join("-"),
  ],
  [`API_KEY=$(/${["k9m2", "xp7q", "l4vn", "8wr1"].join("")} (staging)`, ["k9m2", "xp7q", "l4vn", "8wr1"].join("")],
  [`ADMIN_TOKEN=$(${TAGGED_SECRET} foo)`, TAGGED_SECRET], // secret-scan-ok: synthetic fixture
  [`ADMIN_TOKEN="$(${["hunt", "er2"].join("")})"`, ["hunt", "er2"].join("")],
  // Standalone or non-exempt words after "New password:" stay masked (plain and bold labels).
  [`New password: ${["hunt", "er2"].join("")}`, ["hunt", "er2"].join("")],
  [`**New password:** ${["hunt", "er2"].join("")}`, ["hunt", "er2"].join("")],
  ["New password: The", "The"],
  ["**New password:** The", "The"],
  ["New password: The (rotate tomorrow)", "The"],
  ["New password: The — change soon", "The"],
  ["**New password:** Use (temporary)", "Use"],
  ["New password: The\nNext line", "The"],
  ["New password: THE user enters a new one", "THE"],
  ["New password: TheHunter2 user", "TheHunter2"],
  ["New password: The. Next sentence", "The"],
  ['New password: "The" user', "The"],
  ["New password: **The** user", "The"],
  ["New password: `The` user", "The"],
  ["New password=The user", "The"],
  ["New password: Enter at least 8 characters", "Enter"],
  ["**Then the new password:** made in the Vault, never shown", "made"],
  [`New password: (${["hunt", "er2"].join("")})`, ["hunt", "er2"].join("")],
  [`**New password:** (${["hunt", "er2"].join("")})`, ["hunt", "er2"].join("")],
  ["New password: (test)", "test"],
  ["New password: [default]", "default"],
  ["New password: (none)", "none"],
  ["New password: (optional", "optional"],
  ['New password: "(optional)"', "optional"],
  ["New password=(optional)", "optional"],
  // Values that merely contain %s, non-flag values under NOPASSWD, and flag values under real password keys stay masked.
  [`BREVO_API_KEY=%s${TAGGED_SECRET}`, TAGGED_SECRET], // secret-scan-ok: synthetic fixture
  [`BREVO_API_KEY="%s${TAGGED_SECRET}"`, TAGGED_SECRET], // secret-scan-ok: synthetic fixture
  [`BREVO_API_KEY=${TAGGED_SECRET}%s`, TAGGED_SECRET], // secret-scan-ok: synthetic fixture
  [`BREVO_API_KEY=%20${TAGGED_SECRET}`, TAGGED_SECRET], // secret-scan-ok: synthetic fixture
  ["BREVO_API_KEY=%s!", "%s!"],
  [`BREVO_API_KEY=%s\\${TAGGED_SECRET}`, "%s"], // secret-scan-ok: synthetic fixture
  [`BREVO_API_KEY=%s\\n${TAGGED_SECRET}`, "%s"], // secret-scan-ok: synthetic fixture
  [`BREVO_API_KEY="%s"${TAGGED_SECRET}`, "%s"], // secret-scan-ok: synthetic fixture
  [`SUDO_NOPASSWD="${["hunt", "er2"].join("")}"`, ["hunt", "er2"].join("")],
  [`SUDO_NOPASSWD=${["hunt", "er2"].join("")}`, ["hunt", "er2"].join("")],
  [`SUDO_NOPASSWD="yes-${TAGGED_SECRET}"`, TAGGED_SECRET], // secret-scan-ok: synthetic fixture
  ['SUDO_NOPASSWD="yes!"', "yes!"],
  [`SUDO_NOPASSWD="yes"${TAGGED_SECRET}`, "yes"], // secret-scan-ok: synthetic fixture
  ['SUDO_NOPASSWD="2"', "2"],
  ['SUDO_NOPASSWD="enabled"', "enabled"],
  ['DB_PASSWORD="yes"', "yes"],
  ['SUDO_PASSWORD="yes"', "yes"],
  ['SUDO_PASSWORD="no"', "no"],
  ['PASSWORD="1"', "1"],
  ['PASSWD="0"', "0"],
  ['PIANO_PASSWORD="yes"', "yes"],
  ['NOPASSWD_SECRET="yes"', "yes"],
  ['NO_PASSWORD_TOKEN="yes"', "yes"],
  [`PASS: all five checks are green, API_KEY=${TAGGED_SECRET}`, TAGGED_SECRET], // secret-scan-ok: synthetic fixture
  [`DB_PASS: ${["hunt", "er2"].join("")}`, ["hunt", "er2"].join("")],
  [`DB_PASS=${TAGGED_SECRET}`, TAGGED_SECRET], // secret-scan-ok: synthetic fixture
];

/** Ordinary text that must survive byte-identical: the dictionary is not a net. */
const UNTOUCHED = [
  '<Row password={"$DB_PASSWORD"} />',
  "credential={",
  "an ordinary sentence about akiaba, passwords and secrets",
  "the vault reference vault:{551135d4-2242-404e-a29a-f1f1659c6446} is not a credential",
  "see -----BEGIN here for the start of the section",
  "sk-",
  // Two dots and a base64url look, but no eyJ header: not a JWT.
  "run.the.thing",
  // Legitimate non-run_notice webhooks and telephony lines must stay intact.
  "telephony line webhook https://tenant.example.test/webhooks/line_aaaaaaaaaaaa active",
  "named hook https://gw.example/webhooks/alerts and https://gw.example/webhooks/orders",
  "flow trigger https://gw.example/webhooks/my-flow-trigger-hook-2026 configured",
  "documentation: RUN_ON_NOTIFY_URL=<url> before run-on.sh or LOCK_NOTIFY_URL=<url>",
  'shell variable: RUN_ON_NOTIFY_URL="$NOTIFY_URL" bash scripts/runners/run-on.sh',
  // Lowercase hex SHA-256 digests starting with AWS IAM prefixes (`acca` is pure hex) must never redact.
  "sha256 accab698bdd98841bfe0cc317f19c0f396f0d76c14e6c59f9ff8a87622dd96c6",
  "sha256 akia0123456789abcdef0123456789abcdef0123456789abcdef0123456789ab",
  "sha256 asia0123456789abcdef0123456789abcdef0123456789abcdef0123456789ab",
  // Mixed-case or lowercase base64 / base64url digests whose leading chars only match case-insensitively.
  "digest absk0123456789abcdef0123456789abcdef0123456=",
  "digest aiza0123456789abcdef0123456789abcdef0123456=",
  "digest A+aiza0123456789abcdef0123456789abcdef01234=",
  "digest X/akia0123456789abcdef0123456789abcdef01234=",
  "digest SK-0123456789abcdef0123456789abcdef01234567",
  "digest EK_0123456789abcdef0123456789abcdef01234567",
  "digest EH_0123456789abcdef0123456789abcdef01234567",
  "digest RE_0123456789abcdef0123456789abcdef01234567",
  // Wrong-case and harmless lookalikes for newer token shapes (T-1212) must stay untouched.
  "digest SK_ORG_LIVE_FakeFixture0123456789abcd",
  "digest Sk_Org_Live_FakeFixture0123456789abcd",
  "digest XWFP-FakeFixture0123456789",
  "digest Xwfp-FakeFixture0123456789",
  "digest awpa0123456789abcdef0123456789abcdef0123456=",
  "digest awpo0123456789abcdef0123456789abcdef0123456=",
  "digest AWPAabcdefghijkl0123",
  "digest AWPOabcdefghijkl0123",
  "digest 1//XFakeRefreshToken0123456789abcd",
  "path 1//aFakeNonRefreshPath0123456789abcd",
  "https://example.com/v1//x0123456789abcdefghijkl",
  // Wrong-case, too-short, and non-boundary GitLab lookalikes (T-1213) must stay untouched.
  "digest GLPAT-FakeFixture0123456789abcd",
  "digest GLPTT-FakeFixture0123456789abcd",
  "digest GLDT-FakeFixture0123456789abcd",
  "digest GLRT-FakeFixture0123456789abcd",
  "digest GLRTR-FakeFixture0123456789abcd",
  "digest GLJSRT-FakeFixture0123456789abcd",
  "digest GLSOAT-FakeFixture0123456789abcd",
  "digest GLCBT-FakeFixture0123456789abcd",
  "digest GLOAS-FakeFixture0123456789abcd",
  "digest GLFT-FakeFixture0123456789abcd",
  "digest GLIMT-FakeFixture0123456789abcd",
  "digest GLWT-FakeFixture0123456789abcd",
  "digest GLFFCT-FakeFixture0123456789abcd",
  "digest GLAGENT-FakeFixture0123456789abcd",
  "digest Gldt-FakeFixture0123456789abcd",
  "short glpat-Fake123456789012345",
  "embedded myglrt-FakeFixture0123456789abcd",
  // Plain words, numbers, booleans, paths, cookie names, and non-secret query params (T-9d2f6b3e1a54).
  "client key: CLIProxyAPI has no usage route",
  "Blocked on the key: Vault won't show me",
  "same key: 24 h",
  "key: runtime/src/auth/api-key.ts",
  "claude-api-key: Anthropic API",
  "codex-api-key: OpenAI API",
  "holdsLegacySecret=false",
  "persist-credentials: false",
  "cookie fold_oauth_state and FOLD_OAUTH_STATE",
  "https://example.test/callback?token=state&next=/home", // secret-scan-ok: sighting fixture, plain query param not a credential
  "query param ?token=<token>",
  "tools fold_indexing and fold_relocate",
  "helper re_authenticate_session and sk-learn-pipeline",
  // Ordinary settings, non-credential variable names, and source expressions must stay intact.
  "PWD=/home/user/work",
  "OLDPWD=/tmp",
  "OLD_PWD=/tmp",
  "BYPASS=custom-mode-1",
  "GIT_ASKPASS=/usr/bin/ssh-askpass",
  "COMPASS=north-east-1",
  "PW_HEADLESS=1",
  "OAUTH=client-v2",
  "NO_AUTH=1",
  "REQUIRE_AUTH=true",
  "AUTH=oauth",
  "HTTP_AUTH=basic",
  'auth: "api_key"',
  'auth: "plugin"',
  'auth: "instance-signature"',
  "COMPAT=v2-strict",
  "SACRED=value-123",
  "KEY_ID=kid-1234567890",
  "TOKEN_LIMIT=4096",
  "GOOGLE_TOKEN_ENDPOINT=https://oauth2.googleapis.com/token",
  'INBOX_KEY_PREFIX="inbox:"',
  "SECRET_SCAN_DISABLE=1",
  "const cred = store.profiles?.[profileId];",
  "function check(cred: OAuthCredential): boolean {",
  "const auth = config.auth !== null ? config.auth : {};",
  "outcome.kind === 'call' ? PASS : FAIL",
  "pass: 1, fail: 0",
  "const pw = await getPlaywright();",
  "const usePassphrase = includeSecrets || protect;",
  "passphrase: string;",
  "auth === 'token'",
  "token === expected",
  // Status headers, Markdown headings, template prose, TS annotations, JSX props, and mode settings stay intact.
  "PASS: the dashboard-owned job's",
  "PASS: spine, team chat 4/4",
  "PASS: 514 readiness samples",
  "PASS: 95/95",
  "**Live check, all PASS:**",
  "All PASS: (A) realistic test",
  "Restart pass: 50,879 kept rows",
  "since_last_pass=no",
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
  "AUTH=mutual-tls",
  "AUTH=hmac-sha256",
  "WS_AUTH=device-token",
  "AUTH=passed",
  "Gateway auth: token|password",
  "FILE_PAT=*.tsx",
  "GLOB_PAT=src/**/*.ts",
  "REGEX_PAT=^[a-z]+$",
  "sed -n 's/pat=foo/bar/g'",
  "HOST_PWD=/mnt/c/Users/dev",
  "PROJECT_PWD=/home/user/app",
  "BUILD_PWD=/workspace/build", // secret-scan-ok: directory path fixture
  "const key_value = map.get(k);",
  "const token_next = lexer.peek();",
  "const SESSION_KEY_VALUE = /^agent:[A-Za-z0-9_-]+:/u;",
  'export const PASS = "PASS";',
  // Code, names, placeholders and sentences around a key-like name.
  "<ChatPoolChip sessionKey={activeKey ?? null} />",
  "  apiKey: settings.apiKey,",
  "model_key=anthropic/claude-opus-5-6",
  "the item is the signing key: models-signing-key",
  "Keep the password: the installer asks for it",
  "GOOGLE_API_KEY=<your key>",
  "API key: <your key>, then restart",
  "password: <…, not shown>",
  "shell=${FOLD_TOKEN:-$SHELL_TOK_H}", // secret-scan-ok: a variable reference, not a value
  "**Stripe key:** the test was not run, so the check stayed pending.",
  "- **Only a router without 5.6, no paid key:** nothing saved, or a 5.5 picked",
  "*API key:* not configured on this host",
  "__Stripe key:__ not configured on this host",
  "_API token:_ not configured on this host",
  "**DB password:** the installer asks for it",
  "you get a key: **Opus 5.6**",
  "you get a key: **Opus**.",
  "GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}",
  "New password: The user enters a new password",
  "New password: Must be at least 12 characters",
  "New password: Use a strong passphrase",
  "New password: A minimum of 12 characters is required",
  "New password: No, the old one stays active",
  "**New password:** The user enters a new password",
  "**New password:** Must be at least 12 characters",
  "New password: (optional)",
  "New password: [required]",
  "New password: (Optional), leave blank to keep current",
  "**New password:** (optional)",
  "**New password:** [required]",
  // Exact %s placeholders and quoted yes/no/true/false/0/1 values under "no password" flag names stay intact.
  "BREVO_API_KEY=%s",
  'BREVO_API_KEY="%s"',
  "BREVO_API_KEY='%s'",
  String.raw`printf 'BREVO_API_KEY=%s\n' "$BREVO_API_KEY"`,
  String.raw`printf 'BREVO_API_KEY="%s"\n' "$BREVO_API_KEY"`,
  String.raw`printf "BREVO_API_KEY='%s'\n" "$BREVO_API_KEY"`,
  String.raw`printf 'DB_PASSWORD=%s\r\n' "$DB_PASSWORD"`,
  'SUDO_NOPASSWD="yes"',
  'SUDO_NOPASSWD="no"',
  "SUDO_NOPASSWD='yes'",
  "SUDO_NOPASSWD='no'",
  "SUDO_NOPASSWD=yes",
  "SUDO_NOPASSWD=no",
  'SUDO_NOPASSWD="true"',
  'SUDO_NOPASSWD="false"',
  'SUDO_NOPASSWD="0"',
  'SUDO_NOPASSWD="1"',
  'SUDO_NOPASSWD="YES"',
  'NO_PASSWORD="yes"',
  'SUDO_NO_PASSWORD="1"',
  'sudo_nopasswd: "no"',
  'Environment="SUDO_NOPASSWD=yes"',
  "PASS: all five checks are green",
];

describe("the redaction dictionary", () => {
  it.each(REDACTED)("redacts $name", ({ input, secret, expected }) => {
    const output = redact(input);
    expect(output).toBe(expected);
    expect(output).not.toContain(secret);
  });

  it.each(REDACTED)("is idempotent for $name, so two surfaces agree", ({ input }) => {
    const once = redact(input);
    expect(redact(once)).toBe(once);
  });

  it.each(UNTOUCHED)("leaves ordinary text alone: %s", (input) => {
    expect(redact(input)).toBe(input);
  });

  it.each(STILL_REDACTED)("still masks the value in %s", (input, expected) => {
    expect(redact(input)).toBe(expected);
    expect(redact(expected)).toBe(expected);
  });

  it.each(NEVER_SHOWN)("masks the whole value, case %#", (input, secret) => {
    expect(redact(input)).not.toContain(secret);
    const full = redactSensitiveText(input, { mode: "tools", patterns: getDefaultRedactPatterns(), fullMask: true });
    expect(full).not.toContain(secret.slice(0, 3));
    expect(full).toContain("***");
  });

  it("collapses a short assignment to the full mask, and leaves that alone", () => {
    // The full mask has to be idempotent too, or a second pass over `***` in a
    // longer string would try to mask three asterisks.
    const once = redact("TOKEN=shortvalue");
    expect(once).toBe("TOKEN=***");
    expect(redact(once)).toBe(once);
  });

  it("does not mistake ordinary text for one of its own masks", () => {
    // `isMaskedToken` matches EXACTLY what `maskToken` emits, so a value that
    // merely contains an ellipsis is a value and is still masked. The honest
    // limit: idempotence is guaranteed for what this module emits, not for a
    // value that was already shaped like a half-mask.
    expect(redact("password=abc…defghijklmnopqrs")).toBe("password=abc…de…pqrs");
    expect(redact("password=***notthemask***value")).toBe("password=***not…alue");
  });
});
